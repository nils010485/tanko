import { HostGate, LegacySourceAdapter, type MangaInfo, NOT_IN_BROWSER_MODE, type SourceAdapter, SourceError, type SourceRegistry } from '@tanko/core';
import type { ChapterDto, MangaDto, SourceDto, SourceSearchResponseDto } from '@tanko/shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { unwrapSource } from '../cache/cached-adapter.js';
import { adultAllowed, chapterAllowed } from '../languages.js';
import { selectSourceSearchResults } from '../sources/global-search.js';
import { ByteBudgetCache } from '../util/image-cache.js';
import { assertPublicHttpUrl, BlockedUrlError, fetchGuarded, IMAGE_SECURITY_HEADERS, readImageResponse } from '../util/net-guard.js';
import { withTimeout } from '../util/timeout.js';

function handleSourceError(reply: FastifyReply, error: unknown) {
    // coded error bodies: the dashboard localizes 'source_error' itself
    if (error instanceof SourceError) {
        return reply.code(502).send({ error: error.message, code: 'source_error', message: error.message, details: 'source' });
    }
    console.error('[sources]', error);
    const message = error instanceof Error && error.message ? error.message : 'unexpected error';
    return reply.code(502).send({ error: message, code: 'source_error', message, details: 'source' });
}

/** Wall-clock budget for one direct source search: legacy connectors may crawl
 *  their whole catalog - the dashboard must get its UI back after this. */
const SEARCH_TIMEOUT_MS = 30_000;
/** Display cap for one direct search: the response reports the true total. */
const SEARCH_RESULTS_CAP = 50;

async function timedSourceSearch(source: SourceAdapter, sourceId: string, query: string, languages: string[]): Promise<MangaInfo[]> {
    const label = `Search on "${sourceId}"`;
    try {
        return await withTimeout(source.searchMangas(query, { languages }), SEARCH_TIMEOUT_MS, label);
    } catch (error) {
        if (error instanceof Error && error.message === `${label} timed out after ${SEARCH_TIMEOUT_MS}ms`) {
            throw new SourceError(`Search on "${sourceId}" timed out after ${SEARCH_TIMEOUT_MS / 1000}s`, sourceId);
        }
        throw error;
    }
}

/** Resolve a source or reply 404; null means the reply has already been sent. */
async function requireSource(reply: FastifyReply, sourceRegistry: SourceRegistry, sourceId: string): Promise<SourceAdapter | null> {
    const source = await sourceRegistry.get(sourceId);
    if (!source) {
        reply.code(404).send({ error: `Source "${sourceId}" not found` });
        return null;
    }
    return source;
}

/** Shared route body for /search, /chapters and /pages: 404 on unknown source, 502 mapping on source errors. */
async function withSource(
    reply: FastifyReply,
    sourceRegistry: SourceRegistry,
    sourceId: string,
    run: (source: SourceAdapter) => Promise<unknown>
): Promise<unknown> {
    const source = await requireSource(reply, sourceRegistry, sourceId);
    if (!source) {
        return reply;
    }
    try {
        return await run(source);
    } catch (error) {
        return handleSourceError(reply, error);
    }
}

// Best-effort cover enrichment for MangaDex: the legacy catalog only carries
// id+title, so we batch-resolve cover_art from the public API to show thumbnails.
interface MangaDexResponse {
    data?: Array<{
        id: string;
        relationships?: Array<{ type?: string; attributes?: { fileName?: string } }>;
    }>;
}

async function enrichMangaDexCovers(mangas: MangaDto[]): Promise<MangaDto[]> {
    try {
        const ids = mangas.map(m => m.id).filter((id): id is string => typeof id === 'string');
        if (ids.length === 0) return mangas;
        const url = new URL('https://api.mangadex.org/manga');
        url.searchParams.set('limit', String(ids.length));
        for (const id of ids) url.searchParams.append('ids[]', id);
        url.searchParams.append('includes[]', 'cover_art');
        const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
        if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            return mangas;
        }
        const json: MangaDexResponse = await response.json();
        const covers = new Map<string, string>();
        for (const item of json.data || []) {
            const rel = (item.relationships || []).find(r => r.type === 'cover_art');
            if (rel?.attributes?.fileName) {
                covers.set(item.id, `https://uploads.mangadex.org/covers/${item.id}/${rel.attributes.fileName}.256.jpg`);
            }
        }
        return mangas.map(manga => (covers.has(manga.id) ? { ...manga, thumbnail: covers.get(manga.id) } : manga));
    } catch {
        return mangas; // covers are best-effort
    }
}

/** Hard cap on proxied page images (memory safety). */
const MAX_PAGE_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_PAGE_IMAGE_CACHE_BYTES = Number(process.env.TANKO_PAGE_CACHE_BYTES) || 64 * 1024 * 1024;
const SOURCE_ROUTE_TIMEOUT_MS = 2 * 60 * 1000;
/** Concurrent outbound page-image fetches per host: a preview must not storm a CDN. */
const PAGE_IMAGE_HOST_CONCURRENCY = 4;
/** Budget for the source's own image transport: its internal retry ladder can be long (comick ~254s) but must not hold a gate slot forever. */
const PAGE_IMAGE_FETCH_TIMEOUT_MS = 360_000;
const PAGE_IMAGE_TIMEOUT_MS = 60_000;

interface PageImageEntry {
    contentType: string;
    body: Buffer;
}

function connectorPayloadTargets(url: string): string[] {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        throw new BlockedUrlError('Invalid connector URL');
    }
    const payload = parsed.searchParams.get('payload');
    if (!payload) {
        throw new BlockedUrlError('Missing connector payload');
    }
    let decoded: unknown;
    try {
        decoded = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
    } catch {
        throw new BlockedUrlError('Invalid connector payload');
    }
    const targets = collectTargets(decoded);
    if (targets.length === 0) {
        throw new BlockedUrlError('No target in connector payload');
    }
    return targets;
}

function collectTargets(value: unknown): string[] {
    if (typeof value === 'string') {
        if (/^https?:\/\//i.test(value)) {
            return [value];
        }
        if (value.startsWith('//')) {
            return [`https:${value}`];
        }
        return [];
    }
    if (Array.isArray(value)) {
        return value.flatMap(collectTargets);
    }
    if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>;
        const targets = Object.values(record).flatMap(collectTargets);
        if (typeof record.networkNode === 'string' && typeof record.hash === 'string' && typeof record.file === 'string') {
            const node = record.networkNode.endsWith('/') ? record.networkNode : `${record.networkNode}/`;
            targets.push(`${node}${record.hash}/${record.file}`);
        }
        return targets;
    }
    return [];
}

function legacyImageHeaders(options: RequestInit | undefined): Headers {
    const headers = new Headers(options?.headers);
    const pseudo = ['x-user-agent', 'x-cookie', 'x-referer', 'x-origin', 'x-sec-fetch-dest', 'x-sec-fetch-mode', 'x-sec-fetch-site'] as const;
    const read = (name: (typeof pseudo)[number]) => headers.get(name);
    const mapped = {
        'User-Agent': read('x-user-agent'),
        Cookie: read('x-cookie'),
        Referer: read('x-referer'),
        Origin: read('x-origin'),
        'Sec-Fetch-Dest': read('x-sec-fetch-dest'),
        'Sec-Fetch-Mode': read('x-sec-fetch-mode'),
        'Sec-Fetch-Site': read('x-sec-fetch-site')
    };
    for (const name of pseudo) {
        headers.delete(name);
    }
    for (const [name, value] of Object.entries(mapped)) {
        if (value) {
            headers.set(name, value);
        }
    }
    return headers;
}

/** Fetch a page image: connector:// indirection, legacy engine fetch, the
 *  source's own browser-session transport, or plain fetch with browser-ish headers. */
async function fetchPageImage(url: string, source: SourceAdapter | undefined): Promise<Response> {
    if (url.startsWith('connector://')) {
        for (const target of connectorPayloadTargets(url)) {
            await assertPublicHttpUrl(target);
        }
        return fetch(url, { signal: AbortSignal.timeout(PAGE_IMAGE_TIMEOUT_MS) });
    }
    await assertPublicHttpUrl(url);
    const adapter = source ? unwrapSource(source) : undefined;
    if (adapter instanceof LegacySourceAdapter) {
        return fetchGuarded(url, {
            headers: legacyImageHeaders(adapter.connector.requestOptions),
            signal: AbortSignal.timeout(PAGE_IMAGE_TIMEOUT_MS)
        });
    }
    // native connectors may run inside a solved browser session: their image
    // host blocks plain HTTP too (undici TLS fingerprint) - use their transport
    if (adapter?.fetchPageImage) {
        try {
            const { mime, data } = await withTimeout(adapter.fetchPageImage(url), PAGE_IMAGE_FETCH_TIMEOUT_MS, `page image ${url}`);
            const view = Buffer.from(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength);
            return new Response(view, { status: 200, headers: { 'content-type': mime } });
        } catch (error) {
            if ((error as Error).message !== NOT_IN_BROWSER_MODE) {
                throw error;
            }
        }
    }
    return fetchGuarded(url, {
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0',
            Accept: 'image/webp,image/apng,image/*,*/*;q=0.8',
            Referer: adapter?.url ? `${adapter.url}/` : url
        },
        signal: AbortSignal.timeout(PAGE_IMAGE_TIMEOUT_MS)
    });
}

export function registerSourceRoutes(
    app: FastifyInstance,
    sourceRegistry: SourceRegistry,
    getPreferredLanguages: () => string[],
    getHideAdultSources: () => boolean
): void {
    const pageImageCache = new ByteBudgetCache<PageImageEntry>(MAX_PAGE_IMAGE_CACHE_BYTES, entry => entry.body.length);
    const pageImageGate = new HostGate(PAGE_IMAGE_HOST_CONCURRENCY);

    app.get('/api/sources', async (): Promise<SourceDto[]> => {
        const sources = await sourceRegistry.list();
        const hideAdult = getHideAdultSources();
        const visible = sources.filter(source => adultAllowed(source.tags || [], hideAdult));
        const health = app.healthService.getAll();
        const hidden = app.healthService.getHiddenSet();
        return visible.map(source => {
            const record = health[source.id];
            return {
                id: source.id,
                label: source.label,
                tags: source.tags || [],
                kind: source.kind,
                url: source.url,
                health: record?.status || 'untested',
                healthLatencyMs: record?.latencyMs,
                healthCheckedAt: record?.checkedAt,
                healthVia: record?.via,
                hidden: hidden.has(source.id)
            };
        });
    });

    // Hide every source whose last health check failed (re-surfaced by a full re-check)
    app.post('/api/sources/hide-broken', async () => {
        const count = app.healthService.hideBroken();
        return { hidden: count };
    });

    app.get<{ Params: { sourceId: string }; Querystring: { q?: string } }>('/api/sources/:sourceId/search', async (request, reply) => {
        const { sourceId } = request.params;
        const query = (request.query.q || '').trim();
        if (!query) {
            return reply.code(400).send({ error: 'Query parameter "q" is required' });
        }
        return withSource(reply, sourceRegistry, sourceId, async source => {
            const preferred = getPreferredLanguages();
            const mangas = await timedSourceSearch(source, sourceId, query, preferred);
            const prepared = selectSourceSearchResults(mangas, preferred, sourceId, SEARCH_RESULTS_CAP, query);
            return {
                total: prepared.total,
                hiddenByLanguage: prepared.hiddenByLanguage,
                mangas: sourceId === 'mangadex' ? await enrichMangaDexCovers(prepared.mangas) : prepared.mangas
            } satisfies SourceSearchResponseDto;
        });
    });

    // Global search across every visible source: returns a jobId, poll the
    // route below for progressive per-source results
    app.post<{ Body: { q?: string } }>('/api/sources/search-all', async (request, reply) => {
        const query = String(request.body?.q || '').trim();
        if (!query) {
            return reply.code(400).send({ error: 'Body field "q" is required' });
        }
        return app.globalSearch.start(query);
    });

    app.get<{ Params: { jobId: string }; Querystring: { since?: string } }>('/api/sources/search-all/:jobId', async (request, reply) => {
        const jobId = Number(request.params.jobId);
        const parsedSince = Number.parseInt(request.query.since ?? '0', 10);
        const since = Number.isInteger(parsedSince) && parsedSince > 0 ? parsedSince : 0;
        const status = Number.isInteger(jobId) && jobId > 0 ? app.globalSearch.get(jobId, since) : undefined;
        if (!status) {
            return reply.code(404).send({ error: `Search job "${request.params.jobId}" not found` });
        }
        return status;
    });

    // Cancel a running global search: in-flight sources finish, the rest is skipped
    app.post<{ Params: { jobId: string } }>('/api/sources/search-all/:jobId/cancel', async (request, reply) => {
        const jobId = Number(request.params.jobId);
        const cancelled = Number.isInteger(jobId) && jobId > 0 ? app.globalSearch.cancel(jobId) : false;
        if (!cancelled) {
            return reply.code(404).send({ error: `Search job "${request.params.jobId}" not found` });
        }
        return { cancelled: true };
    });
    app.get<{ Params: { sourceId: string }; Querystring: { mangaId?: string; title?: string } }>('/api/sources/:sourceId/chapters', async (request, reply) => {
        const { sourceId } = request.params;
        const mangaId = request.query.mangaId;
        const title = request.query.title || mangaId || '';
        if (!mangaId) {
            return reply.code(400).send({ error: 'Query parameter "mangaId" is required' });
        }
        return withSource(reply, sourceRegistry, sourceId, async source => {
            const preferred = getPreferredLanguages();
            const chapters = await withTimeout(
                source.getChapters({ id: mangaId, title }, { languages: preferred }),
                SOURCE_ROUTE_TIMEOUT_MS,
                `getChapters(${sourceId})`
            );
            // multi-lingual sources (MangaDex, ...) carry the same chapter in
            // many languages: keep only the preferred ones, like library ingestion
            const filtered = chapters.filter(chapter => chapterAllowed(chapter.language, preferred));
            return filtered.map(
                (chapter): ChapterDto => ({
                    sourceId,
                    mangaId,
                    id: chapter.id,
                    title: chapter.title,
                    language: chapter.language
                })
            );
        });
    });

    // Page image URLs of a chapter (for the quality preview in the dashboard)
    app.get<{ Params: { sourceId: string }; Querystring: { mangaId?: string; chapterId?: string; mangaTitle?: string; chapterTitle?: string } }>(
        '/api/sources/:sourceId/pages',
        async (request, reply) => {
            const { sourceId } = request.params;
            const { mangaId, chapterId, mangaTitle, chapterTitle } = request.query;
            if (!mangaId || !chapterId) {
                return reply.code(400).send({ error: 'Query parameters "mangaId" and "chapterId" are required' });
            }
            return withSource(reply, sourceRegistry, sourceId, async source => {
                const pages = await withTimeout(
                    source.getPages({ id: mangaId, title: mangaTitle || mangaId }, { id: chapterId, title: chapterTitle || chapterId }),
                    SOURCE_ROUTE_TIMEOUT_MS,
                    `getPages(${sourceId})`
                );
                return { pages };
            });
        }
    );

    // Proxy a chapter page image so the browser can preview it regardless of
    // hotlink protection or connector:// indirection (adds referer/cookies).
    // NB: unlike /search, /chapters and /pages, no 404 when the source is
    // unknown: the plain-fetch fallback keeps the proxy usable regardless.
    app.get<{ Params: { sourceId: string }; Querystring: { url?: string } }>('/api/sources/:sourceId/page-image', async (request, reply) => {
        const { sourceId } = request.params;
        const url = request.query.url;
        if (!url) {
            return reply.code(400).send({ error: 'Query parameter "url" is required' });
        }
        try {
            new URL(url);
        } catch {
            return reply.code(400).send({ error: 'Invalid "url" parameter' });
        }
        const source = await sourceRegistry.get(sourceId);
        const cacheKey = `${sourceId}:${url}`;
        const cached = pageImageCache.get(cacheKey);
        if (cached) {
            return reply
                .headers(IMAGE_SECURITY_HEADERS)
                .header('Content-Type', cached.contentType)
                .header('Cache-Control', 'public, max-age=3600')
                .header('X-Cache', 'hit')
                .send(cached.body);
        }
        try {
            const entry = await pageImageGate.run(url, async () => {
                const response = await fetchPageImage(url, source);
                // hotlink protection answers 200 with HTML: never cache or
                // serve it as an image on the dashboard's own origin
                const result = await readImageResponse(response, MAX_PAGE_IMAGE_BYTES);
                if (!result.ok) {
                    throw new Error(
                        result.status >= 200 && result.status < 300 ? `Not an image (${result.contentType || 'unknown type'})` : `HTTP ${result.status}`
                    );
                }
                return { contentType: result.contentType, body: result.body };
            });
            pageImageCache.set(cacheKey, entry);
            reply.headers(IMAGE_SECURITY_HEADERS);
            reply.header('Content-Type', entry.contentType);
            reply.header('Cache-Control', 'public, max-age=3600');
            return reply.send(entry.body);
        } catch (error) {
            return reply.code(error instanceof BlockedUrlError ? 400 : 502).send({ error: (error as Error).message });
        }
    });
}

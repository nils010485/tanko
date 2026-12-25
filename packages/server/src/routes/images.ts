import { HostGate, type SourceRegistry } from '@tanko/core';
import type { FastifyInstance } from 'fastify';
import { ByteBudgetCache } from '../util/image-cache.js';
import { assertPublicHttpUrl, BlockedUrlError, fetchGuarded, IMAGE_SECURITY_HEADERS, readImageResponse } from '../util/net-guard.js';

const FETCH_TIMEOUT_MS = 10_000;
const MAX_CACHE_BYTES = Number(process.env.TANKO_IMAGE_CACHE_BYTES) || 128 * 1024 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_HOST_CONCURRENCY = 6;
const USER_AGENTS = [
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    'Tanko (+https://github.com/nils010485/tanko)'
];

interface CacheEntry {
    contentType: string;
    body: Buffer;
}

type Attempt = { image: CacheEntry } | { error: string; retryable: boolean; blocked?: boolean };

async function fetchImage(target: URL, referer: string, userAgent: string): Promise<Attempt> {
    let response: Response;
    try {
        response = await fetchGuarded(target.href, {
            headers: {
                'User-Agent': userAgent,
                // many hosts reject image requests without a matching Referer
                Referer: referer,
                Accept: 'image/avif,image/webp,image/*,*/*;q=0.8'
            },
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
        });
    } catch (error) {
        if (error instanceof BlockedUrlError) {
            return { error: error.message, retryable: false, blocked: true };
        }
        return { error: 'Failed to fetch remote image', retryable: false };
    }

    try {
        const result = await readImageResponse(response, MAX_IMAGE_BYTES);
        if (!result.ok) {
            const retryable =
                (result.status >= 200 && result.status < 300) ||
                result.status === 401 ||
                result.status === 403 ||
                result.status === 406 ||
                result.status === 429;
            return { error: `Remote host returned ${result.status}`, retryable };
        }
        return { image: { contentType: result.contentType, body: result.body } };
    } catch (error) {
        const message = (error as Error)?.message || '';
        return { error: /too large/i.test(message) ? 'Remote image is too large' : 'Failed to read remote image', retryable: false };
    }
}

async function fetchFirstImage(target: URL, referer: string): Promise<Attempt> {
    let attempt = await fetchImage(target, referer, USER_AGENTS[0]);
    for (const userAgent of USER_AGENTS.slice(1)) {
        if ('image' in attempt || !attempt.retryable) {
            break;
        }
        attempt = await fetchImage(target, referer, userAgent);
    }
    return attempt;
}

async function sourceSite(sourceRegistry: SourceRegistry, sourceId: string | undefined): Promise<string | undefined> {
    if (!sourceId) {
        return undefined;
    }
    try {
        const url = (await sourceRegistry.get(sourceId))?.url;
        return url ? `${url.replace(/\/+$/, '')}/` : undefined;
    } catch {
        return undefined; // unknown/unloadable source: bare proxy behaviour
    }
}

export function registerImageRoutes(app: FastifyInstance, sourceRegistry: SourceRegistry): void {
    const cache = new ByteBudgetCache<CacheEntry>(MAX_CACHE_BYTES, entry => entry.body.length);
    const hostGate = new HostGate(IMAGE_HOST_CONCURRENCY);
    const inflight = new Map<string, Promise<Attempt>>();

    app.get<{ Querystring: { url?: string; sourceId?: string } }>('/api/image', async (request, reply) => {
        const raw = request.query.url;
        if (!raw) {
            return reply.code(400).send({ error: 'Query parameter "url" is required' });
        }

        const site = await sourceSite(sourceRegistry, request.query.sourceId);
        let parsed: URL;
        try {
            parsed = new URL(site ? new URL(raw, site).href : raw);
        } catch {
            return reply.code(400).send({ error: 'Invalid or blocked "url" parameter' });
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return reply.code(400).send({ error: 'Invalid or blocked "url" parameter' });
        }

        const cached = cache.get(parsed.href);
        if (cached) {
            return reply
                .headers(IMAGE_SECURITY_HEADERS)
                .header('Content-Type', cached.contentType)
                .header('Cache-Control', 'public, max-age=86400')
                .header('X-Cache', 'hit')
                .send(cached.body);
        }

        let target: URL;
        try {
            target = await assertPublicHttpUrl(parsed.href);
        } catch (error) {
            return reply
                .code(error instanceof BlockedUrlError ? 400 : 502)
                .send({ error: error instanceof BlockedUrlError ? 'Invalid or blocked "url" parameter' : 'Failed to resolve remote host' });
        }

        const referer = site ?? `${target.origin}/`;
        const key = `${target.href}\0${referer}`;
        let pending = inflight.get(key);
        if (!pending) {
            pending = hostGate
                .run(target.href, () => fetchFirstImage(target, referer))
                .finally(() => {
                    if (inflight.get(key) === pending) {
                        inflight.delete(key);
                    }
                });
            inflight.set(key, pending);
        }
        const attempt = await pending;
        if ('error' in attempt) {
            return reply.code(attempt.blocked ? 400 : 502).send({ error: attempt.error });
        }

        const image = attempt.image;
        cache.set(target.href, image);
        return reply
            .headers(IMAGE_SECURITY_HEADERS)
            .header('Content-Type', image.contentType)
            .header('Cache-Control', 'public, max-age=86400')
            .send(image.body);
    });
}

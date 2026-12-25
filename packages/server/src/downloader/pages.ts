/**
 * Page fetching for the download queue: page-list retrieval with retries,
 * per-page download (connector routing, legacy engine bridge, plain HTTP)
 * with backoff, and URL decoration for error messages.
 */
import type { SourceAdapter } from '@tanko/core';
import { LegacySourceAdapter, NOT_IN_BROWSER_MODE, randomUserAgent } from '@tanko/core';
import { unwrapSource } from '../cache/cached-adapter.js';
import { readBodyCapped } from '../util/net-guard.js';
import { withTimeout } from '../util/timeout.js';
import { detectMime } from './paths.js';
import type { DomainGate } from './rate-limiter.js';

/** Identifiers of a job row as the page helpers see it. */
export interface PageJobRef {
    id: number;
    manga_id: string;
    manga_title: string;
    chapter_id: string;
    chapter_title: string;
}

const USER_AGENT = randomUserAgent();
const PAGE_ATTEMPTS = 3;
/** Upper bound for a single page body: a hostile or broken CDN must not be
 *  able to balloon the process heap with one giant response. */
export const MAX_PAGE_BYTES = 64 * 1024 * 1024;
/** Max page-list refreshes per chapter: pages fetched through signed URLs
 *  (connector:// payloads with ?expires=…) can go stale mid-chapter. */
export const PAGE_LIST_REFRESHES = 2;

/** Shape of the legacy engine bridge installed on globalThis by core's createEngine(). */
interface EngineGlobal {
    Request: { fetch(request: Request): Promise<Response> };
}

/** Human-readable page URL for error messages: 'connector://' payloads are
 *  opaque base64 blobs that bury the real (signed) image URL and wreck the
 *  dashboard layout - decode them and strip the query string instead. */
function describePageUrl(url: string): string {
    if (url.startsWith('connector://')) {
        try {
            const decoded = Buffer.from(new URL(url).searchParams.get('payload') ?? '', 'base64').toString('utf8');
            // createConnectorURI base64-encodes JSON.stringify(payload): most
            // connectors pass the plain image URL string, a few an object
            // carrying it - decode both shapes.
            const parsed: unknown = JSON.parse(decoded);
            const real = typeof parsed === 'string' ? parsed : (parsed as { url?: unknown } | null)?.url;
            if (typeof real === 'string' && real.startsWith('http')) {
                return real.replace(/[?#].*$/, '');
            }
        } catch {
            /* malformed connector URI: fall through to truncation */
        }
        return `${url.slice(0, 64)}…`;
    }
    return url.length > 160 ? `${url.slice(0, 160)}…` : url;
}

/**
 * Page lists can fail intermittently (protected chapter scripts, rate
 * limiting, transient anti-bot pages) - retry with backoff before
 * failing the whole job.
 */
/** Same budget as the plain-HTTP branch's AbortSignal timeout. */
const PAGE_FETCH_TIMEOUT_MS = 120 * 1000;

export async function getPageListWithRetries(
    source: SourceAdapter,
    row: PageJobRef,
    checkCancel: () => void
): Promise<Awaited<ReturnType<SourceAdapter['getPages']>>> {
    let lastError: unknown;
    for (let attempt = 0; attempt < PAGE_ATTEMPTS; attempt++) {
        // throws Error('cancelled') - must propagate untouched (job status contract)
        checkCancel();
        try {
            const pages = await withTimeout(
                source.getPages({ id: row.manga_id, title: row.manga_title }, { id: row.chapter_id, title: row.chapter_title }),
                90 * 1000,
                `getPages(${row.manga_title} - ${row.chapter_title})`
            );
            if (!pages.length) {
                throw new Error('Page list is empty');
            }
            return pages;
        } catch (error) {
            if ((error as Error)?.message === 'cancelled') {
                throw error;
            }
            lastError = error;
            if (attempt < PAGE_ATTEMPTS - 1) {
                await new Promise(resolve => setTimeout(resolve, 3000 * (attempt + 1)));
            }
        }
    }
    throw new Error(`Failed to get page list: ${String((lastError as Error)?.message || lastError)}`);
}

export function describeNonImagePage(page: { mime: string; data: Uint8Array }): string {
    const details = `${page.mime}, ${page.data.length} bytes`;
    const head = new TextDecoder().decode(page.data.subarray(0, 8192));
    if (/just a moment|cdn-cgi\/challenge-platform|cf-chl-|challenges\.cloudflare\.com/i.test(head)) {
        return `Cloudflare challenge instead of an image (${details}): the image host wants a browser session`;
    }
    if (/cloudflare/i.test(head) && /you have been blocked|attention required|error code 10\d\d|cf-error-code/i.test(head)) {
        return `Cloudflare block page instead of an image (${details}): the image host's WAF or anti-hotlink rule rejected the request`;
    }
    const title = head.match(/<title[^>]*>([^<]{0,120})/i)?.[1]?.trim();
    return `non-image page (${details})${title ? `: ${title}` : ''}`;
}

export async function fetchPageWithRetries(
    url: string,
    source: SourceAdapter,
    gate: DomainGate,
    signal?: AbortSignal
): Promise<{ mime: string; data: Uint8Array }> {
    let lastError: unknown;
    for (let attempt = 0; attempt < PAGE_ATTEMPTS; attempt++) {
        if (signal?.aborted) {
            throw new Error('cancelled');
        }
        try {
            await gate.pass(url, signal);
            const page = await fetchPage(url, source, MAX_PAGE_BYTES, signal);
            const sniffed = detectMime(page.data, '');
            if (page.data.length === 0 || !sniffed.startsWith('image/')) {
                throw new Error(describeNonImagePage(page));
            }
            return { mime: sniffed, data: page.data };
        } catch (error) {
            if ((error as Error)?.message === 'cancelled' || signal?.aborted) {
                throw new Error('cancelled');
            }
            lastError = error;
            if (attempt < PAGE_ATTEMPTS - 1) {
                await new Promise<void>((resolve, reject) => {
                    const timer = setTimeout(
                        () => {
                            signal?.removeEventListener('abort', onAbort);
                            resolve();
                        },
                        2000 * (attempt + 1)
                    );
                    const onAbort = () => {
                        clearTimeout(timer);
                        reject(new Error('cancelled'));
                    };
                    signal?.addEventListener('abort', onAbort, { once: true });
                });
            }
        }
    }
    throw new Error(`Failed to download page "${describePageUrl(url)}": ${String((lastError as Error)?.message || lastError)}`);
}

export async function fetchPage(
    url: string,
    source: SourceAdapter,
    maxBytes = MAX_PAGE_BYTES,
    cancelSignal?: AbortSignal
): Promise<{ mime: string; data: Uint8Array }> {
    source = unwrapSource(source);
    let response: Response;
    const combine = (timeoutSignal: AbortSignal) => (cancelSignal ? AbortSignal.any([cancelSignal, timeoutSignal]) : timeoutSignal);
    if (url.startsWith('connector://')) {
        // routed to the owning connector by the global fetch wrapper
        response = await withTimeout(signal => fetch(url, { signal: combine(signal) }), PAGE_FETCH_TIMEOUT_MS, `connector page ${describePageUrl(url)}`);
    } else if (source instanceof LegacySourceAdapter) {
        // apply legacy x-* header transformations + cookie jar via the legacy engine bridge
        const engine = (globalThis as unknown as { Engine: EngineGlobal }).Engine;
        response = await withTimeout(
            signal => engine.Request.fetch(new Request(url, { ...source.connector.requestOptions, signal: combine(signal) })),
            PAGE_FETCH_TIMEOUT_MS,
            `legacy page ${describePageUrl(url)}`
        );
    } else {
        if (source.fetchPageImage) {
            try {
                // source in a solved browser session: its image host may
                // block plain HTTP just like the site itself (undici TLS fingerprint)
                // 3x budget: connectors run internal retry ladders (e.g. comick's
                // 4 fetches + 2/4/8s backoff ≈ 254s) that must fit under the cap
                return await withTimeout(source.fetchPageImage(url), PAGE_FETCH_TIMEOUT_MS * 3, `page image ${describePageUrl(url)}`);
            } catch (error) {
                // only browser-session connectors opt out this way: a real
                // HTTP failure after their internal retries must not trigger
                // a raw fetch without the Referer the CDN requires (pointless
                // extra hit on an already rate-limited host, masked error)
                if ((error as Error).message !== NOT_IN_BROWSER_MODE) {
                    throw error;
                }
            }
        }
        let referer: string;
        if (url.startsWith('http') && source.url) {
            referer = `${source.url}/`;
        } else {
            referer = source.url || url;
        }
        response = await withTimeout(
            signal =>
                fetch(url, {
                    headers: {
                        'User-Agent': USER_AGENT,
                        Accept: 'image/webp,image/apng,image/*,*/*;q=0.8',
                        Referer: referer
                    },
                    redirect: 'follow',
                    signal: combine(AbortSignal.any([signal, AbortSignal.timeout(PAGE_FETCH_TIMEOUT_MS)]))
                }),
            PAGE_FETCH_TIMEOUT_MS,
            `page ${describePageUrl(url)}`
        );
    }
    if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`HTTP ${response.status}`);
    }
    const data = await readBodyCapped(response, maxBytes);
    const mime = detectMime(data, response.headers.get('content-type') || 'application/octet-stream');
    return { mime, data };
}

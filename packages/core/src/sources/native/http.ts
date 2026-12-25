/**
 * Shared HTTP helpers for native connectors: URL resolution against a base and
 * the plain-fetch -> headless-Chromium fallback every anti-bot-shelled site
 * needs. Keeps the per-connector classes down to their actual scraping logic.
 */

import { browserEnabled, getPageHTML, isAntiBotShell } from '../../shims/browser.js';
import { randomUserAgent, retryAfterMs } from '../../shims/request.js';
import type { HealthResult, MangaInfo } from '../types.js';
import { errorMessage, SourceError } from '../types.js';

/** Resolve href against base, null when href is empty or unparseable. */
export function absoluteUrl(href: string | undefined | null, base: string): string | null {
    if (!href) {
        return null;
    }
    try {
        return new URL(href, base).href;
    } catch {
        return null;
    }
}

const RETRY_ATTEMPTS = 3; // initial try + 2 retries
const REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const RETRY_BASE_DELAY_MS = 2500;

/** fetch with an abort deadline (30s by default); an explicit init.signal wins. */
export function fetchWithTimeout(url: string | URL, init: RequestInit = {}, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<Response> {
    return fetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(timeoutMs) });
}

/** Chapter number carried by a chapter URL; `fallback` when the URL has none. */
export function chapterNumber(url: string, fallback = Number.POSITIVE_INFINITY): number {
    const match = /\/(?:chapter[-/]|bl\/[^/]+\/)(\d+(?:\.\d+)?)/.exec(url);
    return match ? Number.parseFloat(match[1]) : fallback;
}

export interface RetryingFetchOptions {
    /** connector id (error attribution) */
    id: string;
    headers?: Record<string, string>;
}

/**
 * Plain GET with the shared retry ladder: 60s timeout, network failures and
 * transient statuses (403/429/5xx, honoring Retry-After) retried with
 * 2500ms×n backoff, permanent client errors failing fast. Madara, MangaDex
 * and Comick deliberately carry their own ladders (escalation, JSON-shell
 * detection, throttling) instead of growing options into this one.
 */
export async function fetchWithRetries(url: string, options: RetryingFetchOptions, attempt = 0): Promise<Response> {
    let response: Response;
    try {
        response = await fetch(url, {
            headers: options.headers,
            redirect: 'follow',
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });
    } catch (error) {
        // network/timeout failure -> transient, retry with backoff
        if (attempt < RETRY_ATTEMPTS - 1) {
            await new Promise(resolve => setTimeout(resolve, RETRY_BASE_DELAY_MS * (attempt + 1)));
            return fetchWithRetries(url, options, attempt + 1);
        }
        throw new SourceError(`GET ${url} failed after retries`, options.id, error);
    }
    // protection/rate-limit responses -> transient, honor Retry-After
    if ((response.status === 403 || response.status === 429 || response.status >= 500) && attempt < RETRY_ATTEMPTS - 1) {
        const delay = retryAfterMs(response) ?? RETRY_BASE_DELAY_MS * (attempt + 1);
        await response.body?.cancel().catch(() => undefined);
        await new Promise(resolve => setTimeout(resolve, delay));
        return fetchWithRetries(url, options, attempt + 1);
    }
    if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        // permanent client errors (404, ...) -> fail fast, no retry
        throw new SourceError(`GET ${url} returned ${response.status}`, options.id);
    }
    return response;
}

/**
 * Same-origin pin: manga/chapter URLs handed back by the API may be absolute -
 * pin them to the connector's declared origin (plus explicit CDN exceptions)
 * so a crafted id cannot point the scraper (or the headless browser) at
 * internal addresses (SSRF). Relative ids resolve against base as usual.
 */
export function pinToOrigin(url: string, base: string, options?: { id?: string; allowedHosts?: RegExp[] }): string {
    let parsed: URL;
    try {
        parsed = new URL(url, base);
    } catch {
        throw new SourceError(`Invalid URL "${url}"`, options?.id ?? 'unknown');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new SourceError(`Blocked non-http(s) URL "${url}"`, options?.id ?? 'unknown');
    }
    const sameOrigin = parsed.origin === new URL(base).origin;
    const cdnOk = options?.allowedHosts?.some(pattern => pattern.test(parsed.hostname)) ?? false;
    if (!sameOrigin && !cdnOk) {
        throw new SourceError(`Blocked cross-origin URL "${parsed.href}" (expected ${new URL(base).origin})`, options?.id ?? 'unknown');
    }
    return parsed.href;
}

export interface FetchJsonOptions {
    id: string;
    hostname?: string;
    label?: string;
    headers?: Record<string, string>;
    timeoutMs?: number;
}

export async function fetchJson<T>(url: string | URL, options: FetchJsonOptions): Promise<T> {
    const response = await fetch(String(url), {
        headers: { 'user-agent': randomUserAgent(), accept: 'application/json', ...options.headers },
        redirect: 'follow',
        signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    });
    const httpSite = options.hostname ?? new URL(String(url)).hostname;
    if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new SourceError(`HTTP ${response.status} sur ${httpSite}`, options.id);
    }
    try {
        return (await response.json()) as T;
    } catch (error) {
        throw new SourceError(`Réponse JSON invalide sur ${options.label ?? httpSite}: ${errorMessage(error)}`, options.id);
    }
}

export interface RefererImageOptions {
    id: string;
    referer: string;
    accept?: string;
    error: (status: number, hostname: string) => string;
}

export async function fetchRefererImage(url: string, options: RefererImageOptions): Promise<{ mime: string; data: Uint8Array }> {
    const response = await fetch(url, {
        headers: { 'user-agent': randomUserAgent(), referer: options.referer, accept: options.accept ?? 'image/*' },
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
    });
    if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new SourceError(options.error(response.status, new URL(url).hostname), options.id);
    }
    const buffer = await response.arrayBuffer();
    return { mime: response.headers.get('content-type')?.split(';')[0] || 'image/jpeg', data: new Uint8Array(buffer) };
}

export async function checkHealthViaProbe(probe: () => Promise<{ ok: boolean; error?: string }>): Promise<HealthResult> {
    const startedAt = Date.now();
    try {
        const { ok, error } = await probe();
        return { ok, latencyMs: Date.now() - startedAt, error: ok ? undefined : error };
    } catch (error) {
        return { ok: false, latencyMs: Date.now() - startedAt, error: errorMessage(error) };
    }
}

export function checkHealthViaSearch(source: { searchMangas(query: string): Promise<MangaInfo[]> }, query: string, emptyError: string): Promise<HealthResult> {
    return checkHealthViaProbe(async () => ({ ok: (await source.searchMangas(query)).length > 0, error: emptyError }));
}

export function noPagesError(chapter: { title: string }, source: { id: string; label: string }): SourceError {
    return new SourceError(`No pages found for "${chapter.title}" on ${source.label}`, source.id);
}

export function lazySrc(img: Element | null | undefined): string | undefined {
    return img?.getAttribute('data-src') || img?.getAttribute('src') || undefined;
}

export function backgroundUrl(element: Element | null | undefined): string | undefined {
    const style = element?.getAttribute('style') || '';
    return style.match(/url\(['"]?([^'")]+)['"]?\)/)?.[1];
}

export function createThrottle(minIntervalMs: number): () => Promise<void> {
    let nextSlotAt = 0;
    return async () => {
        // reserve the slot synchronously: concurrent callers each get their own
        const now = Date.now();
        const slot = Math.max(now, nextSlotAt);
        nextSlotAt = slot + minIntervalMs;
        if (slot > now) {
            await new Promise(resolve => setTimeout(resolve, slot - now));
        }
    };
}

export function siteHeaders(base: string, userAgent: string): Record<string, string> {
    return {
        'User-Agent': userAgent,
        Accept: 'application/json, text/html;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        Referer: `${base}/`
    };
}

export interface NativeTextOptions {
    /** connector id (error attribution) */
    id: string;
    headers?: Record<string, string>;
    /** extra RequestInit (method/body/signal) merged over the defaults */
    init?: RequestInit;
    /** accept the plain response only when the body is at least this long
     *  (client-rendered shells are small; SSR pages are not) */
    minBytes?: number;
    /** browser render timeout (default 30s) */
    timeoutMs?: number;
    /** extra validation of the plain response (e.g. zeurelscan's fake 400s) */
    accept?: (response: Response, body: string) => boolean;
    /** error used when neither plain fetch nor the browser produced HTML */
    renderError?: string;
}

/** Fetch page text over plain HTTP, escalating to the anti-bot browser when
 *  the response is an error, too small, or a challenge shell. */
export async function fetchNativeText(url: string, options: NativeTextOptions): Promise<string> {
    let response: Response | undefined;
    try {
        const { headers: initHeaders, signal: initSignal, ...restInit } = options.init ?? {};
        const mergedHeaders = new Headers({
            'user-agent': randomUserAgent(),
            accept: 'text/html,application/xhtml+xml',
            'accept-language': 'en,*;q=0.5',
            ...options.headers
        });
        if (initHeaders) {
            for (const [key, value] of new Headers(initHeaders).entries()) {
                mergedHeaders.set(key, value);
            }
        }
        const timeoutSignal = AbortSignal.timeout(DEFAULT_TIMEOUT_MS);
        const signal = initSignal ? AbortSignal.any([initSignal, timeoutSignal]) : timeoutSignal;
        response = await fetch(url, {
            redirect: 'follow',
            ...restInit,
            headers: mergedHeaders,
            signal
        });
    } catch {
        /* network error -> browser fallback below */
    }
    const body = response ? await response.text().catch(() => '') : '';
    const accepted =
        !!response &&
        (options.accept ? options.accept(response, body) : response.ok) &&
        !isAntiBotShell(body, response.status) &&
        body.length >= (options.minBytes ?? 0);
    if (accepted) {
        return body;
    }
    if (browserEnabled()) {
        const rendered = await getPageHTML(url, options.timeoutMs ?? 30_000).catch(() => undefined);
        if (rendered?.html && !isAntiBotShell(rendered.html)) {
            return rendered.html;
        }
    }
    if (response && !response.ok) {
        throw new SourceError(`HTTP ${response.status} on ${new URL(url).hostname}`, options.id);
    }
    throw new SourceError(options.renderError ?? `Page protégée par anti-bot (JavaScript requis) sur ${new URL(url).hostname}`, options.id);
}

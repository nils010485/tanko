/**
 * Headless replacement for Engine.Request.
 *
 * The legacy Request drives hidden Electron BrowserWindows (fetchUI /
 * fetchBrowser) for sites that need JavaScript. In headless mode we emulate
 * this with:
 *  - plain HTTP fetch (undici via node:fetch) with transformed x-* headers
 *  - an isolated evaluation process where the fetched HTML is parsed with
 *    linkedom and inline <script> contents + the connector's injection
 *    script are evaluated (see shims/evaluate.ts / evaluate-child.ts)
 */
import { lookup } from 'node:dns/promises';
import net from 'node:net';
import { isPrivateAddress } from '@tanko/shared';
import { CookieJar } from 'tough-cookie';
import { abortReason, currentAbortSignal } from './abort-scope.js';
import { browserEnabled, getPageHTML, isAntiBotShell } from './browser.js';
import { evaluateIsolated } from './evaluate.js';
import { type WireRequest, type WireResponse, wireBodyToBuffer } from './evaluate-child.js';

const USER_AGENTS = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0'
];

export function randomUserAgent(): string {
    return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
}

/** Minimal shape of the request objects the legacy engine passes around. */
interface LegacyRequest {
    url: string;
    method?: string;
    headers: Headers;
    /** Undocumented legacy contract: POST bodies are stashed on the request object. */
    _body?: BodyInit;
}

/**
 * Apply the same header transformations that the legacy electron main
 * process applied in onBeforeSendHeadersHandler.
 */
function prepareHeaders(request: LegacyRequest, defaultUserAgent: string): { headers: Headers; extraCookie?: string } {
    const headers = new Headers();
    for (const [name, value] of request.headers.entries()) {
        headers.set(name, value);
    }

    // x-* headers carry the real destination values; read them before dropping
    const userAgent = headers.get('x-user-agent') || defaultUserAgent;
    const extraCookie = headers.get('x-cookie') || undefined;
    const forwarded: Array<[string, string | null]> = [
        ['Referer', headers.get('x-referer')],
        ['Origin', headers.get('x-origin')],
        ['Sec-Fetch-Dest', headers.get('x-sec-fetch-dest')],
        ['Sec-Fetch-Mode', headers.get('x-sec-fetch-mode')],
        ['Sec-Fetch-Site', headers.get('x-sec-fetch-site')]
    ];

    // only the known pseudo-headers are consumed; other x-* (x-requested-with,
    // x-csrf-token, ...) are real headers the destination expects
    for (const name of ['x-user-agent', 'x-cookie', 'x-referer', 'x-origin', 'x-sec-fetch-dest', 'x-sec-fetch-mode', 'x-sec-fetch-site']) {
        headers.delete(name);
    }

    headers.set('User-Agent', userAgent);
    for (const [name, value] of forwarded) {
        if (value) {
            headers.set(name, value);
        }
    }

    const url = new URL(request.url);
    // image requests should only accept images (imgur & co.)
    if (/i\.imgur\.com/i.test(url.hostname) || /\.(jpg|jpeg|png|gif|webp)/i.test(url.pathname)) {
        headers.set('Accept', 'image/webp,image/apng,image/*,*/*');
    }

    return { headers, extraCookie };
}

/** Materialize a standard Request into the legacy shape: its body is a stream
 *  (not _body) and must be buffered once so rate-limit retries can resend it. */
async function asLegacyRequest(request: LegacyRequest | string): Promise<LegacyRequest> {
    if (typeof request === 'string') {
        return { url: request, headers: new Headers() };
    }
    if (request instanceof Request) {
        return {
            url: request.url,
            method: request.method,
            headers: request.headers,
            _body: request.body ? Buffer.from(await request.arrayBuffer()) : undefined
        };
    }
    return request;
}

/**
 * Browsers cap connections per host (~6); a vm script firing hundreds of
 * parallel requests (e.g. MangaHere's chapterfun.ashx for every page of a
 * chapter) trips server-side throttling that answers 200 with empty bodies.
 * Gate sandboxed requests to a browser-like per-host concurrency.
 */
const MAX_IN_FLIGHT_PER_HOST = 5;

/** Global cap on concurrent child-originated (sandboxed) fetches: a page
 *  script fanning out over many hosts must not flood the network. */
const MAX_SANDBOX_IN_FLIGHT = 8;
/** Upper bound of a sandbox fetch budget (the child may send any number). */
const MAX_SANDBOX_FETCH_TIMEOUT_MS = 60_000;

/** Sandbox requests are untrusted: only public http(s) targets may leave the
 *  host (same private-range guard as the server's outbound guard). */
async function assertPublicSandboxTarget(raw: string): Promise<void> {
    let target: URL;
    try {
        target = new URL(raw);
    } catch {
        throw new Error(`sandbox fetch blocked: invalid URL ${raw}`);
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
        throw new Error(`sandbox fetch blocked: only http(s) is allowed (${target.protocol})`);
    }
    const host = target.hostname.replace(/^\[(.+)\]$/, '$1');
    if (net.isIP(host) !== 0) {
        if (isPrivateAddress(host)) {
            throw new Error(`sandbox fetch blocked: private address ${host}`);
        }
        return;
    }
    let records: Array<{ address: string }>;
    try {
        records = await lookup(host, { all: true });
    } catch {
        throw new Error(`sandbox fetch blocked: cannot resolve ${host}`);
    }
    for (const { address } of records) {
        if (isPrivateAddress(address)) {
            throw new Error(`sandbox fetch blocked: private address for ${host} (${address})`);
        }
    }
}

/** Attempts (total) for rate-limited responses before giving up. */
const RATE_LIMIT_ATTEMPTS = 3;
/** Upper bound honoring a Retry-After hint - longer hints still give up. */
const MAX_RETRY_DELAY_MS = 15000;
/** Fallback wait between attempts when the server doesn't say how long. */
const RETRY_BACKOFF_MS = 1000;

/**
 * Parse the Retry-After header (delay-seconds or HTTP-date) into a wait in
 * milliseconds, clamped to a sane maximum. Returns undefined when absent or
 * unparseable.
 */
export function retryAfterMs(response: Response): number | undefined {
    const header = response.headers.get('retry-after');
    if (!header) {
        return undefined;
    }
    const seconds = Number(header);
    if (Number.isFinite(seconds)) {
        return Math.min(Math.max(seconds * 1000, 0), MAX_RETRY_DELAY_MS);
    }
    const date = Date.parse(header);
    return Number.isNaN(date) ? undefined : Math.min(Math.max(date - Date.now(), 0), MAX_RETRY_DELAY_MS);
}

const MAX_WIRE_BODY_BYTES = 50 * 1024 * 1024;
const MAX_SANDBOX_REDIRECTS = 10;

async function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0) {
        return;
    }
    if (signal?.aborted) {
        throw abortReason(signal);
    }
    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        timer.unref?.();
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal ? abortReason(signal) : new Error('aborted'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

export async function readCappedBody(response: Response, maxBytes = MAX_WIRE_BODY_BYTES): Promise<Buffer> {
    const contentLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`response body exceeds ${maxBytes} bytes (${contentLength})`);
    }
    if (!response.body) {
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.byteLength > maxBytes) {
            throw new Error(`response body exceeds ${maxBytes} bytes`);
        }
        return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) {
                break;
            }
            if (!value) {
                continue;
            }
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel().catch(() => undefined);
                throw new Error(`response body exceeds ${maxBytes} bytes`);
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
}

export class HostGate {
    private inFlight = new Map<string, number>();
    private waiters = new Map<string, Array<() => void>>();

    constructor(private readonly maxInFlight: number = MAX_IN_FLIGHT_PER_HOST) {}

    async run<T>(url: string, task: () => Promise<T>): Promise<T> {
        const host = new URL(url).hostname;
        await this.acquire(host);
        try {
            return await task();
        } finally {
            this.release(host);
        }
    }

    private async acquire(host: string): Promise<void> {
        const current = this.inFlight.get(host) ?? 0;
        if (current < this.maxInFlight) {
            this.inFlight.set(host, current + 1);
            return;
        }
        await new Promise<void>(resolve => {
            const queue = this.waiters.get(host);
            if (queue) {
                queue.push(resolve);
            } else {
                this.waiters.set(host, [resolve]);
            }
        });
    }

    private release(host: string): void {
        const queue = this.waiters.get(host);
        const next = queue?.shift();
        if (queue && queue.length === 0) {
            this.waiters.delete(host);
        }
        if (next) {
            next(); // hand the slot over to the next queued request
            return;
        }
        const remaining = (this.inFlight.get(host) ?? 1) - 1;
        if (remaining <= 0) {
            this.inFlight.delete(host);
        } else {
            this.inFlight.set(host, remaining);
        }
    }
}

export class HeadlessRequest {
    userAgent: string;
    jar: CookieJar;
    /** Shared so parallel evaluations (download queue) hit one global per-host cap. */
    private gate = new HostGate();
    /**
     * Hosts that answered 429/503+Retry-After: no request leaves before the
     * announced delay, so parallel callers don't each collect their own 429.
     */
    private blockedUntil = new Map<string, number>();
    private sandboxInFlight = 0;
    private sandboxWaiters: Array<() => void> = [];

    constructor() {
        this.userAgent = randomUserAgent();
        this.jar = new CookieJar();
    }

    /**
     * Perform an HTTP(S) request with session cookies and header transforms.
     * Rate-limited (429) responses - and 503 announcing a Retry-After - are
     * retried with the announced delay (bounded) within the caller's timeout.
     */
    async fetch(request: LegacyRequest | string, timeout = 60000, signal?: AbortSignal): Promise<Response> {
        return this._fetchInternal(request, timeout, signal, false);
    }

    private async _fetchInternal(
        request: LegacyRequest | string,
        timeout: number,
        explicitSignal: AbortSignal | undefined,
        validateRedirects: boolean
    ): Promise<Response> {
        const legacyRequest = await asLegacyRequest(request);
        const signal = explicitSignal ?? currentAbortSignal();
        if (signal?.aborted) {
            throw abortReason(signal);
        }
        const initialUrl = legacyRequest.url;
        const initialMethod = legacyRequest.method || 'GET';
        const deadline = Date.now() + timeout;
        await this.awaitHostBackoff(initialUrl, deadline, signal);

        for (let attempt = 0; ; attempt++) {
            let currentUrl = initialUrl;
            let currentMethod = initialMethod;
            let currentBody = currentMethod !== 'GET' && currentMethod !== 'HEAD' ? legacyRequest._body : undefined;
            const initialOrigin = new URL(initialUrl).origin;
            let response!: Response;

            for (let hop = 0; ; hop++) {
                const { headers, extraCookie } = prepareHeaders({ ...legacyRequest, url: currentUrl }, this.userAgent);
                if (new URL(currentUrl).origin !== initialOrigin) {
                    headers.delete('authorization');
                    headers.delete('cookie');
                    headers.delete('proxy-authorization');
                }
                let cookieHeader = await this.jar.getCookieString(currentUrl).catch(() => '');
                if (extraCookie && new URL(currentUrl).origin === initialOrigin) {
                    cookieHeader = cookieHeader ? `${cookieHeader}; ${extraCookie}` : extraCookie;
                }
                if (cookieHeader) {
                    headers.set('Cookie', cookieHeader);
                }

                const timeoutSignal = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
                const fetchSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
                response = await fetch(currentUrl, {
                    method: currentMethod,
                    headers,
                    body: currentMethod !== 'GET' && currentMethod !== 'HEAD' ? currentBody : undefined,
                    redirect: validateRedirects ? 'manual' : 'follow',
                    signal: fetchSignal
                });

                for (const setCookie of response.headers.getSetCookie?.() || []) {
                    await this.jar.setCookie(setCookie, response.url || currentUrl).catch(() => undefined);
                }

                if (validateRedirects && response.status >= 300 && response.status < 400) {
                    const location = response.headers.get('location');
                    if (location) {
                        await response.body?.cancel().catch(() => undefined);
                        if (hop >= MAX_SANDBOX_REDIRECTS) {
                            throw new Error(`sandbox fetch blocked: too many redirects (>${MAX_SANDBOX_REDIRECTS})`);
                        }
                        const nextUrl = new URL(location, currentUrl).href;
                        await assertPublicSandboxTarget(nextUrl);
                        if (response.status === 303 || ((response.status === 301 || response.status === 302) && currentMethod === 'POST')) {
                            currentMethod = 'GET';
                            currentBody = undefined;
                        }
                        currentUrl = nextUrl;
                        continue;
                    }
                }
                break;
            }

            const retryable = response.status === 429 || (response.status === 503 && response.headers.has('retry-after'));
            const wait = retryAfterMs(response) ?? RETRY_BACKOFF_MS * (attempt + 1);
            if (retryable) {
                this.markHostBackoff(currentUrl, wait);
            }
            if (!retryable || attempt === RATE_LIMIT_ATTEMPTS - 1 || Date.now() + wait >= deadline) {
                return response;
            }
            await response.body?.cancel().catch(() => undefined); // free the socket before idling
            await abortableSleep(wait, signal);
        }
    }

    /**
     * Wait out a host-wide rate-limit block recorded by an earlier request.
     * The wait is clamped to the caller's deadline: the fetch signal then
     * decides what still fits in the budget.
     */
    private async awaitHostBackoff(url: string, deadline: number, signal?: AbortSignal): Promise<void> {
        const host = new URL(url).hostname;
        const until = this.blockedUntil.get(host);
        if (!until || until <= Date.now()) {
            this.blockedUntil.delete(host); // no-op for absent hosts
            return;
        }
        const wait = Math.max(0, Math.min(until, deadline) - Date.now());
        if (wait > 0) {
            await abortableSleep(wait, signal);
        }
    }

    /**
     * Publish a 429/503 wait to every future request on this host (only ever
     * extends the block); expired entries are pruned along the way.
     */
    private markHostBackoff(url: string, waitMs: number): void {
        const host = new URL(url).hostname;
        const now = Date.now();
        const until = now + waitMs;
        if (until > (this.blockedUntil.get(host) ?? 0)) {
            this.blockedUntil.set(host, until);
        }
        for (const [blockedHost, expires] of this.blockedUntil) {
            if (expires <= now) {
                this.blockedUntil.delete(blockedHost);
            }
        }
    }

    /**
     * Emulated BrowserWindow: fetch the page, evaluate inline scripts and the
     * given injection script in a sandboxed DOM.
     */
    async fetchUI(request: LegacyRequest | string, injectionScript?: string, timeout = 60000): Promise<unknown> {
        const url = typeof request === 'string' ? request : request.url;
        const deadline = Date.now() + timeout;
        const response = await this.fetch(request, timeout);
        let html = await response.text();
        let finalUrl = response.url || url;
        // anti-bot fallback: render in a real headless Chromium when plain HTTP
        // returns a JS/anti-bot shell (Cloudflare, JS redirect, "Loading...")
        const remainingForRender = deadline - Date.now();
        if (isAntiBotShell(html, response.status) && browserEnabled() && remainingForRender > 1000) {
            try {
                const rendered = await getPageHTML(finalUrl, Math.min(remainingForRender, 30000));
                if (!isAntiBotShell(rendered.html)) {
                    html = rendered.html;
                    finalUrl = rendered.finalUrl;
                }
            } catch {
                /* keep the HTTP html on browser failure */
            }
        }
        if (!injectionScript) {
            return undefined;
        }
        return this._evaluateInPage(finalUrl, html, injectionScript, Math.max(1000, deadline - Date.now()));
    }

    /**
     * Same emulation as fetchUI (preload scripts are ignored headless).
     */
    async fetchBrowser(
        request: LegacyRequest | string,
        _preloadScript: unknown,
        runtimeScript: string,
        _preferences?: unknown,
        timeout = 60000
    ): Promise<unknown> {
        return this.fetchUI(request, runtimeScript, timeout);
    }

    async fetchJapscan(): Promise<never> {
        throw new Error('fetchJapscan is not supported in headless mode');
    }

    _evaluateInPage(url: string, html: string, script: string, timeout?: number): Promise<unknown> {
        const timeoutMs = typeof timeout === 'number' && Number.isFinite(timeout) ? timeout : 60000;
        return evaluateIsolated({ url, html, script, timeoutMs, inlineTimeout: Math.min(timeoutMs, 10000), userAgent: this.userAgent }, (request, signal) =>
            this.fetchSandboxed(url, request, signal)
        );
    }

    private async acquireSandboxSlot(): Promise<void> {
        if (this.sandboxInFlight < MAX_SANDBOX_IN_FLIGHT) {
            this.sandboxInFlight++;
            return;
        }
        await new Promise<void>(resolve => this.sandboxWaiters.push(resolve));
    }

    private releaseSandboxSlot(): void {
        const next = this.sandboxWaiters.shift();
        if (next) {
            next(); // hand the slot over to the next queued fetch
            return;
        }
        this.sandboxInFlight = Math.max(0, this.sandboxInFlight - 1);
    }

    async fetchSandboxed(pageUrl: string, wire: WireRequest, signal?: AbortSignal): Promise<WireResponse> {
        await assertPublicSandboxTarget(wire.url);
        const timeoutMs =
            typeof wire.timeoutMs === 'number' && Number.isFinite(wire.timeoutMs)
                ? Math.min(Math.max(wire.timeoutMs, 1), MAX_SANDBOX_FETCH_TIMEOUT_MS)
                : MAX_SANDBOX_FETCH_TIMEOUT_MS;
        const headers = new Headers(wire.headers);
        if (pageUrl && !headers.has('x-referer')) {
            headers.set('x-referer', pageUrl);
        }
        const request: LegacyRequest = {
            url: wire.url,
            method: wire.method,
            headers,
            _body: wire.body || wire.bodyB64 ? wireBodyToBuffer(wire) : undefined
        };
        await this.acquireSandboxSlot();
        try {
            const response = await this.gate.run(wire.url, () => this._fetchInternal(request, timeoutMs, signal, true));
            const body = await readCappedBody(response);
            return {
                status: response.status,
                headers: [...response.headers.entries()],
                body,
                url: response.url || wire.url
            };
        } finally {
            this.releaseSandboxSlot();
        }
    }
}

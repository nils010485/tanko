/**
 * Shared plain-HTTP -> headless-browser escalation transport for anti-bot
 * sites: retry ladder, sticky browser session once a challenge was proven,
 * and the shared health-probe orchestration.
 */

import { browserEnabled, isAntiBotShell, isChallengeShell } from '../../shims/browser.js';
import { BROWSER_SESSION_MS, type BrowserResponse, browserFetch } from '../../shims/browser-session.js';
import { retryAfterMs } from '../../shims/request.js';
import type { HealthResult } from '../types.js';
import { errorMessage, SourceError } from '../types.js';

const REQUEST_TIMEOUT_MS = 60_000;
const RETRY_ATTEMPTS = 3; // initial try + 2 retries
const RETRY_BASE_DELAY_MS = 2500;

/** What _request callers actually consume of a Response (fetch or browser). */
export interface MinimalResponse {
    status: number;
    ok: boolean;
    headers: Headers;
    text(): Promise<string>;
}

/** Strip browser-forbidden headers (User-Agent, Referer): in-page fetch sends
 *  the browser's real UA and the page URL as Referer - exactly what the
 *  anti-bot expects - and overriding them would throw. */
export function toPlainInit(init: RequestInit): { method?: string; headers?: Record<string, string>; body?: string } {
    const headers: Record<string, string> = {};
    const skip = new Set(['user-agent', 'referer']);
    new Headers(init.headers as HeadersInit | undefined).forEach((value, name) => {
        if (!skip.has(name.toLowerCase())) {
            headers[name] = value;
        }
    });
    return { method: init.method, headers, body: typeof init.body === 'string' ? init.body : undefined };
}

function wrapBrowserResponse(response: BrowserResponse): MinimalResponse {
    return {
        status: response.status,
        ok: response.ok,
        headers: new Headers(response.headers),
        text: () => Promise.resolve(response.body)
    };
}

function isChallenge(status: number, body: string): boolean {
    return status === 403 || status === 503 ? isAntiBotShell(body, status) : isChallengeShell(body);
}

export interface BrowserEscalationOptions {
    id: string;
    base: string;
}

export class BrowserEscalationTransport {
    private readonly options: BrowserEscalationOptions;
    private browserUntil = 0;

    constructor(options: BrowserEscalationOptions) {
        this.options = options;
    }

    get browserMode(): boolean {
        return Date.now() < this.browserUntil;
    }

    markBrowserVerified(): void {
        this.browserUntil = Date.now() + BROWSER_SESSION_MS;
    }

    clearBrowserMode(): void {
        this.browserUntil = 0;
    }

    async request(url: string, init: RequestInit = {}, attempt = 0): Promise<MinimalResponse> {
        // sticky browser mode: a previously proven challenge skips the doomed raw attempt
        if (this.browserMode) {
            return this._browserRequest(url, init);
        }
        const method = init.method || 'GET';
        let response: Response;
        try {
            const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
            const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
            response = await fetch(url, {
                ...init,
                redirect: 'follow',
                signal
            });
        } catch (error) {
            // network/timeout failure -> transient, retry with backoff
            if (attempt < RETRY_ATTEMPTS - 1) {
                await new Promise(resolve => setTimeout(resolve, RETRY_BASE_DELAY_MS * (attempt + 1)));
                return this.request(url, init, attempt + 1);
            }
            throw new SourceError(`${method} ${url} failed after retries`, this.options.id, error);
        }
        const body = await response.text().catch(() => '');
        // proven anti-bot challenge -> escalate to the solved browser session.
        // A WAF interstitial served with HTTP 200 counts too: it would otherwise
        // parse as "no chapters found" and the failover misreads it as a content removal
        if (isChallenge(response.status, body)) {
            if (!browserEnabled()) {
                throw new SourceError(`anti-bot: ${this.options.base} requires a browser (Cloudflare); no Chromium available`, this.options.id);
            }
            return this._browserRequest(url, init);
        }
        // protection/rate-limit responses -> transient, honor Retry-After
        if ((response.status === 403 || response.status === 429 || response.status >= 500) && attempt < RETRY_ATTEMPTS - 1) {
            await new Promise(resolve => setTimeout(resolve, retryAfterMs(response) ?? RETRY_BASE_DELAY_MS * (attempt + 1)));
            return this.request(url, init, attempt + 1);
        }
        if (!response.ok) {
            // permanent client errors (404, ...) -> fail fast, no retry
            throw new SourceError(`${method} ${url} returned ${response.status}`, this.options.id);
        }
        return {
            status: response.status,
            ok: response.ok,
            headers: response.headers,
            text: () => Promise.resolve(body)
        };
    }

    async requestText(url: string, init: RequestInit = {}): Promise<string> {
        return (await this.request(url, init)).text();
    }

    /** Same request through the solved browser session (in-page fetch:
     *  cf_clearance cookies + Chrome's real TLS fingerprint, POST included). */
    private async _browserRequest(url: string, init: RequestInit): Promise<MinimalResponse> {
        const response = await browserFetch(this.options.base, url, toPlainInit(init)).catch((error: unknown) => {
            const message = errorMessage(error);
            // keep the classifiable 'anti-bot:' wording from the session layer
            throw new SourceError(
                message.startsWith('anti-bot') ? message : `${init.method || 'GET'} ${url} failed in browser session: ${message}`,
                this.options.id,
                error
            );
        });
        if (!response.ok) {
            throw new SourceError(`${init.method || 'GET'} ${url} returned ${response.status} (via browser)`, this.options.id);
        }
        // sticky browser mode only once the browser path proved itself
        this.markBrowserVerified();
        return wrapBrowserResponse(response);
    }
}

export interface ProbeOutcome {
    result: HealthResult;
    antibot: boolean;
}

/** Raw probe first; when it proves an anti-bot challenge, retry through the
 *  browser session (twice for a cold solve) and report which path answered. */
export async function checkHealthWithEscalation(
    transport: BrowserEscalationTransport,
    probeRaw: (startedAt: number) => Promise<ProbeOutcome>,
    probeBrowser: (startedAt: number) => Promise<HealthResult>
): Promise<HealthResult> {
    const startedAt = Date.now();
    const { result: raw, antibot } = await probeRaw(startedAt);
    if (raw.ok) {
        transport.clearBrowserMode();
        return { ...raw, via: 'http' };
    }
    if (!antibot) {
        return raw;
    }
    if (!browserEnabled()) {
        return { ...raw, error: 'anti-bot: Cloudflare challenge; no browser backend (needs Chromium + Xvfb - the Docker image has both)' };
    }
    try {
        const first = await probeBrowser(startedAt);
        return first.ok ? first : await probeBrowser(startedAt);
    } catch (error) {
        return { ok: false, latencyMs: Date.now() - startedAt, error: errorMessage(error) };
    }
}

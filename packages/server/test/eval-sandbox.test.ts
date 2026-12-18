/**
 * Containment contract of the page-script evaluation sandbox
 * (HeadlessRequest._evaluateInPage → isolated evaluation child).
 *
 * The sandbox intentionally runs in a dedicated child process: a remote page
 * script must never reach the server process (env, fs, cookie jar), and its
 * egress is limited to public http(s) targets. These tests encode the
 * contract - they also fail if the evaluation falls back in-process.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { HeadlessRequest } from '@tanko/core';
import { afterEach, describe, expect, it } from 'vitest';

const EMPTY_PAGE = '<html><head><title>t</title></head><body>content</body></html>';

describe('evaluation sandbox isolation', () => {
    it('does not expose the host process to page scripts', async () => {
        const result = await new HeadlessRequest()._evaluateInPage('https://page.test/a', EMPTY_PAGE, 'typeof process', 15000);
        expect(result).toBe('undefined');
    });

    it('closes the realm-intrinsic escape (Promise.constructor → process)', async () => {
        const script = `(() => {
            try {
                const host = Promise.constructor('return process')();
                return host && host.version ? 'LEAK:' + host.version : 'contained';
            } catch {
                return 'contained';
            }
        })()`;
        const result = await new HeadlessRequest()._evaluateInPage('https://page.test/b', EMPTY_PAGE, script, 15000);
        expect(result).toBe('contained');
    });

    it('keeps prototype-chain bridges out of the server environment', async () => {
        // any object handed to the context (document, timers…) is a bridge to
        // the outer realm - the child's env must be wiped, so the marker can
        // never show up on the other side
        process.env.TANKO_TEST_MARKER = 'leak-canary';
        try {
            const script = `(() => {
                try {
                    const HostFunction = document.constructor.constructor;
                    return String(HostFunction('return JSON.stringify(process.env)')());
                } catch (error) {
                    return 'bridge refused: ' + String(error);
                }
            })()`;
            const result = await new HeadlessRequest()._evaluateInPage('https://page.test/c', EMPTY_PAGE, script, 15000);
            expect(String(result)).not.toContain('leak-canary');
            expect(String(result)).not.toContain(process.version);
        } finally {
            delete process.env.TANKO_TEST_MARKER;
        }
    });

    it('still runs inline page scripts before the connector snippet', async () => {
        const html = `<html><head><title>t</title></head><body>
            <script>window.ts_reader = { getData: function () { return { pages: ['a', 'b'] }; } };</script>
        </body></html>`;
        const result = await new HeadlessRequest()._evaluateInPage('https://page.test/d', html, 'ts_reader.getData()', 15000);
        expect(result).toEqual({ pages: ['a', 'b'] });
    });

    it('times out a snippet that never settles', async () => {
        await expect(new HeadlessRequest()._evaluateInPage('https://page.test/e', EMPTY_PAGE, 'new Promise(function () {})', 700)).rejects.toThrow(
            /script evaluation timed out/
        );
    });

    describe('sandbox fetch/ajax ride the session transport', () => {
        const realFetch = globalThis.fetch;
        afterEach(() => {
            globalThis.fetch = realFetch;
        });

        it('proxies $.ajax through the parent (relative URL, page referer)', async () => {
            const pageUrl = 'http://93.184.216.34/page';
            let seenUrl = '';
            let seenReferer: string | null = null;
            globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
                seenUrl = String(input);
                seenReferer = new Headers(init?.headers).get('referer');
                return new Response('ajax-body', { status: 200, headers: { 'content-type': 'text/plain' } });
            }) as typeof fetch;

            const script = '$.ajax("/data").then(function (text) { return text; })';
            const result = await new HeadlessRequest()._evaluateInPage(pageUrl, EMPTY_PAGE, script, 15000);
            expect(result).toBe('ajax-body');
            expect(seenUrl).toBe('http://93.184.216.34/data');
            expect(seenReferer).toBe(pageUrl);
        });

        it('blocks private egress from the sandbox', async () => {
            const server = countingServer();
            await server.start();
            try {
                await expect(new HeadlessRequest()._evaluateInPage(server.url(), EMPTY_PAGE, '$.ajax("/data")', 15000)).rejects.toThrow(
                    /sandbox fetch blocked: private address/
                );
                expect(server.requests()).toBe(0);
            } finally {
                await server.close();
            }
        });

        it('caps concurrent sandbox fetches', async () => {
            let inFlight = 0;
            let peak = 0;
            globalThis.fetch = (async () => {
                inFlight++;
                peak = Math.max(peak, inFlight);
                await new Promise(resolve => setTimeout(resolve, 25));
                inFlight--;
                return new Response('ok', { status: 200 });
            }) as typeof fetch;

            const script = `Promise.all(Array.from({ length: 12 }, function (_, i) {
                return fetch('http://93.184.216.' + (i + 1) + '/x').then(function (r) { return r.text(); });
            })).then(function (all) { return all.length; })`;
            const result = await new HeadlessRequest()._evaluateInPage('http://93.184.216.1/page', EMPTY_PAGE, script, 15000);
            expect(result).toBe(12);
            expect(peak).toBe(8);
        });
    });
});

/** Tiny origin server answering /data - used to observe the proxied subrequest. */
function countingServer() {
    let hits = 0;
    const server = http.createServer((_request, response) => {
        hits++;
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end('ajax-body');
    });
    return {
        start: () => new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)),
        url: () => `http://127.0.0.1:${(server.address() as AddressInfo).port}/page`,
        requests: () => hits,
        close: () => new Promise<void>(resolve => server.close(() => resolve()))
    };
}

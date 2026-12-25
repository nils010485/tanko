/**
 * Sandboxed egress guard: child-originated requests are untrusted and may only
 * reach public http(s) targets; the parent also caps their concurrency and
 * sanitizes their timeout budget.
 */

import { isPrivateAddress } from '@tanko/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type WireRequest, type WireResponse, wireBodyToBuffer } from '../src/shims/evaluate-child.js';
import { HeadlessRequest } from '../src/shims/request.js';

describe('isPrivateAddress (shared guard)', () => {
    it('blocks private/loopback/link-local/reserved IPv4', () => {
        for (const address of ['0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '192.168.1.1', '198.18.0.1', '240.0.0.1']) {
            expect(isPrivateAddress(address)).toBe(true);
        }
        for (const address of ['8.8.8.8', '93.184.216.34', '172.32.0.1', '100.128.0.1']) {
            expect(isPrivateAddress(address)).toBe(false);
        }
    });

    it('blocks loopback/ULA/link-local/mapped IPv6 and allows public IPv6', () => {
        for (const address of ['::', '::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', '2002:0a00:1::1', '64:ff9b::808:808', '::ffff:10.0.0.1', '::ffff:a00:5']) {
            expect(isPrivateAddress(address)).toBe(true);
        }
        for (const address of ['2606:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8']) {
            expect(isPrivateAddress(address)).toBe(false);
        }
    });
});

const realFetch = globalThis.fetch;
afterEach(() => {
    globalThis.fetch = realFetch;
});

function sandboxFetch(headless: HeadlessRequest, pageUrl: string, wire: Partial<WireRequest> & { url: string }): Promise<WireResponse> {
    return (headless as unknown as { fetchSandboxed(pageUrl: string, wire: WireRequest): Promise<WireResponse> }).fetchSandboxed(pageUrl, {
        method: 'GET',
        headers: [],
        ...wire
    });
}

describe('HeadlessRequest sandboxed egress', () => {
    it('blocks private, loopback, link-local and non-http targets before fetching', async () => {
        const fetchSpy = vi.fn();
        globalThis.fetch = fetchSpy as unknown as typeof fetch;
        const headless = new HeadlessRequest();
        for (const url of [
            'http://127.0.0.1:8080/x',
            'http://169.254.169.254/latest/meta-data/',
            'http://10.0.0.5/x',
            'http://[::1]/x',
            'http://[::ffff:10.0.0.5]/x',
            'http://localhost/x',
            'file:///etc/passwd'
        ]) {
            await expect(sandboxFetch(headless, 'http://93.184.216.34/page', { url })).rejects.toThrow(/sandbox fetch blocked/);
        }
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('lets a public target through with the page referer', async () => {
        let seenUrl = '';
        let seenHeaders: Headers | undefined;
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            seenUrl = String(input);
            seenHeaders = new Headers(init?.headers);
            return new Response('payload', { status: 200, headers: { 'content-type': 'text/plain' } });
        }) as typeof fetch;

        const response = await sandboxFetch(new HeadlessRequest(), 'http://93.184.216.34/page', { url: 'http://93.184.216.34/data' });
        expect(response.status).toBe(200);
        expect(wireBodyToBuffer(response).toString()).toBe('payload');
        expect(seenUrl).toBe('http://93.184.216.34/data');
        expect(seenHeaders?.get('referer')).toBe('http://93.184.216.34/page');
    });

    it('caps concurrent child-originated fetches at 8', async () => {
        let inFlight = 0;
        let peak = 0;
        globalThis.fetch = (async () => {
            inFlight++;
            peak = Math.max(peak, inFlight);
            await new Promise(resolve => setTimeout(resolve, 20));
            inFlight--;
            return new Response('ok', { status: 200 });
        }) as typeof fetch;

        const headless = new HeadlessRequest();
        const requests = Array.from({ length: 12 }, (_, index) =>
            sandboxFetch(headless, 'http://93.184.216.1/page', { url: `http://93.184.216.${index + 1}/x` })
        );
        await Promise.all(requests);
        expect(peak).toBe(8);
    });

    it('sanitizes the child-supplied timeout and aborts a stalled fetch', async () => {
        globalThis.fetch = (async () => new Response('ok', { status: 200 })) as typeof fetch;
        const headless = new HeadlessRequest();
        await expect(sandboxFetch(headless, 'http://93.184.216.34/page', { url: 'http://93.184.216.34/x', timeoutMs: Number.NaN })).resolves.toMatchObject({
            status: 200
        });

        globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
            new Promise((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
            })) as typeof fetch;
        await expect(sandboxFetch(headless, 'http://93.184.216.34/page', { url: 'http://93.184.216.34/y', timeoutMs: 40 })).rejects.toThrow();
    });
});

/**
 * Page-image proxy route: byte-budget cache, the source's own browser-session
 * transport, and the per-host concurrency cap that keeps a chapter preview
 * from saturating the browser's connection pool / storming a CDN.
 */
import type { SourceAdapter } from '@tanko/core';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerSourceRoutes } from '../src/routes/sources.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(document.cookie)"></svg>';

// Any hostname resolves to a public address: the SSRF guard passes without network.
vi.mock('node:dns/promises', () => ({ default: { lookup: async () => [{ address: '93.184.216.34', family: 4 }] } }));

/** Boot the real source routes against a fake registry returning `adapter`. */
function boot(adapter: SourceAdapter | undefined): FastifyInstance {
    const app = Fastify();
    const registry = { get: async () => adapter, list: async () => [] } as never;
    registerSourceRoutes(
        app,
        registry,
        () => [],
        () => false
    );
    return app;
}

const pageImage = (app: FastifyInstance, url: string, sourceId = 'native') =>
    app.inject({ method: 'GET', url: `/api/sources/${sourceId}/page-image?url=${encodeURIComponent(url)}` });

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('page-image route', () => {
    it('rejects a missing url with 400', async () => {
        const app = boot(undefined);
        const response = await app.inject({ method: 'GET', url: '/api/sources/native/page-image' });
        expect(response.statusCode).toBe(400);
        await app.close();
    });

    it('serves a cached copy on the second request without re-fetching', async () => {
        const fetchMock = vi.fn(async () => new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } }));
        vi.stubGlobal('fetch', fetchMock);
        const app = boot({ id: 'native', label: 'N', kind: 'native', url: 'https://cdn.example' } as unknown as SourceAdapter);
        const url = 'https://cdn.example/01.png';

        const first = await pageImage(app, url);
        expect(first.statusCode).toBe(200);
        expect(first.headers['x-cache']).toBeUndefined();
        expect(first.rawPayload.equals(PNG)).toBe(true);

        const second = await pageImage(app, url);
        expect(second.statusCode).toBe(200);
        expect(second.headers['x-cache']).toBe('hit');
        expect(fetchMock).toHaveBeenCalledTimes(1);
        await app.close();
    });

    it("uses the source's fetchPageImage transport instead of a raw fetch", async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
        const fetchPageImage = vi.fn(async () => ({ mime: 'image/png', data: new Uint8Array(PNG) }));
        const app = boot({ id: 'native', label: 'N', kind: 'native', url: 'https://cdn.example', fetchPageImage } as unknown as SourceAdapter);

        const response = await pageImage(app, 'https://cdn.example/01.png');
        expect(response.statusCode).toBe(200);
        expect(response.rawPayload.equals(PNG)).toBe(true);
        expect(fetchPageImage).toHaveBeenCalledTimes(1);
        expect(fetchMock).not.toHaveBeenCalled();
        await app.close();
    });

    it('rejects a remote SVG, sets security headers and never caches a non-raster body', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(new Response(SVG, { status: 200, headers: { 'content-type': 'image/svg+xml' } }))
            .mockResolvedValueOnce(new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } }));
        vi.stubGlobal('fetch', fetchMock);
        const app = boot({ id: 'native', label: 'N', kind: 'native', url: 'https://cdn.example' } as unknown as SourceAdapter);
        const url = 'https://cdn.example/01.svg';

        const refused = await pageImage(app, url);
        expect(refused.statusCode).toBe(502);
        expect(refused.headers['content-type']).not.toContain('svg');

        const served = await pageImage(app, url);
        expect(served.statusCode).toBe(200);
        expect(served.headers['content-type']).toBe('image/png');
        expect(served.headers['x-content-type-options']).toBe('nosniff');
        expect(served.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
        expect(served.rawPayload.equals(PNG)).toBe(true);
        await app.close();
    });

    it('rejects a connector that returns an SVG mime type', async () => {
        const fetchPageImage = vi.fn(async () => ({ mime: 'image/svg+xml', data: new TextEncoder().encode(SVG) }));
        const app = boot({ id: 'native', label: 'N', kind: 'native', url: 'https://cdn.example', fetchPageImage } as unknown as SourceAdapter);

        const response = await pageImage(app, 'https://cdn.example/01.svg');
        expect(response.statusCode).toBe(502);
        expect(fetchPageImage).toHaveBeenCalledTimes(1);
        await app.close();
    });

    it('sets nosniff and CSP on a cached page image', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } }))
        );
        const app = boot({ id: 'native', label: 'N', kind: 'native', url: 'https://cdn.example' } as unknown as SourceAdapter);
        const url = 'https://cdn.example/02.png';
        for (const response of [await pageImage(app, url), await pageImage(app, url)]) {
            expect(response.statusCode).toBe(200);
            expect(response.headers['x-content-type-options']).toBe('nosniff');
            expect(response.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
        }
        await app.close();
    });

    it('caps concurrent outbound fetches per host', async () => {
        let active = 0;
        let maxActive = 0;
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => {
                active++;
                maxActive = Math.max(maxActive, active);
                await new Promise(resolve => setTimeout(resolve, 20));
                active--;
                return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
            })
        );
        const app = boot({ id: 'native', label: 'N', kind: 'native', url: 'https://cdn.example' } as unknown as SourceAdapter);

        const promises = Array.from({ length: 8 }, (_, i) => pageImage(app, `https://cdn.example/${i}.png`));
        const responses = await Promise.all(promises);
        expect(responses.every(response => response.statusCode === 200)).toBe(true);
        expect(maxActive).toBeLessThanOrEqual(4);
        expect(maxActive).toBeGreaterThan(0);
        await app.close();
    });
});

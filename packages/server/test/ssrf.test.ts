import { LegacySourceAdapter, type SourceAdapter } from '@tanko/core';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerDownloadRoutes } from '../src/routes/downloads.js';
import { registerSourceRoutes } from '../src/routes/sources.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

vi.mock('node:dns/promises', () => ({ default: { lookup: async () => [{ address: '93.184.216.34', family: 4 }] } }));

function bootSources(source: SourceAdapter | undefined): FastifyInstance {
    const app = Fastify();
    const registry = { get: async () => source, list: async () => [] } as never;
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

const connectorUrl = (payload: unknown) => `connector://manhuascan?payload=${Buffer.from(JSON.stringify(payload)).toString('base64')}`;

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('page-image SSRF guards', () => {
    it('rejects a connector payload pointing at a private address', async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
        const app = bootSources(undefined);
        const response = await pageImage(app, connectorUrl('http://127.0.0.1:8080/secret.png'));
        expect(response.statusCode).toBe(400);
        expect(fetchMock).not.toHaveBeenCalled();
        await app.close();
    });

    it('rejects a connector mangadex-shaped payload with a private networkNode', async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
        const app = bootSources(undefined);
        const response = await pageImage(app, connectorUrl({ networkNode: 'https://169.254.169.254/data/', hash: 'abc', file: '1.png' }));
        expect(response.statusCode).toBe(400);
        expect(fetchMock).not.toHaveBeenCalled();
        await app.close();
    });

    it('rejects a malformed or targetless connector payload', async () => {
        const app = bootSources(undefined);
        expect((await pageImage(app, connectorUrl({ foo: 'bar' }))).statusCode).toBe(400);
        expect((await pageImage(app, 'connector://manhuascan?payload=%%%')).statusCode).toBe(400);
        await app.close();
    });

    it('allows a connector payload whose target is public', async () => {
        const fetchMock = vi.fn(
            async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } })
        );
        vi.stubGlobal('fetch', fetchMock);
        const app = bootSources(undefined);
        const url = connectorUrl({ networkNode: 'https://node.mangadex.network/data/', hash: 'abc', file: '1.png' });
        const response = await pageImage(app, url);
        expect(response.statusCode).toBe(200);
        expect(String(fetchMock.mock.calls[0]?.[0])).toBe(url);
        await app.close();
    });

    it('blocks a legacy connector redirect to a private address', async () => {
        const fetchMock = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'http://10.0.0.1/secret.png' } }));
        vi.stubGlobal('fetch', fetchMock);
        const connector = {
            id: 'legacy',
            label: 'Legacy',
            url: 'https://legacy.example',
            initialized: true,
            requestOptions: { headers: new Headers({ 'x-referer': 'https://legacy.example/' }) }
        };
        const source = new LegacySourceAdapter(connector as never);
        const app = bootSources(source);
        const response = await pageImage(app, 'https://legacy.example/page.png', 'legacy');
        expect(response.statusCode).toBe(400);
        await app.close();
    });

    it('follows a legacy public redirect while keeping the legacy referer', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://cdn.example/final.png' } }))
            .mockResolvedValueOnce(new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } }));
        vi.stubGlobal('fetch', fetchMock);
        const connector = {
            id: 'legacy',
            label: 'Legacy',
            url: 'https://legacy.example',
            initialized: true,
            requestOptions: { headers: new Headers({ 'x-referer': 'https://legacy.example/' }) }
        };
        const source = new LegacySourceAdapter(connector as never);
        const app = bootSources(source);
        const response = await pageImage(app, 'https://legacy.example/page.png', 'legacy');
        expect(response.statusCode).toBe(200);
        expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get('referer')).toBe('https://legacy.example/');
        await app.close();
    });
});

describe('downloads body validation', () => {
    function bootDownloads(enqueue: ReturnType<typeof vi.fn>): FastifyInstance {
        const app = Fastify();
        const registry = { get: async (id: string) => (id === 'valid' ? { id: 'valid' } : undefined) } as never;
        const store = { findEntryByManga: () => null, markChaptersQueued: () => undefined } as never;
        registerDownloadRoutes(app, { enqueue } as never, registry, store);
        return app;
    }

    const post = (app: FastifyInstance, payload: unknown) => app.inject({ method: 'POST', url: '/api/downloads', payload: payload as object });

    it('rejects malformed sourceId, mangaId or chapters with 400', async () => {
        const enqueue = vi.fn();
        const app = bootDownloads(enqueue);
        for (const payload of [
            { sourceId: 123, mangaId: 'm', mangaTitle: 'T', chapters: [{ id: 'c', title: 'C' }] },
            { sourceId: 'valid', mangaId: null, mangaTitle: 'T', chapters: [{ id: 'c', title: 'C' }] },
            { sourceId: 'valid', mangaId: 'm', mangaTitle: 'T', chapters: [{ id: 42, title: 'C' }] },
            { sourceId: 'valid', mangaId: 'm', mangaTitle: 'T', chapters: [{ id: 'c', title: 7 }] },
            { sourceId: 'valid', mangaId: 'm', mangaTitle: 'T', chapters: [null] }
        ]) {
            expect((await post(app, payload)).statusCode).toBe(400);
        }
        expect(enqueue).not.toHaveBeenCalled();
        await app.close();
    });

    it('accepts a well-formed body', async () => {
        const enqueue = vi.fn(() => ({ enqueued: 1 }));
        const app = bootDownloads(enqueue);
        const response = await post(app, { sourceId: 'valid', mangaId: 'm', mangaTitle: 'T', chapters: [{ id: 'c', title: 'C' }] });
        expect(response.statusCode).toBe(200);
        expect(enqueue).toHaveBeenCalledTimes(1);
        await app.close();
    });
});

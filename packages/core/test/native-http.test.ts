import { afterEach, describe, expect, it, vi } from 'vitest';
import { chapterNumber, fetchJson, fetchNativeText, fetchRefererImage, fetchWithTimeout } from '../src/sources/native/http.js';

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('native http helpers', () => {
    it('fetchWithTimeout gives fetch an abort deadline and keeps an explicit signal', async () => {
        const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('ok', { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);
        await fetchWithTimeout('https://example.test/a');
        const defaultSignal = (fetchMock.mock.calls[0][1] as RequestInit).signal;
        expect(defaultSignal).toBeInstanceOf(AbortSignal);

        const controller = new AbortController();
        await fetchWithTimeout('https://example.test/b', { signal: controller.signal });
        expect((fetchMock.mock.calls[1][1] as RequestInit).signal).toBe(controller.signal);
    });

    it('fetchJson names the hostname (not the path) in its HTTP error', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('nope', { status: 404 }))
        );
        let message = '';
        try {
            await fetchJson('https://example.test/api/v1/items?q=1', { id: 'test' });
        } catch (error) {
            message = (error as Error).message;
        }
        expect(message).toContain('HTTP 404 sur example.test');
        expect(message).not.toContain('/api/v1/items');
    });

    it('fetchRefererImage sends a timeout signal', async () => {
        const fetchMock = vi.fn(
            async (_input: RequestInfo | URL, _init?: RequestInit) =>
                new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/png' } })
        );
        vi.stubGlobal('fetch', fetchMock);
        const image = await fetchRefererImage('https://cdn.test/page.jpg', {
            id: 'test',
            referer: 'https://site.test/',
            error: (status, hostname) => `HTTP ${status} on ${hostname}`
        });
        expect(image.mime).toBe('image/png');
        expect([...image.data]).toEqual([1, 2, 3]);
        expect((fetchMock.mock.calls[0][1] as RequestInit).signal).toBeInstanceOf(AbortSignal);
    });

    it('fetchNativeText sends a timeout signal', async () => {
        const fetchMock = vi.fn(
            async (_input: RequestInfo | URL, _init?: RequestInit) =>
                new Response(`<html><body>${'<p>real content</p>'.repeat(100)}</body></html>`, { status: 200 })
        );
        vi.stubGlobal('fetch', fetchMock);
        const body = await fetchNativeText('https://site.test/series', { id: 'test' });
        expect(body).toContain('real content');
        expect((fetchMock.mock.calls[0][1] as RequestInit).signal).toBeInstanceOf(AbortSignal);
    });

    it('chapterNumber reads every chapter URL shape connectors sort on', () => {
        expect(chapterNumber('https://hivetoons.org/series/x/chapter-12.5')).toBe(12.5);
        expect(chapterNumber('https://asurascans.com/comics/x/chapter/250')).toBe(250);
        expect(chapterNumber('https://www.webcomicsapp.com/en/bl/slug/4/')).toBe(4);
        expect(chapterNumber('https://drakecomic.net/series/comic/x/chapter/3')).toBe(3);
        expect(chapterNumber('https://site.test/not-a-chapter', 0)).toBe(0);
        expect(chapterNumber('https://site.test/not-a-chapter')).toBe(Number.POSITIVE_INFINITY);
    });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { GigaViewerConnector } from '../src/sources/native/gigaviewer.js';
import { KuMangaConnector } from '../src/sources/native/kumanga.js';
import { MangaDexConnector } from '../src/sources/native/mangadex.js';

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('KuMangaConnector cookie scoping', () => {
    it('does not send the cookie jar to a cross-origin redirect', async () => {
        const calls: Array<{ url: string; cookie: string | null }> = [];
        vi.stubGlobal(
            'fetch',
            vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
                const url = String(input);
                calls.push({ url, cookie: new Headers(init?.headers).get('cookie') });
                if (calls.length === 1) {
                    return new Response(null, {
                        status: 302,
                        headers: { location: 'https://tracker.example/landing', 'set-cookie': 'session=secret; Path=/' }
                    });
                }
                return new Response(`<html><body>${'manga/ '.repeat(2000)}</body></html>`, { status: 200, headers: { 'content-type': 'text/html' } });
            })
        );
        const connector = new KuMangaConnector();
        const html = await (connector as unknown as { _getText(url: string): Promise<string> })._getText('https://www.kumanga.com/');
        expect(html).toContain('manga/');
        expect(calls[0].url).toBe('https://www.kumanga.com/');
        expect(calls[1].url).toBe('https://tracker.example/landing');
        expect(calls[0].cookie).toBeNull();
        expect(calls[1].cookie).toBeNull();
    });
});

describe('MangaDexConnector getPages validation', () => {
    const CHAPTER = { id: 'c1', title: 'Ch 1' };
    const MANGA = { id: 'm1', title: 'Berserk' };

    function serveAtHome(payload: unknown) {
        const mock = vi.fn(async () => new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } }));
        vi.stubGlobal('fetch', mock);
        return mock;
    }

    it('accepts an https mangadex host', async () => {
        serveAtHome({ baseUrl: 'https://uploads.mangadex.org', chapter: { hash: 'abc123', data: ['1.png', '2.png'] } });
        const pages = await new MangaDexConnector().getPages(MANGA, CHAPTER);
        expect(pages).toEqual(['https://uploads.mangadex.org/data/abc123/1.png', 'https://uploads.mangadex.org/data/abc123/2.png']);
    });

    it('accepts a mangadex.network node', async () => {
        serveAtHome({ baseUrl: 'https://foo.bar.mangadex.network:44300/token/data/', chapter: { hash: 'abc123', data: ['1.png'] } });
        const pages = await new MangaDexConnector().getPages(MANGA, CHAPTER);
        expect(pages).toEqual(['https://foo.bar.mangadex.network:44300/token/data/data/abc123/1.png']);
    });

    it('rejects a non-https or foreign baseUrl', async () => {
        for (const baseUrl of ['http://uploads.mangadex.org', 'https://evil.example', 'https://mangadex.org.evil.example']) {
            serveAtHome({ baseUrl, chapter: { hash: 'abc123', data: ['1.png'] } });
            await expect(new MangaDexConnector().getPages(MANGA, CHAPTER)).rejects.toThrow(/Invalid MangaDex page host/);
        }
    });

    it('rejects path traversal in hash or file names', async () => {
        for (const chapter of [
            { hash: '../../etc', data: ['1.png'] },
            { hash: 'abc123', data: ['../../etc/passwd'] },
            { hash: 'abc123', data: ['a/b.png'] }
        ]) {
            serveAtHome({ baseUrl: 'https://uploads.mangadex.org', chapter });
            await expect(new MangaDexConnector().getPages(MANGA, CHAPTER)).rejects.toThrow(/Invalid MangaDex page host/);
        }
    });
});

describe('GigaViewerConnector atom feed pinning', () => {
    it('refuses a cross-origin atom feed link', async () => {
        const connector = new GigaViewerConnector({ id: 'giga', label: 'Giga', base: 'https://giga.example' });
        const html = `<html><head><link rel="alternate" type="application/atom+xml" href="https://evil.example/atom/series/1"></head><body>${'lorem ipsum '.repeat(3000)}</body></html>`;
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response(html, { status: 200, headers: { 'content-type': 'text/html' } }))
        );
        await expect(connector.getChapters({ id: 'https://giga.example/series/1', title: 'Serie' })).rejects.toThrow(/Blocked cross-origin/);
    });
});

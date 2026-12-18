import { afterEach, describe, expect, it, vi } from 'vitest';
import { AzoraFlyConnector } from '../src/sources/native/azorofly.js';
import { TappytoonConnector } from '../src/sources/native/tappytoon.js';
import { VComicsConnector } from '../src/sources/native/vcomics.js';
import { ZeurelScanConnector } from '../src/sources/native/zeurelscan.js';

afterEach(() => {
    vi.unstubAllGlobals();
});

function pad(html: string): string {
    return html.replace('</body>', `<footer>${'filler content '.repeat(120)}</footer></body>`);
}

describe('VComicsConnector', () => {
    it('keeps out-of-range numeric entities verbatim instead of throwing', async () => {
        const rawProps = JSON.stringify({
            initialChap: [1, [[0, { slug: [0, 'chapter-1'], number: [0, 1], title: [0, 'T&#99999999;'] }]]]
        });
        const escaped = rawProps.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
        const html = `<html><body><astro-island props="${escaped}"></astro-island></body></html>`;
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response(html, { status: 200 }))
        );
        const connector = new VComicsConnector({ id: 'vc', label: 'VC', base: 'https://vc.test' });
        const chapters = await connector.getChapters({ id: 'serie', title: 'Serie', url: 'https://vc.test/series/serie' });
        expect(chapters).toHaveLength(1);
        expect(chapters[0].title).toBe('Chapter 1 - T&#99999999;');
    });

    it('passes the per-page size and empty-query fallback as options', async () => {
        const fetchMock = vi.fn(
            async (_input: RequestInfo | URL, _init?: RequestInit) =>
                new Response(JSON.stringify({ posts: [{ slug: 'one', postTitle: 'One' }] }), { status: 200 })
        );
        vi.stubGlobal('fetch', fetchMock);
        const connector = new AzoraFlyConnector();
        const results = await connector.searchMangas('');
        expect(String(fetchMock.mock.calls[0][0])).toBe('https://azorafly.com/api/query?searchTerm=a&perPage=100');
        expect(results).toEqual([{ id: 'one', title: 'One', url: 'https://azorafly.com/series/one', thumbnail: undefined, languages: ['ar'] }]);
    });
});

describe('ZeurelScanConnector', () => {
    it('parses the slug from the pinned series URL so relative manga urls work', async () => {
        const page = pad(`<html><body>
            <a href="/read/foo/2">Capitolo 2</a>
            <a href="/read/foo/1">Capitolo 1</a>
            </body></html>`);
        const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(page, { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);
        const connector = new ZeurelScanConnector();
        const chapters = await connector.getChapters({ id: '/serie/foo', title: 'Foo', url: '/serie/foo' });
        expect(String(fetchMock.mock.calls[0][0])).toBe('https://www.zeurelscan.com/serie/foo');
        expect(chapters.map(chapter => chapter.title)).toEqual(['Capitolo 1', 'Capitolo 2']);
    });
});

describe('TappytoonConnector', () => {
    function nextData(token: string): string {
        const payload = JSON.stringify({ props: { initialState: { axios: { headers: { Authorization: `Bearer ${token}`, 'X-Device-Uuid': 'uuid' } } } } });
        return `<html><head></head><body><script id="__NEXT_DATA__" type="application/json">${payload}</script></body></html>`;
    }

    it('re-bootstraps the device bearer once when the API answers 401', async () => {
        let bootstrap = 0;
        const apiHeaders: Array<Record<string, string>> = [];
        const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            if (url === 'https://www.tappytoon.com/en/comics/discover') {
                bootstrap++;
                return new Response(nextData(`token-${bootstrap}`), { status: 200 });
            }
            const headers = init?.headers as Record<string, string>;
            apiHeaders.push(headers);
            if (apiHeaders.length === 1) {
                return new Response(JSON.stringify({ message: 'expired' }), { status: 401 });
            }
            return new Response(JSON.stringify([{ id: 7, title: 'Solo', slug: 'solo' }]), { status: 200 });
        });
        vi.stubGlobal('fetch', fetchMock);
        const connector = new TappytoonConnector();
        const results = await connector.searchMangas('');
        expect(results.map(manga => manga.id)).toEqual(['7']);
        expect(bootstrap).toBe(2);
        expect(apiHeaders[0].Authorization).toBe('Bearer token-1');
        expect(apiHeaders[1].Authorization).toBe('Bearer token-2');
    });

    it('fails after a second 401 instead of looping', async () => {
        let bootstrap = 0;
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url === 'https://www.tappytoon.com/en/comics/discover') {
                bootstrap++;
                return new Response(nextData(`token-${bootstrap}`), { status: 200 });
            }
            return new Response(JSON.stringify({ message: 'expired' }), { status: 401 });
        });
        vi.stubGlobal('fetch', fetchMock);
        const connector = new TappytoonConnector();
        await expect(connector.searchMangas('')).rejects.toThrow(/API 401/);
        expect(bootstrap).toBe(2);
    });
});

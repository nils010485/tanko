import { isPrivateAddress } from '@tanko/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { raceAbort } from '../src/shims/abort-scope.js';
import { DrakeScansConnector } from '../src/sources/native/drakescans.js';
import { fetchNativeText } from '../src/sources/native/http.js';
import { MagaPokeConnector } from '../src/sources/native/magapoke.js';

const MIN_REAL_PAGE_BYTES = 1000;

function htmlPage(inner: string): string {
    return `<!doctype html><html><body>${inner}${' '.repeat(MIN_REAL_PAGE_BYTES)}</body></html>`;
}

function rscPage(payload: unknown): string {
    const chunk = JSON.stringify(JSON.stringify(payload)).slice(1, -1);
    return htmlPage(`<script>self.__next_f.push([1,"${chunk}"])</script>`);
}

describe('audit regressions (@tanko/shared & @tanko/core)', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('strips IPv6 zone identifiers in isPrivateAddress', () => {
        expect(isPrivateAddress('fe80::1%eth0')).toBe(true);
        expect(isPrivateAddress('fe80::1%25en0')).toBe(true);
        expect(isPrivateAddress('::1%lo')).toBe(true);
        expect(isPrivateAddress('2606:4700:4700::1111')).toBe(false);
    });

    it('raceAbort suppresses unhandled rejection when signal is already aborted', async () => {
        const controller = new AbortController();
        controller.abort(new Error('already-aborted'));
        let rejectLater!: (err: Error) => void;
        const pending = new Promise<string>((_, reject) => {
            rejectLater = reject;
        });

        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => unhandled.push(reason);
        process.on('unhandledRejection', onUnhandled);
        try {
            await expect(raceAbort(pending, controller.signal)).rejects.toThrow('already-aborted');
            rejectLater(new Error('late-rejection'));
            await new Promise(resolve => setImmediate(resolve));
            expect(unhandled).toHaveLength(0);
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
    });

    it('fetchNativeText merges custom headers while preserving default User-Agent', async () => {
        const body = htmlPage('<p>ok</p>');
        let seenHeaders: Headers | undefined;
        vi.stubGlobal(
            'fetch',
            vi.fn(async (_url: string, init?: RequestInit) => {
                seenHeaders = new Headers(init?.headers);
                return new Response(body, { status: 200 });
            })
        );

        const text = await fetchNativeText('https://example.test/api', {
            id: 'test-native',
            init: { headers: { 'X-Custom': '1' } }
        });
        expect(text).toBe(body);
        expect(seenHeaders?.get('x-custom')).toBe('1');
        expect(seenHeaders?.get('user-agent')).toContain('Mozilla/5.0');
    });

    it('MagaPokeConnector extracts chapter <link> URLs from RSS XML without HTML5 void-tag truncation', async () => {
        const rss = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <item>
    <title>第2話 テスト</title>
    <link>https://pocket.shonenmagazine.com/episode/9876543210</link>
  </item>
  <item>
    <title>第1話 テスト</title>
    <link>https://pocket.shonenmagazine.com/episode/1234567890</link>
  </item>
</channel></rss>`;
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response(rss, { status: 200, headers: { 'content-type': 'application/xml' } }))
        );

        const connector = new MagaPokeConnector();
        const chapters = await connector.getChapters({ id: '/title/42', title: 'Test' });
        expect(chapters).toEqual([
            { id: '1234567890', title: '第1話 テスト', url: 'https://pocket.shonenmagazine.com/title/42/episode/1234567890' },
            { id: '9876543210', title: '第2話 テスト', url: 'https://pocket.shonenmagazine.com/title/42/episode/9876543210' }
        ]);
    });

    it('DrakeScansConnector continues pagination even when some rows on page 1 are locked', async () => {
        const row = (number: number, isLocked: boolean) => ({ id: String(number), number, title: `Chapter ${number}`, isLocked });
        const page1 = Array.from({ length: 100 }, (_, i) => row(i + 1, i % 2 === 0));
        const page2 = [row(101, false), row(102, false)];
        const fetchMock = vi.fn(async (url: string) => {
            const chapters = url.includes('page=2') ? page2 : page1;
            return new Response(rscPage({ chapters }), { status: 200 });
        });
        vi.stubGlobal('fetch', fetchMock);

        const connector = new DrakeScansConnector();
        const chapters = await connector.getChapters({ id: '99:test-slug', title: 'Test' });
        expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['https://drakecomic.net/99:test-slug', 'https://drakecomic.net/99:test-slug?page=2']);
        expect(chapters).toHaveLength(52);
        expect(chapters[0].title).toBe('Chapter 2');
        expect(chapters.at(-1)?.title).toBe('Chapter 102');
    });
});

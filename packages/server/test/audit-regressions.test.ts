import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SourceAdapter } from '@tanko/core';
import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Database } from '../src/db.js';
import { countZipEntriesAsync, StreamingCbzWriter } from '../src/downloader/archive.js';
import { fetchPageWithRetries } from '../src/downloader/pages.js';
import { sanitizeName } from '../src/downloader/paths.js';
import { DomainGate } from '../src/downloader/rate-limiter.js';
import { parseChapterNumber } from '../src/import/scanner.js';
import { migrateLibrarySchema } from '../src/library/schema.js';
import { ByteBudgetCache } from '../src/util/image-cache.js';

const VALID_PNG = Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082',
    'hex'
);

const tempDirs: string[] = [];

function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tanko-audit-test-'));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

describe('audit regressions (@tanko/server)', () => {
    it('StreamingCbzWriter writes a valid STORE-only CBZ archive and cleans up on abort', async () => {
        const dir = makeTempDir();
        const cbzFile = path.join(dir, 'Chapter 1.cbz');
        const paths = { directory: path.join(dir, 'Chapter 1'), cbzFile };

        const writer = new StreamingCbzWriter(paths);
        await writer.appendFile('01.png', VALID_PNG);
        await writer.appendFile('02.png', VALID_PNG);
        await writer.finalize('Test Manga', 'Chapter 1', 2);

        expect(fs.existsSync(cbzFile)).toBe(true);
        expect(fs.existsSync(`${cbzFile}.part`)).toBe(false);
        expect(await countZipEntriesAsync(cbzFile)).toBe(3);

        const loaded = await JSZip.loadAsync(fs.readFileSync(cbzFile));
        expect(Object.keys(loaded.files).sort()).toEqual(['01.png', '02.png', 'ComicInfo.xml']);
        const page1 = await loaded.file('01.png')?.async('nodebuffer');
        expect(page1?.equals(VALID_PNG)).toBe(true);

        const abortPaths = { directory: path.join(dir, 'Chapter 2'), cbzFile: path.join(dir, 'Chapter 2.cbz') };
        const aborted = new StreamingCbzWriter(abortPaths);
        await aborted.appendFile('01.png', VALID_PNG);
        expect(fs.existsSync(`${abortPaths.cbzFile}.part`)).toBe(true);
        await aborted.abort();
        expect(fs.existsSync(`${abortPaths.cbzFile}.part`)).toBe(false);
    });

    it('ByteBudgetCache refuses oversized entries without evicting warm cache entries', () => {
        const cache = new ByteBudgetCache<string>(100, value => value.length);
        cache.set('a', 'x'.repeat(40));
        cache.set('b', 'y'.repeat(40));
        cache.set('huge', 'z'.repeat(120));
        expect(cache.get('huge')).toBeUndefined();
        expect(cache.get('a')).toBe('x'.repeat(40));
        expect(cache.get('b')).toBe('y'.repeat(40));

        cache.prune((_val, key) => key === 'a');
        expect(cache.get('a')).toBeUndefined();
        cache.set('c', 'w'.repeat(60));
        expect(cache.get('b')).toBe('y'.repeat(40));
        expect(cache.get('c')).toBe('w'.repeat(60));
    });

    it('normalizeAsuraChapters deduplicates 3-way duplicate chapter rows without UNIQUE failure', () => {
        const dir = makeTempDir();
        const db = new Database(path.join(dir, 'asura.db'));
        try {
            migrateLibrarySchema(db);
            db.db
                .prepare(
                    `INSERT INTO library (id, source_id, source_label, manga_id, title, added_at)
                     VALUES (1, 'asurascans', 'Asura Scans', '/comics/solo-leveling-a1b2c3d4', 'Solo Leveling', '2025-01-01T00:00:00Z')`
                )
                .run();
            const insertChap = db.db.prepare(
                `INSERT INTO library_chapters (entry_id, chapter_id, title, status, discovered_at)
                 VALUES (1, ?, 'Chapter 1', ?, '2025-01-01T00:00:00Z')`
            );
            insertChap.run('/comics/solo-leveling-11111111/chapter/1', 'new');
            insertChap.run('/comics/solo-leveling-22222222/chapter/1', 'downloaded');
            insertChap.run('/comics/solo-leveling-33333333/chapter/1', 'missing');

            db.db.prepare("DELETE FROM settings WHERE key = 'schema.asuraIdsNormalized'").run();

            expect(() => migrateLibrarySchema(db)).not.toThrow();

            const rows = db.db.prepare('SELECT chapter_id, status FROM library_chapters WHERE entry_id = 1').all() as Array<{
                chapter_id: string;
                status: string;
            }>;
            expect(rows).toEqual([{ chapter_id: '/comics/solo-leveling/chapter/1', status: 'downloaded' }]);
        } finally {
            db.close();
        }
    });

    it('parseChapterNumber handles accented épisode and glued Ch12 tokens', () => {
        expect(parseChapterNumber('Vol.1 épisode 3')).toBe(3);
        expect(parseChapterNumber('Mob Psycho 100 Ch12.cbz')).toBe(12);
        expect(parseChapterNumber('One Piece Épisode 1044.cbz')).toBe(1044);
    });

    it('sanitizeName strips leading dots and caps UTF-8 byte length for CJK titles', () => {
        expect(sanitizeName('.Hack//Sign')).toBe('HackSign');
        expect(sanitizeName('...hidden')).toBe('hidden');
        const longCjk = '日本語のタイトル'.repeat(30);
        const sanitized = sanitizeName(longCjk);
        expect(Buffer.byteLength(sanitized, 'utf8')).toBeLessThanOrEqual(200);
        expect(sanitized.length).toBeGreaterThan(0);
    });

    it('fetchPageWithRetries rejects 0-byte bodies and HTML payloads disguised with image/jpeg Content-Type', async () => {
        const fakeSource = { id: 'test-src', label: 'Test', url: 'https://example.test', kind: 'native', tags: [] } as unknown as SourceAdapter;
        const gate = new DomainGate(0);
        const drain = async <T>(promise: Promise<T>): Promise<T> => {
            for (let i = 0; i < 15; i++) {
                await vi.advanceTimersByTimeAsync(1000);
            }
            return promise;
        };

        vi.useFakeTimers();
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response(new Uint8Array(0), { status: 200, headers: { 'content-type': 'image/jpeg' } }))
        );
        const emptyErr = await drain(fetchPageWithRetries('https://cdn.example.test/empty.jpg', fakeSource, gate).catch(e => e as Error));
        expect(emptyErr).toBeInstanceOf(Error);
        expect((emptyErr as Error).message).toMatch(/non-image page/);

        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response('<html><body>Cloudflare Challenge</body></html>', { status: 200, headers: { 'content-type': 'image/jpeg' } }))
        );
        const fakeErr = await drain(fetchPageWithRetries('https://cdn.example.test/fake.jpg', fakeSource, gate).catch(e => e as Error));
        expect(fakeErr).toBeInstanceOf(Error);
        expect((fakeErr as Error).message).toMatch(/non-image page|Cloudflare/);

        vi.useRealTimers();
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response(VALID_PNG, { status: 200, headers: { 'content-type': 'application/octet-stream' } }))
        );
        const page = await fetchPageWithRetries('https://cdn.example.test/real.png', fakeSource, gate);
        expect(page.mime).toBe('image/png');
        expect(page.data.byteLength).toBe(VALID_PNG.byteLength);
    });
});

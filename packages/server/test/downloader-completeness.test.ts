/**
 * Regression tests for downloader output completeness: page-count check on
 * img folders whatever the configured format, atomic CBZ finalization, page
 * body cap, and stable page-name padding across a page-list refresh.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SourceAdapter } from '@tanko/core';
import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { finalizeCbz } from '../src/downloader/archive.js';
import { downloadChapterPages } from '../src/downloader/chapter-download.js';
import { fetchPage } from '../src/downloader/pages.js';
import { chapterPaths, outputExists } from '../src/downloader/paths.js';
import type { JobRow } from '../src/downloader/queue.js';
import { DomainGate } from '../src/downloader/rate-limiter.js';
import type { EventBus } from '../src/ws.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

function tempBase(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'tanko-dl-'));
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe('outputExists page-count completeness', () => {
    it('treats a partial img folder as missing even when the format is cbz', () => {
        const base = tempBase();
        try {
            const planned = chapterPaths(base, 'Src', 'Serie', 'Ch.1');
            fs.mkdirSync(planned.directory, { recursive: true });
            fs.writeFileSync(path.join(planned.directory, '1.png'), 'x');
            fs.writeFileSync(path.join(planned.directory, '2.png'), 'x');
            const paths = chapterPaths(base, 'Src', 'Serie', 'Ch.1');
            expect(paths.existing).toBe(planned.directory);
            expect(outputExists(paths, 'cbz', 30)).toBe(false);
            expect(outputExists(paths, 'cbz', 2)).toBe(true);
        } finally {
            fs.rmSync(base, { recursive: true, force: true });
        }
    });

    it('treats a complete img folder as existing for the cbz format too', () => {
        const base = tempBase();
        try {
            const planned = chapterPaths(base, 'Src', 'Serie', 'Ch.2');
            fs.mkdirSync(planned.directory, { recursive: true });
            fs.writeFileSync(path.join(planned.directory, '1.png'), 'x');
            fs.writeFileSync(path.join(planned.directory, '2.png'), 'x');
            const paths = chapterPaths(base, 'Src', 'Serie', 'Ch.2');
            expect(paths.existing).toBe(planned.directory);
            expect(outputExists(paths, 'cbz', 2)).toBe(true);
        } finally {
            fs.rmSync(base, { recursive: true, force: true });
        }
    });

    it('accepts an existing CBZ whatever the expected page count', () => {
        const base = tempBase();
        try {
            const planned = chapterPaths(base, 'Src', 'Serie', 'Ch.3');
            fs.mkdirSync(path.dirname(planned.cbzFile), { recursive: true });
            fs.writeFileSync(planned.cbzFile, 'x');
            const paths = chapterPaths(base, 'Src', 'Serie', 'Ch.3');
            expect(paths.existing).toBe(planned.cbzFile);
            expect(outputExists(paths, 'cbz', 500)).toBe(true);
        } finally {
            fs.rmSync(base, { recursive: true, force: true });
        }
    });

    it('does not count subdirectories or hidden files as pages', () => {
        const base = tempBase();
        try {
            const planned = chapterPaths(base, 'Src', 'Serie', 'Ch.4');
            fs.mkdirSync(path.join(planned.directory, 'extra'), { recursive: true });
            fs.writeFileSync(path.join(planned.directory, '1.png'), 'x');
            fs.writeFileSync(path.join(planned.directory, '.DS_Store'), 'x');
            fs.writeFileSync(path.join(planned.directory, 'extra', '2.png'), 'x');
            const paths = chapterPaths(base, 'Src', 'Serie', 'Ch.4');
            expect(paths.existing).toBe(planned.directory);
            expect(outputExists(paths, 'img', 2)).toBe(false);
            expect(outputExists(paths, 'img', 1)).toBe(true);
        } finally {
            fs.rmSync(base, { recursive: true, force: true });
        }
    });
});

describe('finalizeCbz atomicity', () => {
    it('keeps the previous archive and removes the .part file when the new one is invalid', async () => {
        const base = tempBase();
        try {
            const paths = chapterPaths(base, 'Src', 'Serie', 'Ch.1');
            fs.mkdirSync(path.dirname(paths.cbzFile), { recursive: true });
            const valid = new JSZip();
            valid.file('page_001.jpg', Buffer.alloc(32, 1));
            fs.writeFileSync(paths.cbzFile, Buffer.from(await valid.generateAsync({ compression: 'STORE', type: 'nodebuffer' })));
            const broken = new JSZip();
            broken.file('page_001.jpg', Buffer.alloc(32, 1));
            broken.file('page_002.jpg', Buffer.alloc(32, 2));

            await expect(finalizeCbz(broken, paths, 'Manga', 'Chapter 1', 3)).rejects.toThrow(/2\/3/);
            const reread = await JSZip.loadAsync(fs.readFileSync(paths.cbzFile));
            expect(Object.keys(reread.files)).toEqual(['page_001.jpg']);
            expect(fs.existsSync(`${paths.cbzFile}.part`)).toBe(false);
        } finally {
            fs.rmSync(base, { recursive: true, force: true });
        }
    });

    it('leaves no archive behind when the page count does not match', async () => {
        const base = tempBase();
        try {
            const paths = chapterPaths(base, 'Src', 'Serie', 'Ch.2');
            const zip = new JSZip();
            zip.file('page_001.jpg', Buffer.alloc(32, 1));
            await expect(finalizeCbz(zip, paths, 'Manga', 'Chapter 2', 2)).rejects.toThrow(/1\/2/);
            expect(fs.existsSync(paths.cbzFile)).toBe(false);
            expect(fs.existsSync(`${paths.cbzFile}.part`)).toBe(false);
        } finally {
            fs.rmSync(base, { recursive: true, force: true });
        }
    });
});

describe('fetchPage body cap', () => {
    const source = { id: 'native', label: 'Native', kind: 'native', url: 'https://example.test' } as unknown as SourceAdapter;

    it('refuses a page announcing more bytes than the cap', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } }))
        );
        await expect(fetchPage('https://example.test/1.png', source, 8)).rejects.toThrow(/too large/i);
    });

    it('refuses a streamed page exceeding the cap even without content-length', async () => {
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new Uint8Array(1024));
                controller.close();
            }
        });
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response(body, { status: 200, headers: { 'content-type': 'image/png' } }))
        );
        await expect(fetchPage('https://example.test/2.png', source, 512)).rejects.toThrow(/too large/i);
    });

    it('accepts a page within the cap and sniffs its mime', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } }))
        );
        const page = await fetchPage('https://example.test/3.png', source, 1024);
        expect(page.mime).toBe('image/png');
        expect(page.data.length).toBe(PNG.length);
    });
});

describe('downloadChapterPages padding', () => {
    it('keeps the page-name padding stable when a page-list refresh grows the list', async () => {
        const realSetTimeout = globalThis.setTimeout;
        vi.useFakeTimers();
        const base = tempBase();
        try {
            const paths = chapterPaths(base, 'Src', 'Serie', 'Ch.1');
            fs.mkdirSync(paths.directory, { recursive: true });
            const initial = [1, 2, 3].map(i => `https://cdn.example/old-${i}.png`);
            const fresh = Array.from({ length: 12 }, (_, i) => `https://cdn.example/fresh-${i + 1}.png`);
            const getPages = vi.fn(async () => fresh);
            const fetchPageImage = vi.fn(async (url: string) => {
                if (url.includes('old-2')) {
                    throw new Error('expired token');
                }
                return { mime: 'image/png', data: new Uint8Array(PNG) };
            });
            const source = { id: 'signed', label: 'Signed', kind: 'native', url: 'https://cdn.example', getPages, fetchPageImage } as unknown as SourceAdapter;
            const row = {
                id: 1,
                manga_id: 'm',
                manga_title: 'Manga',
                chapter_id: 'c',
                chapter_title: 'Chapter 1'
            } as JobRow;
            const ctx = {
                events: { publishLog: () => undefined } as unknown as EventBus,
                gate: new DomainGate(0),
                checkCancel: () => undefined,
                waitWhilePaused: async () => undefined,
                update: () => undefined
            };

            let outcome: { ok: true; value: { mode: 'cbz' | 'img'; pageCount: number } } | { ok: false; error: unknown } | undefined;
            const tracked = downloadChapterPages(row, initial, source, paths, undefined, ctx).then(
                value => {
                    outcome = { ok: true, value };
                },
                error => {
                    outcome = { ok: false, error };
                }
            );
            for (let i = 0; i < 500 && !outcome; i++) {
                await vi.advanceTimersByTimeAsync(1000);
                await new Promise<void>(resolve => realSetTimeout(resolve, 10));
            }
            await tracked;
            if (!outcome?.ok) {
                throw outcome?.error ?? new Error('chapter download did not settle');
            }
            const result = outcome.value;
            expect(result).toEqual({ mode: 'img', pageCount: 12 });
            const names = fs.readdirSync(paths.directory);
            expect(names.some(name => name.startsWith('0'))).toBe(false);
            expect(names.map(name => Number(name.replace('.png', ''))).sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
        } finally {
            vi.useRealTimers();
            fs.rmSync(base, { recursive: true, force: true });
        }
    });
});

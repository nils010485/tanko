import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { WsEvent } from '@tanko/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Database } from '../src/db.js';
import { DownloadQueue } from '../src/downloader/queue.js';
import { revertCancelledChapter } from '../src/library/chapters.js';
import { migrateLibrarySchema } from '../src/library/schema.js';
import { EventBus } from '../src/ws.js';

// A tiny 1x1 PNG served by a local HTTP server stands in for a real source.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

let server: http.Server;
let baseUrl: string;
let tmpDir: string;
let database: Database;
let queue: DownloadQueue;
let bus: EventBus;

const fakeSource = {
    id: 'test-source',
    label: 'Test Source',
    tags: ['test'],
    kind: 'native',
    url: undefined,
    initialize: async () => undefined,
    searchMangas: async () => [],
    getChapters: async () => [],
    getPages: async () => [`${baseUrl}/page1.png`, `${baseUrl}/page2.png`, `${baseUrl}/page3.png`],
    checkHealth: async () => ({ ok: true, latencyMs: 1 })
};

// Sources whose getPages waits until the test opens the gate: the scheduler
// marks their jobs "downloading" but they never finish, so tests can observe
// the steady-state concurrency per source.
let gateOpen = false;
const gateWaiters: Array<() => void> = [];
const openGate = () => {
    gateOpen = true;
    for (const waiter of gateWaiters.splice(0)) {
        waiter();
    }
};
const gatedSource = (id: string, label: string) => ({
    ...fakeSource,
    id,
    label,
    getPages: async () => {
        if (!gateOpen) {
            await new Promise<void>(resolve => gateWaiters.push(resolve));
        }
        return [`${baseUrl}/page1.png`];
    }
});
const gatedA = gatedSource('gated-a', 'Gated A');
const gatedB = gatedSource('gated-b', 'Gated B');
// Signed-URL source: the first page list points at an expired token (the
// server answers with an HTML error page); refreshed lists return a working
// URL - exercises the mid-chapter page-list recovery.
let signedCalls = 0;
const signedSource = {
    ...fakeSource,
    id: 'signed-source',
    label: 'Signed Source',
    getPages: async () => {
        signedCalls++;
        return signedCalls <= 1 ? [`${baseUrl}/stale/page.webp?acc=token&expires=1`] : [`${baseUrl}/fresh/page.webp`];
    }
};
// connector:// source: the engine fetch-wrapper is not installed in tests, so
// fetching the pseudo-protocol fails instantly - enough to assert the decoded
// URL ends up in the error message.
const connectorPayload = Buffer.from(JSON.stringify('https://s8.example.xyz/res/manga/solo/chapter-0/254886.webp?acc=abc&expires=1787453307')).toString(
    'base64'
);
const connectorSource = {
    ...fakeSource,
    id: 'connector-source',
    label: 'Connector Source',
    getPages: async () => [`connector://manhuascan?payload=${connectorPayload}`]
};
const sourcesById: Record<string, unknown> = {
    'test-source': fakeSource,
    'gated-a': gatedA,
    'gated-b': gatedB,
    'signed-source': signedSource,
    'connector-source': connectorSource
};
const fakeRegistry: any = {
    get: async (id: string) => sourcesById[id],
    list: async () => [fakeSource]
};

function waitForJob(jobId: number, statuses: string[], timeoutMs = 20000): Promise<any> {
    const startedAt = Date.now();
    return new Promise((resolve, reject) => {
        const timer = setInterval(() => {
            const row = database.db.prepare('SELECT * FROM download_jobs WHERE id = ?').get(jobId) as any;
            if (row && statuses.includes(row.status)) {
                clearInterval(timer);
                resolve(row);
            } else if (Date.now() - startedAt > timeoutMs) {
                clearInterval(timer);
                reject(new Error(`Job ${jobId} did not reach ${statuses.join('|')} in time (status: ${row?.status})`));
            }
        }, 200);
    });
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

beforeAll(async () => {
    server = http.createServer((request, response) => {
        if (request.url?.startsWith('/stale')) {
            // stands in for a CDN rejecting an expired signed URL with an HTML error page
            response.writeHead(200, { 'Content-Type': 'text/html' });
            response.end('<html>expired token</html>');
            return;
        }
        response.writeHead(200, { 'Content-Type': 'image/png' });
        response.end(PNG);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'haku-test-'));
    database = new Database(tmpDir);
    migrateLibrarySchema(database);
    bus = new EventBus();
    queue = new DownloadQueue({
        db: database,
        registry: fakeRegistry,
        events: bus,
        settings: {
            dataDirectory: path.join(tmpDir, 'downloads'),
            directoryLayout: 'source',
            chapterFormat: 'img',
            parallelSources: 1,
            concurrencyPerSource: 2,
            throttleMs: 10
        },
        onJobFinished: job => {
            // mirrors the production wiring in server/src/index.ts: a cancel
            // restores the library chapter's pre-queue status
            if (job.status === 'cancelled' && job.entryId != null) {
                revertCancelledChapter({ db: database } as never, job.entryId, job.chapterId);
            }
        }
    });
});

afterAll(async () => {
    queue.stop();
    database.close();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('DownloadQueue', () => {
    it('downloads a chapter and broadcasts an idle queue after completion', async () => {
        const spy = vi.spyOn(bus, 'publish');
        const { added } = queue.enqueue([
            {
                sourceId: 'test-source',
                mangaId: 'manga-1',
                mangaTitle: 'Test Manga',
                chapterId: 'chapter-1',
                chapterTitle: 'Chapter 1'
            }
        ]);
        expect(added).toBe(1);

        const row = await waitForJob(1, ['completed']);
        const statuses = spy.mock.calls.map(([event]) => event).filter(event => event.type === 'queue.status');
        spy.mockRestore();
        expect(statuses.at(-1)?.status).toEqual({ paused: false, active: 0, queued: 0 });
        expect(row.pages_total).toBe(3);
        expect(row.pages_done).toBe(3);

        const directory = path.join(tmpDir, 'downloads', 'Test Source', 'Test Manga', 'Chapter 1');
        const files = fs.readdirSync(directory).sort();
        expect(files).toEqual(['1.png', '2.png', '3.png']);
    });

    it('deduplicates identical chapters', () => {
        const result = queue.enqueue([
            {
                sourceId: 'test-source',
                mangaId: 'manga-1',
                mangaTitle: 'Test Manga',
                chapterId: 'chapter-1',
                chapterTitle: 'Chapter 1'
            }
        ]);
        expect(result.added).toBe(0);
        expect(result.skipped).toBe(1);
    });

    it('fails cleanly for an unknown source', async () => {
        queue.enqueue([
            {
                sourceId: 'missing-source',
                mangaId: 'manga-x',
                mangaTitle: 'Ghost',
                chapterId: 'chapter-x',
                chapterTitle: 'Chapter X'
            }
        ]);
        const rows = database.db.prepare('SELECT * FROM download_jobs WHERE source_id = ?').all('missing-source') as any[];
        const row = await waitForJob(rows[0].id, ['failed']);
        expect(row.error).toContain('not found');
    });

    it('requeues failed jobs via enqueue', async () => {
        queue.pause();
        const before = database.db.prepare('SELECT status FROM download_jobs WHERE source_id = ?').get('missing-source') as any;
        expect(before.status).toBe('failed');
        const result = queue.enqueue([
            {
                sourceId: 'missing-source',
                mangaId: 'manga-x',
                mangaTitle: 'Ghost',
                chapterId: 'chapter-x',
                chapterTitle: 'Chapter X'
            }
        ]);
        expect(result.retried).toBe(1);
        const after = database.db.prepare('SELECT status FROM download_jobs WHERE source_id = ?').get('missing-source') as any;
        expect(after.status).toBe('queued');
        queue.resume();
    });

    it('cancels a queued job', async () => {
        queue.pause();
        queue.enqueue([
            {
                sourceId: 'test-source',
                mangaId: 'manga-1',
                mangaTitle: 'Test Manga',
                chapterId: 'chapter-cancel',
                chapterTitle: 'Chapter Cancel'
            }
        ]);
        const rows = database.db.prepare('SELECT * FROM download_jobs WHERE chapter_id = ?').all('chapter-cancel') as any[];
        expect(queue.cancel(rows[0].id)).toBe(true);
        const row = await waitForJob(rows[0].id, ['cancelled']);
        expect(row.status).toBe('cancelled');
        queue.resume();
    });

    it('cancelling a queued job reverts the linked library chapter', async () => {
        queue.pause();
        const entry = database.db
            .prepare(
                "INSERT INTO library (source_id, source_label, manga_id, title, auto_download, added_at) VALUES ('test-source', 'Test Source', 'manga-1', 'Revert Series', 1, ?)"
            )
            .run(new Date().toISOString());
        const entryId = Number(entry.lastInsertRowid);
        database.db
            .prepare(
                "INSERT INTO library_chapters (entry_id, chapter_id, title, status, prev_status, path, discovered_at, downloaded_at) VALUES (?, 'chapter-revert', 'Chapter Revert', 'queued', 'new', NULL, ?, NULL)"
            )
            .run(entryId, new Date().toISOString());
        queue.enqueue([
            {
                sourceId: 'test-source',
                mangaId: 'manga-1',
                mangaTitle: 'Revert Series',
                chapterId: 'chapter-revert',
                chapterTitle: 'Chapter Revert',
                entryId
            }
        ]);
        const job = database.db.prepare('SELECT * FROM download_jobs WHERE chapter_id = ?').get('chapter-revert') as any;
        expect(queue.cancel(job.id)).toBe(true);
        await waitForJob(job.id, ['cancelled']);
        const chapter = database.db.prepare('SELECT status, prev_status FROM library_chapters WHERE chapter_id = ?').get('chapter-revert') as any;
        expect(chapter.status).toBe('new');
        expect(chapter.prev_status).toBeNull();
        queue.resume();
    });

    it('skips chapters whose output already exists', async () => {
        // pre-create the FULL chapter directory -> job completes without downloading
        const directory = path.join(tmpDir, 'downloads', 'Test Source', 'Test Manga', 'Chapter Existing');
        fs.mkdirSync(directory, { recursive: true });
        for (const name of ['1.png', '2.png', '3.png']) {
            fs.writeFileSync(path.join(directory, name), 'pre-existing');
        }

        queue.enqueue([
            {
                sourceId: 'test-source',
                mangaId: 'manga-1',
                mangaTitle: 'Test Manga',
                chapterId: 'chapter-existing',
                chapterTitle: 'Chapter Existing'
            }
        ]);
        const rows = database.db.prepare('SELECT * FROM download_jobs WHERE chapter_id = ?').all('chapter-existing') as any[];
        await waitForJob(rows[0].id, ['completed']);
        // the shortcut must NOT have downloaded: the pre-created files stay untouched
        expect(fs.readdirSync(directory).sort()).toEqual(['1.png', '2.png', '3.png']);
        expect(fs.readFileSync(path.join(directory, '1.png'), 'utf8')).toBe('pre-existing');
    });

    it('re-downloads an interrupted img chapter instead of marking it complete', async () => {
        const directory = path.join(tmpDir, 'downloads', 'Test Source', 'Test Manga', 'Chapter Partial');
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(path.join(directory, '1.png'), 'partial');

        queue.enqueue([
            {
                sourceId: 'test-source',
                mangaId: 'manga-1',
                mangaTitle: 'Test Manga',
                chapterId: 'chapter-partial',
                chapterTitle: 'Chapter Partial'
            }
        ]);
        const rows = database.db.prepare('SELECT * FROM download_jobs WHERE chapter_id = ?').all('chapter-partial') as any[];
        await waitForJob(rows[0].id, ['completed']);
        expect(fs.readdirSync(directory).sort()).toEqual(['1.png', '2.png', '3.png']);
        expect(fs.readFileSync(path.join(directory, '1.png'), 'utf8')).not.toBe('partial');
    });

    it('prunes finished jobs older than the retention, keeps recent and active ones', () => {
        const old = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
        database.db
            .prepare(
                `INSERT INTO download_jobs
                (source_id, manga_id, chapter_id, manga_title, chapter_title, status, progress, pages_total, pages_done, created_at, updated_at)
             VALUES ('old-source', 'old-manga', 'old-chapter', 'Old', 'Old Ch', 'completed', 1, 1, 1, ?, ?)`
            )
            .run(old, old);
        const settings = queue.updateSettings({ historyRetentionDays: 30 });
        expect(settings.historyRetentionDays).toBe(30);
        const pruned = database.db.prepare('SELECT COUNT(*) AS n FROM download_jobs WHERE source_id = ?').get('old-source') as any;
        expect(pruned.n).toBe(0);
        const recent = database.db.prepare('SELECT COUNT(*) AS n FROM download_jobs WHERE source_id = ?').get('test-source') as any;
        expect(recent.n).toBeGreaterThan(0);
        queue.updateSettings({ historyRetentionDays: 0 });
    });

    it('clearHistory removes finished jobs only', async () => {
        queue.pause();
        queue.enqueue([
            {
                sourceId: 'test-source',
                mangaId: 'manga-clear',
                mangaTitle: 'Clear Manga',
                chapterId: 'chapter-queued',
                chapterTitle: 'Chapter Queued'
            }
        ]);
        const removed = queue.clearHistory();
        expect(removed).toBeGreaterThan(0);
        const finished = database.db.prepare("SELECT COUNT(*) AS n FROM download_jobs WHERE status IN ('completed', 'failed', 'cancelled')").get() as any;
        expect(finished.n).toBe(0);
        const queued = database.db.prepare('SELECT status FROM download_jobs WHERE chapter_id = ?').get('chapter-queued') as any;
        expect(queued.status).toBe('queued');
        queue.resume();
        await waitForJob((database.db.prepare('SELECT id FROM download_jobs WHERE chapter_id = ?').get('chapter-queued') as any).id, ['completed']);
    });

    it('clearHistory(status) only removes the scoped status; dismiss removes a single finished job', () => {
        const now = new Date().toISOString();
        const insert = (chapter: string, status: string) =>
            database.db
                .prepare(
                    `INSERT INTO download_jobs
                    (source_id, manga_id, chapter_id, manga_title, chapter_title, status, progress, pages_total, pages_done, created_at, updated_at)
                 VALUES ('test-source', 'manga-scope', ?, 'Scope', ?, ?, 1, 1, 1, ?, ?)`
                )
                .run(chapter, chapter, status, now, now);
        insert('scope-failed', 'failed');
        insert('scope-completed', 'completed');

        const scoped = queue.clearHistory('failed');
        expect(scoped).toBeGreaterThanOrEqual(1);
        expect((database.db.prepare('SELECT COUNT(*) AS n FROM download_jobs WHERE chapter_id = ?').get('scope-failed') as any).n).toBe(0);
        expect((database.db.prepare('SELECT COUNT(*) AS n FROM download_jobs WHERE chapter_id = ?').get('scope-completed') as any).n).toBe(1);

        const row = database.db.prepare('SELECT id FROM download_jobs WHERE chapter_id = ?').get('scope-completed') as any;
        expect(queue.dismiss(row.id)).toBe(true);
        expect(queue.dismiss(row.id)).toBe(false); // already removed
    });

    it('clearQueue removes queued jobs, flags downloading ones, keeps history', () => {
        queue.pause();
        queue.enqueue([
            { sourceId: 'test-source', mangaId: 'manga-cq', mangaTitle: 'CQ Manga', chapterId: 'chapter-cq-1', chapterTitle: 'Chapter CQ 1' },
            { sourceId: 'test-source', mangaId: 'manga-cq', mangaTitle: 'CQ Manga', chapterId: 'chapter-cq-2', chapterTitle: 'Chapter CQ 2' }
        ]);
        const now = new Date().toISOString();
        database.db
            .prepare(
                `INSERT INTO download_jobs
                (source_id, manga_id, chapter_id, manga_title, chapter_title, status, progress, pages_total, pages_done, created_at, updated_at)
             VALUES ('dl-source', 'dl-manga', 'dl-chapter', 'DL', 'DL Ch', 'downloading', 0, 3, 0, ?, ?)`
            )
            .run(now, now);

        const result = queue.clearQueue();
        expect(result.removed).toBe(2);
        expect(result.cancelled).toBe(1);

        const queued = database.db.prepare('SELECT COUNT(*) AS n FROM download_jobs WHERE chapter_id LIKE ?').get('chapter-cq-%') as any;
        expect(queued.n).toBe(0);
        const downloading = database.db.prepare("SELECT COUNT(*) AS n FROM download_jobs WHERE source_id = 'dl-source'").get() as any;
        expect(downloading.n).toBe(1);
        const history = database.db.prepare("SELECT COUNT(*) AS n FROM download_jobs WHERE status = 'completed'").get() as any;
        expect(history.n).toBeGreaterThan(0);
        queue.resume();
    });

    it('pushes queue counters and job removals over the event bus', () => {
        queue.pause();
        const spy = vi.spyOn(bus, 'publish');
        const lastStatus = () => {
            const calls = spy.mock.calls.filter(([event]) => event.type === 'queue.status');
            return calls.length > 0 ? (calls.at(-1)?.[0] as Extract<WsEvent, { type: 'queue.status' }>) : undefined;
        };

        queue.enqueue([
            { sourceId: 'test-source', mangaId: 'manga-ws', mangaTitle: 'WS Manga', chapterId: 'chapter-ws-1', chapterTitle: 'Chapter WS 1' },
            { sourceId: 'test-source', mangaId: 'manga-ws', mangaTitle: 'WS Manga', chapterId: 'chapter-ws-2', chapterTitle: 'Chapter WS 2' }
        ]);
        expect(lastStatus()?.status).toMatchObject({ paused: true, active: 0, queued: 2 });

        const result = queue.clearQueue();
        expect(result.removed).toBe(2);
        expect(spy.mock.calls.filter(([event]) => event.type === 'job.removed')).toHaveLength(2);
        expect(lastStatus()?.status).toMatchObject({ paused: true, active: 0, queued: 0 });

        spy.mockRestore();
    });
    it('runs parallelSources × concurrencyPerSource jobs spread across sources', async () => {
        queue.pause();
        queue.updateSettings({ parallelSources: 2, concurrencyPerSource: 2 });
        queue.enqueue([
            ...[1, 2, 3].map(n => ({ sourceId: 'gated-a', mangaId: 'gated', mangaTitle: 'Gated', chapterId: `ga-${n}`, chapterTitle: `GA ${n}` })),
            ...[1, 2, 3].map(n => ({ sourceId: 'gated-b', mangaId: 'gated', mangaTitle: 'Gated', chapterId: `gb-${n}`, chapterTitle: `GB ${n}` }))
        ]);
        queue.resume(); // schedules synchronously: 2 chapters per gated source start now
        await sleep(300); // let the started jobs settle inside getPages

        const downloading = (source: string) =>
            (database.db.prepare("SELECT COUNT(*) AS n FROM download_jobs WHERE source_id = ? AND status = 'downloading'").get(source) as any).n;
        expect(downloading('gated-a')).toBe(2);
        expect(downloading('gated-b')).toBe(2);
        const queued = database.db.prepare("SELECT COUNT(*) AS n FROM download_jobs WHERE chapter_id IN ('ga-3', 'gb-3') AND status = 'queued'").get() as any;
        expect(queued.n).toBe(2);

        openGate(); // releases the 4 running jobs; the 2 queued ones then start and pass through
        queue.updateSettings({ parallelSources: 1, concurrencyPerSource: 2 }); // restore the other tests' behavior
        for (const row of database.db.prepare("SELECT id FROM download_jobs WHERE chapter_id LIKE 'g%'").all() as any[]) {
            await waitForJob(row.id, ['completed']);
        }
    });

    it("a long backlog on one source never hides another source's jobs (bounded scheduling)", async () => {
        gateOpen = false; // re-close the gate released by the previous test
        queue.pause();
        queue.updateSettings({ parallelSources: 2, concurrencyPerSource: 2 });
        // 40-job wall first, then a lone job on a second source with a higher
        // id: a scheduler pass that stops early on the wall would starve it
        queue.enqueue([
            ...Array.from({ length: 40 }, (_, n) => ({
                sourceId: 'gated-a',
                mangaId: 'wall',
                mangaTitle: 'Wall',
                chapterId: `wa-${n + 1}`,
                chapterTitle: `WA ${n + 1}`
            }))
        ]);
        queue.enqueue([{ sourceId: 'gated-b', mangaId: 'wall', mangaTitle: 'Wall', chapterId: 'wb-1', chapterTitle: 'WB 1' }]);
        queue.resume();
        await sleep(300);

        const downloading = (source: string) =>
            (database.db.prepare("SELECT chapter_id FROM download_jobs WHERE source_id = ? AND status = 'downloading' ORDER BY id").all(source) as any[]).map(
                r => r.chapter_id
            );
        // caps hold: 2 of the wall + the lone job, and the wall started FIFO
        expect(downloading('gated-a')).toEqual(['wa-1', 'wa-2']);
        expect(downloading('gated-b')).toEqual(['wb-1']);
        const queued = database.db.prepare("SELECT COUNT(*) AS n FROM download_jobs WHERE manga_id = 'wall' AND status = 'queued'").get() as any;
        expect(queued.n).toBe(38);

        openGate();
        queue.updateSettings({ parallelSources: 1, concurrencyPerSource: 2 });
        for (const row of database.db.prepare("SELECT id FROM download_jobs WHERE chapter_id LIKE 'w%'").all() as any[]) {
            await waitForJob(row.id, ['completed']);
        }
    });

    it('recovers from expired signed page URLs by refreshing the page list', async () => {
        queue.enqueue([
            { sourceId: 'signed-source', mangaId: 'manga-signed', mangaTitle: 'Signed Manga', chapterId: 'chapter-signed', chapterTitle: 'Chapter Signed' }
        ]);
        const rows = database.db.prepare('SELECT * FROM download_jobs WHERE chapter_id = ?').all('chapter-signed') as any[];
        // the stale URL serves HTML: three attempts fail, then the refreshed
        // list's URL must go through (~6s of retry backoff)
        const row = await waitForJob(rows[0].id, ['completed'], 30000);
        expect(row.pages_done).toBe(1);
        expect(signedCalls).toBeGreaterThanOrEqual(2);
        const directory = path.join(tmpDir, 'downloads', 'Signed Source', 'Signed Manga', 'Chapter Signed');
        expect(fs.readdirSync(directory)).toEqual(['1.png']);
    });

    it('decodes connector:// payloads in the error message', async () => {
        queue.enqueue([
            { sourceId: 'connector-source', mangaId: 'manga-conn', mangaTitle: 'Conn Manga', chapterId: 'chapter-conn', chapterTitle: 'Chapter Conn' }
        ]);
        const rows = database.db.prepare('SELECT * FROM download_jobs WHERE chapter_id = ?').all('chapter-conn') as any[];
        const row = await waitForJob(rows[0].id, ['failed'], 30000);
        expect(row.error).toContain('https://s8.example.xyz/res/manga/solo/chapter-0/254886.webp');
        expect(row.error).not.toContain('payload');
    });

    it('retryJob requeues a failed job with its entry link', async () => {
        queue.enqueue([{ sourceId: 'unknown-retry', mangaId: 'm-r', mangaTitle: 'R Manga', chapterId: 'c-retry', chapterTitle: 'CR', entryId: 7 }]);
        database.db
            .prepare(
                "INSERT INTO library (id, source_id, source_label, manga_id, title, auto_download, added_at) VALUES (7, 'unknown-retry', 'Retry Source', 'm-r', 'R Manga', 1, ?)"
            )
            .run(new Date().toISOString());
        const rows = database.db.prepare('SELECT * FROM download_jobs WHERE chapter_id = ?').all('c-retry') as any[];
        await waitForJob(rows[0].id, ['failed']);
        const result = queue.retryJob(rows[0].id);
        expect(result.retried).toBe(1);
        expect(result.chapters).toEqual([{ entryId: 7, chapterId: 'c-retry' }]);
        await waitForJob(rows[0].id, ['failed']); // still an unknown source: fails again
        expect(queue.retryJob(999999)).toMatchObject({ retried: 0 });
    });

    it('retryFailed requeues every failed job', () => {
        const failed = database.db.prepare("SELECT COUNT(*) AS n FROM download_jobs WHERE status = 'failed'").get() as any;
        const result = queue.retryFailed();
        expect(result.retried).toBe(failed.n);
        expect(result.retried).toBeGreaterThan(0);
    });

    it('hasPendingJobs tracks an entry queued or downloading jobs', async () => {
        queue.pause();
        queue.enqueue([{ sourceId: 'test-source', mangaId: 'm-pending', mangaTitle: 'P Manga', chapterId: 'c-pending', chapterTitle: 'CP', entryId: 42 }]);
        expect(queue.hasPendingJobs(42)).toBe(true);
        expect(queue.hasPendingJobs(4242)).toBe(false);
        queue.resume();
        const rows = database.db.prepare('SELECT id FROM download_jobs WHERE chapter_id = ?').all('c-pending') as any[];
        await waitForJob(rows[0].id, ['completed']);
        expect(queue.hasPendingJobs(42)).toBe(false);
    });

    it('sweepFailedJobs requeues idle failed jobs within the retry budget', () => {
        queue.pause();
        const old = new Date(Date.now() - 60 * 60 * 1000).toISOString();
        database.db
            .prepare(
                `INSERT INTO download_jobs
                (source_id, manga_id, chapter_id, manga_title, chapter_title, status, progress, pages_total, pages_done, auto_retries, created_at, updated_at)
             VALUES ('sweep-source', 'm', 'c-old', 'Sweep', 'Old', 'failed', 100, 1, 0, 0, ?, ?)`
            )
            .run(old, old);
        const id = (database.db.prepare("SELECT id FROM download_jobs WHERE source_id = 'sweep-source'").get() as any).id;

        expect(queue.sweepFailedJobs()).toBeGreaterThanOrEqual(1);
        const requeued = database.db.prepare('SELECT status, auto_retries FROM download_jobs WHERE id = ?').get(id) as any;
        expect(requeued.status).toBe('queued');
        expect(requeued.auto_retries).toBe(1);

        // just-refreshed jobs are left alone…
        expect(queue.sweepFailedJobs()).toBe(0);
        // …and so are exhausted ones
        database.db.prepare('UPDATE download_jobs SET status = ?, auto_retries = ?, updated_at = ? WHERE id = ?').run('failed', 8, old, id);
        expect(queue.sweepFailedJobs()).toBe(0);
        queue.resume();
    });

    it('prunes a failed job whose library entry is gone, keeps one still backed by its entry', () => {
        const old = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
        const insertJob = (chapter: string, status: string, entryId: number | null) =>
            database.db
                .prepare(
                    `INSERT INTO download_jobs
                    (entry_id, source_id, manga_id, chapter_id, manga_title, chapter_title, status, progress, pages_total, pages_done, created_at, updated_at)
                 VALUES (?, 'prune-source', 'prune-manga', ?, 'Prune', ?, ?, 1, 1, 1, ?, ?)`
                )
                .run(entryId, chapter, chapter, status, old, old);
        insertJob('prune-orphan', 'failed', 9001);
        insertJob('prune-linked', 'failed', 9002);
        insertJob('prune-completed', 'completed', 9003);
        insertJob('prune-untracked', 'failed', null);
        database.db
            .prepare(
                "INSERT INTO library (id, source_id, source_label, manga_id, title, auto_download, added_at) VALUES (9002, 'prune-source', 'Prune', 'prune-manga', 'Prune', 1, ?)"
            )
            .run(old);

        queue.updateSettings({ historyRetentionDays: 30 });
        const remaining = (
            database.db.prepare('SELECT chapter_id FROM download_jobs WHERE source_id = ? ORDER BY chapter_id').all('prune-source') as any[]
        ).map(row => row.chapter_id);
        expect(remaining).toEqual(['prune-linked']);
        queue.updateSettings({ historyRetentionDays: 0 });
    });
});

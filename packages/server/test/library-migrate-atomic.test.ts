import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Database } from '../src/db.js';
import { FailoverService } from '../src/library/failover.js';
import { LibraryStore } from '../src/library/store.js';

let tmpDir: string;
let database: Database;
let store: LibraryStore;

const adapters: Record<string, { label: string; getChapters: () => Promise<Array<{ id: string; title: string; language: string }>> }> = {
    old: { label: 'Old', getChapters: async () => [{ id: 'o1', title: 'Chapter 1', language: 'en' }] },
    broken: {
        label: 'Broken',
        getChapters: async () => {
            throw new Error('source unreachable');
        }
    },
    malformed: {
        label: 'Malformed',
        getChapters: async () => [{ id: 'b1', title: undefined as unknown as string, language: 'en' }]
    }
};

beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'haku-migrate-atomic-'));
    database = new Database(tmpDir);
    store = new LibraryStore({
        db: database,
        registry: { get: async (id: string) => adapters[id], list: async () => [] } as never,
        queueSettings: {
            dataDirectory: path.join(tmpDir, 'downloads'),
            directoryLayout: 'source',
            chapterFormat: 'cbz',
            parallelSources: 1,
            concurrencyPerSource: 1,
            throttleMs: 0
        }
    });
    database.db.exec(`
        CREATE TABLE IF NOT EXISTS download_jobs (
            id            INTEGER PRIMARY KEY AUTOINCREMENT,
            entry_id      INTEGER,
            source_id     TEXT NOT NULL,
            manga_id      TEXT NOT NULL,
            chapter_id    TEXT NOT NULL,
            manga_title   TEXT NOT NULL,
            chapter_title TEXT NOT NULL,
            status        TEXT NOT NULL DEFAULT 'queued',
            progress      REAL NOT NULL DEFAULT 0,
            pages_total   INTEGER NOT NULL DEFAULT 0,
            pages_done    INTEGER NOT NULL DEFAULT 0,
            error         TEXT,
            path          TEXT,
            auto_retries  INTEGER NOT NULL DEFAULT 0,
            created_at    TEXT NOT NULL,
            updated_at    TEXT NOT NULL,
            UNIQUE(source_id, manga_id, chapter_id)
        );
    `);
});

afterAll(() => {
    database.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

function entryRow(entryId: number): { source_id: string; manga_id: string } {
    return database.db.prepare('SELECT source_id, manga_id FROM library WHERE id = ?').get(entryId) as { source_id: string; manga_id: string };
}

function chaptersOf(entryId: number): Array<{ chapter_id: string; status: string }> {
    return database.db.prepare('SELECT chapter_id, status FROM library_chapters WHERE entry_id = ? ORDER BY id').all(entryId) as Array<{
        chapter_id: string;
        status: string;
    }>;
}

function snapshotCount(entryId: number): number {
    return Number((database.db.prepare('SELECT COUNT(*) AS n FROM entry_snapshots WHERE entry_id = ?').get(entryId) as { n: number }).n);
}

describe('migrateEntry failure atomicity', () => {
    it('rejects a listing filtered down to zero chapters before taking a snapshot', async () => {
        adapters.empty = { label: 'Empty', getChapters: async () => [] };
        const { entry } = await store.addEntry({ sourceId: 'old', mangaId: 'no-chapters', title: 'No Chapters', backlog: 'ignore' });
        await expect(store.migrateEntry(entry.id, { sourceId: 'empty', sourceLabel: 'Empty', mangaId: 'zero', mangaTitle: entry.title })).rejects.toThrow(
            'Aucun chapitre'
        );
        expect(entryRow(entry.id).source_id).toBe('old');
        expect(snapshotCount(entry.id)).toBe(0);
    });

    it.each(['queued', 'downloading'])('leaves a job that became %s during the page check untouched', async status => {
        const { entry } = await store.addEntry({ sourceId: 'old', mangaId: status, title: 'Active Series', backlog: 'ignore' });
        const afterMigrate = vi.fn();
        const target = {
            label: 'Busy',
            searchMangas: async () => [{ id: 'target', title: entry.title }],
            getChapters: async () => Array.from({ length: 10 }, (_, i) => ({ id: String(i), title: `Chapter ${i + 1}` })),
            getPages: async () => {
                const now = new Date().toISOString();
                database.db
                    .prepare(`INSERT INTO download_jobs (entry_id, source_id, manga_id, chapter_id, manga_title, chapter_title, status, created_at, updated_at)
                    VALUES (?, 'old', ?, 'o1', ?, 'Chapter 1', ?, ?, ?)`)
                    .run(entry.id, status, entry.title, status, now, now);
                return ['page'];
            }
        };
        const service = new FailoverService({
            registry: { get: async () => target } as never,
            store,
            listSources: async () => [{ id: 'busy', label: 'Busy', kind: 'native', tags: [] }],
            getPreferredLanguages: () => [],
            isDetectionEnabled: () => true,
            isAutoMigrateExactEnabled: () => true,
            afterMigrate
        });
        expect(await service.suggestIfIncomplete(entry, entry.chapterCount)).toBe('miss');
        expect(database.db.prepare('SELECT status FROM download_jobs WHERE entry_id = ?').get(entry.id)).toEqual({ status });
        expect(entryRow(entry.id).source_id).toBe('old');
        expect(snapshotCount(entry.id)).toBe(0);
        expect(afterMigrate).not.toHaveBeenCalled();
    });

    it('keeps the entry and its chapters untouched when the new source fails to list', async () => {
        const { entry } = await store.addEntry({ sourceId: 'old', mangaId: 'm-broken', title: 'Broken Target', backlog: 'ignore' });
        store.markChapter(entry.id, 'o1', 'downloaded', '/biblio/Broken Target/Chapter 1.cbz', 'test');

        await expect(store.migrateEntry(entry.id, { sourceId: 'broken', sourceLabel: 'Broken', mangaId: 'm2', mangaTitle: 'Broken Target' })).rejects.toThrow(
            'source unreachable'
        );

        expect(entryRow(entry.id)).toEqual({ source_id: 'old', manga_id: 'm-broken' });
        expect(chaptersOf(entry.id)).toEqual([{ chapter_id: 'o1', status: 'downloaded' }]);
        expect(snapshotCount(entry.id)).toBe(0);
    });

    it('rolls the rebuild back when it fails after the chapter list was deleted', async () => {
        const { entry } = await store.addEntry({ sourceId: 'old', mangaId: 'm-malformed', title: 'Malformed Target', backlog: 'ignore' });
        store.markChapter(entry.id, 'o1', 'downloaded', '/biblio/Malformed Target/Chapter 1.cbz', 'test');

        await expect(
            store.migrateEntry(entry.id, { sourceId: 'malformed', sourceLabel: 'Malformed', mangaId: 'm3', mangaTitle: 'Malformed Target' })
        ).rejects.toThrow();

        expect(entryRow(entry.id)).toEqual({ source_id: 'old', manga_id: 'm-malformed' });
        expect(chaptersOf(entry.id)).toEqual([{ chapter_id: 'o1', status: 'downloaded' }]);
        expect(snapshotCount(entry.id)).toBe(0);
    });

    it('purges the old source failed jobs even when no chapter title carries a number', async () => {
        const { entry } = await store.addEntry({ sourceId: 'old', mangaId: 'm-purge', title: 'Purge Series', autoDownload: false, backlog: 'ignore' });
        const now = new Date().toISOString();
        database.db
            .prepare(
                `INSERT INTO download_jobs (entry_id, source_id, manga_id, chapter_id, manga_title, chapter_title, status, progress, pages_total, pages_done, created_at, updated_at)
                 VALUES (?, 'old', 'm-purge', 'old-bonus', 'Purge Series', 'Bonus', 'failed', 0, 0, 0, ?, ?)`
            )
            .run(entry.id, now, now);
        const queue = { cancel: vi.fn(), enqueue: vi.fn() };

        expect(store.resumeDownloadsAfterMigration(entry.id, queue as never)).toBe(0);
        expect(database.db.prepare('SELECT COUNT(*) AS n FROM download_jobs WHERE entry_id = ?').get(entry.id)).toEqual({ n: 0 });
        expect(queue.enqueue).not.toHaveBeenCalled();
    });
});

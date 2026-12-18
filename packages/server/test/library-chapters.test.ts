import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Database } from '../src/db.js';
import { LibraryStore } from '../src/library/store.js';

let tmpDir: string;
let database: Database;
let store: LibraryStore;
let listing: Array<{ id: string; title: string; language?: string }> = [];
let duringFetch: (() => void) | undefined;

beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'haku-chapters-'));
    database = new Database(tmpDir);
    store = new LibraryStore({
        db: database,
        registry: {
            get: async (id: string) => ({
                label: id,
                getChapters: async () => {
                    duringFetch?.();
                    return listing;
                }
            }),
            list: async () => []
        } as never,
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

beforeEach(() => {
    listing = [];
    duringFetch = undefined;
});

afterAll(() => {
    database.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('checkForNewChapters absorb', () => {
    it('re-ids the download job and the chapter history of the absorbed local chapter', async () => {
        const now = new Date().toISOString();
        const { entry } = await store.addEntry({ sourceId: 'src', mangaId: 'm-abs', title: 'Absorb Series', backlog: 'ignore' });
        database.db
            .prepare(
                "INSERT INTO library_chapters (entry_id, chapter_id, title, language, status, path, discovered_at, downloaded_at) VALUES (?, 'local:5', 'Chapter 5', NULL, 'downloaded', '/biblio/Absorb Series/Chapter 5.cbz', ?, ?)"
            )
            .run(entry.id, now, now);
        database.db
            .prepare(
                `INSERT INTO download_jobs (entry_id, source_id, manga_id, chapter_id, manga_title, chapter_title, status, progress, pages_total, pages_done, created_at, updated_at)
                 VALUES (?, 'src', 'm-abs', 'local:5', 'Absorb Series', 'Chapter 5', 'failed', 0, 0, 0, ?, ?)`
            )
            .run(entry.id, now, now);
        database.db
            .prepare(
                "INSERT INTO chapter_history (entry_id, chapter_id, title, event, old_status, new_status, at) VALUES (?, 'local:5', 'Chapter 5', 'download', 'new', 'downloaded', ?)"
            )
            .run(entry.id, now);

        listing = [{ id: 'c5', title: 'Chapter 5', language: 'en' }];
        const { fresh } = await store.checkForNewChapters(entry.id);

        expect(fresh).toHaveLength(0);
        expect(database.db.prepare('SELECT chapter_id, status, path FROM library_chapters WHERE entry_id = ?').get(entry.id)).toEqual({
            chapter_id: 'c5',
            status: 'downloaded',
            path: '/biblio/Absorb Series/Chapter 5.cbz'
        });
        expect(database.db.prepare('SELECT chapter_id FROM download_jobs WHERE entry_id = ?').get(entry.id)).toEqual({ chapter_id: 'c5' });
        expect(database.db.prepare('SELECT chapter_id FROM chapter_history WHERE entry_id = ?').get(entry.id)).toEqual({ chapter_id: 'c5' });
    });
});

describe('checkForNewChapters stale listing guard', () => {
    it('writes nothing when the entry was migrated to another source during the fetch', async () => {
        const { entry } = await store.addEntry({ sourceId: 'src', mangaId: 'm-moved', title: 'Moved Series', backlog: 'ignore' });
        listing = [{ id: 'c1', title: 'Chapter 1', language: 'en' }];
        duringFetch = () => {
            database.db.prepare("UPDATE library SET source_id = 'other', manga_id = 'new-id' WHERE id = ?").run(entry.id);
        };

        const result = await store.checkForNewChapters(entry.id);

        expect(result).toEqual({ fresh: [], usableSeen: 0 });
        expect(database.db.prepare('SELECT COUNT(*) AS n FROM library_chapters WHERE entry_id = ?').get(entry.id)).toEqual({ n: 0 });
    });

    it('writes nothing when the entry was removed during the fetch', async () => {
        const { entry } = await store.addEntry({ sourceId: 'src', mangaId: 'm-removed', title: 'Removed Series', backlog: 'ignore' });
        listing = [{ id: 'c1', title: 'Chapter 1', language: 'en' }];
        duringFetch = () => {
            database.db.prepare('DELETE FROM library WHERE id = ?').run(entry.id);
        };

        const result = await store.checkForNewChapters(entry.id);

        expect(result).toEqual({ fresh: [], usableSeen: 0 });
        expect(database.db.prepare('SELECT COUNT(*) AS n FROM library_chapters WHERE entry_id = ?').get(entry.id)).toEqual({ n: 0 });
    });
});

describe('markChapter', () => {
    it('keeps the recorded file path when a chapter is flagged failed', async () => {
        const now = new Date().toISOString();
        const { entry } = await store.addEntry({ sourceId: 'src', mangaId: 'm-fail', title: 'Failing Series', backlog: 'ignore' });
        database.db
            .prepare(
                "INSERT INTO library_chapters (entry_id, chapter_id, title, status, path, discovered_at, downloaded_at) VALUES (?, 'c1', 'Chapter 1', 'downloaded', '/biblio/Failing Series/Chapter 1.cbz', ?, ?)"
            )
            .run(entry.id, now, now);

        store.markChapter(entry.id, 'c1', 'failed');

        expect(database.db.prepare('SELECT status, path FROM library_chapters WHERE entry_id = ? AND chapter_id = ?').get(entry.id, 'c1')).toEqual({
            status: 'failed',
            path: '/biblio/Failing Series/Chapter 1.cbz'
        });
    });

    it('still records a new path when a chapter is marked downloaded', async () => {
        const now = new Date().toISOString();
        const { entry } = await store.addEntry({ sourceId: 'src', mangaId: 'm-dl', title: 'Downloaded Series', backlog: 'ignore' });
        database.db
            .prepare(
                "INSERT INTO library_chapters (entry_id, chapter_id, title, status, path, discovered_at) VALUES (?, 'c1', 'Chapter 1', 'new', '/old/path.cbz', ?)"
            )
            .run(entry.id, now);

        store.markChapter(entry.id, 'c1', 'downloaded', '/biblio/Downloaded Series/Chapter 1.cbz');

        expect(database.db.prepare('SELECT status, path FROM library_chapters WHERE entry_id = ? AND chapter_id = ?').get(entry.id, 'c1')).toEqual({
            status: 'downloaded',
            path: '/biblio/Downloaded Series/Chapter 1.cbz'
        });
    });
});

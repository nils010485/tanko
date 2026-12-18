import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database } from '../src/db.js';
import { migrateLibrarySchema } from '../src/library/schema.js';
import { LibraryStore } from '../src/library/store.js';

let tmpDir: string;
let database: Database;

const queueSettings = () => ({
    dataDirectory: path.join(tmpDir, 'downloads'),
    directoryLayout: 'series',
    chapterFormat: 'cbz',
    parallelSources: 1,
    concurrencyPerSource: 1,
    throttleMs: 0
});

beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'haku-schema-'));
    database = new Database(tmpDir);
    new LibraryStore({
        db: database,
        registry: { get: async () => undefined, list: async () => [] } as never,
        queueSettings: queueSettings() as never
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

describe('normalizeAsuraIds entry collisions', () => {
    it('merges two entries whose build codes normalize to the same manga id', () => {
        const now = new Date().toISOString();
        const insertEntry = database.db.prepare(
            "INSERT INTO library (source_id, source_label, manga_id, title, url, auto_download, added_at) VALUES ('asurascans', 'Asura Scans', ?, 'X', ?, 1, ?) RETURNING id"
        );
        const survivor = (insertEntry.get('/comics/x-1a2b3c', 'https://asurascans.com/comics/x-1a2b3c', now) as { id: number }).id;
        const loser = (insertEntry.get('/comics/x-4d5e6f', 'https://asurascans.com/comics/x-4d5e6f', now) as { id: number }).id;

        const addChapter = database.db.prepare(
            'INSERT INTO library_chapters (entry_id, chapter_id, title, language, status, path, discovered_at, downloaded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        );
        addChapter.run(survivor, 'https://asurascans.com/comics/x-1a2b3c/chapter/1', 'Chapter 1', 'en', 'downloaded', '/biblio/X/Chapter 1.cbz', now, now);
        addChapter.run(survivor, 'https://asurascans.com/comics/x-1a2b3c/chapter/2', 'Chapter 2', 'en', 'new', null, now, null);
        addChapter.run(loser, 'https://asurascans.com/comics/x-4d5e6f/chapter/1', 'Chapter 1', 'en', 'new', null, now, null);
        addChapter.run(loser, 'https://asurascans.com/comics/x-4d5e6f/chapter/3', 'Chapter 3', 'en', 'new', null, now, null);

        database.db
            .prepare(
                "INSERT INTO chapter_history (entry_id, chapter_id, title, event, at) VALUES (?, 'https://asurascans.com/comics/x-4d5e6f/chapter/3', 'Chapter 3', 'new', ?)"
            )
            .run(loser, now);
        database.db
            .prepare(
                "INSERT INTO library_alternatives (entry_id, source_id, source_label, manga_id, title, added_at) VALUES (?, 'other', 'Other', 'o1', 'X', ?)"
            )
            .run(loser, now);
        database.db
            .prepare(
                `INSERT INTO download_jobs (entry_id, source_id, manga_id, chapter_id, manga_title, chapter_title, status, progress, pages_total, pages_done, created_at, updated_at)
                 VALUES (?, 'asurascans', '/comics/x-4d5e6f', 'https://asurascans.com/comics/x-4d5e6f/chapter/3', 'X', 'Chapter 3', 'failed', 0, 0, 0, ?, ?)`
            )
            .run(loser, now, now);

        database.db.prepare("DELETE FROM settings WHERE key = 'schema.asuraIdsNormalized'").run();
        migrateLibrarySchema(database);

        const entries = database.db.prepare("SELECT id, manga_id, url FROM library WHERE source_id = 'asurascans'").all() as Array<{
            id: number;
            manga_id: string;
            url: string | null;
        }>;
        expect(entries).toEqual([{ id: survivor, manga_id: '/comics/x', url: 'https://asurascans.com/comics/x' }]);

        const chapters = database.db
            .prepare('SELECT chapter_id, status, path FROM library_chapters WHERE entry_id = ? ORDER BY chapter_id')
            .all(survivor) as Array<{ chapter_id: string; status: string; path: string | null }>;
        expect(chapters).toEqual([
            { chapter_id: 'https://asurascans.com/comics/x/chapter/1', status: 'downloaded', path: '/biblio/X/Chapter 1.cbz' },
            { chapter_id: 'https://asurascans.com/comics/x/chapter/2', status: 'new', path: null },
            { chapter_id: 'https://asurascans.com/comics/x/chapter/3', status: 'new', path: null }
        ]);
        expect(database.db.prepare('SELECT COUNT(*) AS n FROM library_chapters WHERE entry_id = ?').get(loser)).toEqual({ n: 0 });
        expect(database.db.prepare('SELECT entry_id FROM chapter_history').all()).toEqual([{ entry_id: survivor }]);
        expect(database.db.prepare('SELECT entry_id FROM library_alternatives').all()).toEqual([{ entry_id: survivor }]);
        expect(database.db.prepare('SELECT entry_id, chapter_id FROM download_jobs').all()).toEqual([
            { entry_id: survivor, chapter_id: 'https://asurascans.com/comics/x/chapter/3' }
        ]);
    });
});

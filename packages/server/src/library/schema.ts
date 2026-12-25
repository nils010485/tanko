/**
 * Library schema: tables, indexes and column migrations for older databases.
 * Runs on every store construction (CREATE IF NOT EXISTS + addColumn no-ops).
 */
import { normalizeAsuraPath } from '@tanko/core';
import { addColumn, type Database } from '../db.js';

/** Create the library tables and bring older databases up to date. */
export function migrateLibrarySchema(db: Database): void {
    db.db.exec(`
        CREATE TABLE IF NOT EXISTS library (
            id                  INTEGER PRIMARY KEY AUTOINCREMENT,
            source_id           TEXT NOT NULL,
            source_label        TEXT NOT NULL,
            manga_id            TEXT NOT NULL,
            title               TEXT NOT NULL,
            url                 TEXT,
            thumbnail           TEXT,
            auto_download       INTEGER NOT NULL DEFAULT 1,
            check_failures      INTEGER NOT NULL DEFAULT 0,
            migration_suggestion TEXT,
            last_checked_at     TEXT,
            added_at            TEXT NOT NULL,
            UNIQUE(source_id, manga_id)
        );
        CREATE TABLE IF NOT EXISTS library_chapters (
            id            INTEGER PRIMARY KEY AUTOINCREMENT,
            entry_id      INTEGER NOT NULL REFERENCES library(id) ON DELETE CASCADE,
            chapter_id    TEXT NOT NULL,
            title         TEXT NOT NULL,
            language      TEXT,
            status        TEXT NOT NULL DEFAULT 'new',
            path          TEXT,
            discovered_at TEXT NOT NULL,
            downloaded_at TEXT,
            UNIQUE(entry_id, chapter_id)
        );
        CREATE INDEX IF NOT EXISTS idx_library_chapters_entry ON library_chapters(entry_id, status);
        CREATE INDEX IF NOT EXISTS idx_library_chapters_discovered ON library_chapters(entry_id, discovered_at DESC, id DESC);
        CREATE TABLE IF NOT EXISTS chapter_history (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            entry_id   INTEGER NOT NULL,
            chapter_id TEXT NOT NULL,
            title      TEXT NOT NULL,
            event      TEXT NOT NULL,
            old_status TEXT,
            old_path   TEXT,
            new_status TEXT,
            new_path   TEXT,
            at         TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_chapter_history ON chapter_history(entry_id, chapter_id);
        CREATE TABLE IF NOT EXISTS entry_snapshots (
            id       INTEGER PRIMARY KEY AUTOINCREMENT,
            entry_id INTEGER NOT NULL,
            reason   TEXT NOT NULL,
            data     TEXT NOT NULL,
            at       TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_entry_snapshots_entry ON entry_snapshots(entry_id, id DESC);
        CREATE TABLE IF NOT EXISTS source_outages (
            source_id    TEXT PRIMARY KEY,
            started_at   TEXT NOT NULL,
            last_seen_at TEXT NOT NULL,
            failures     INTEGER NOT NULL DEFAULT 0,
            escalated_at TEXT,
            closed_at    TEXT
        );
        CREATE TABLE IF NOT EXISTS library_alternatives (
            id            INTEGER PRIMARY KEY AUTOINCREMENT,
            entry_id      INTEGER NOT NULL REFERENCES library(id) ON DELETE CASCADE,
            source_id     TEXT NOT NULL,
            source_label  TEXT NOT NULL,
            manga_id      TEXT NOT NULL,
            title         TEXT NOT NULL,
            url           TEXT,
            added_at      TEXT NOT NULL,
            UNIQUE(entry_id, source_id, manga_id)
        );
    `);
    // databases created before the soft-close redesign: add the closed_at stamp
    const outageColumns = db.db.prepare('PRAGMA table_info(source_outages)').all() as Array<{ name: string }>;
    addColumn(db, 'source_outages', outageColumns, 'closed_at', 'closed_at TEXT');

    // existing databases: add columns when missing
    const columns = db.db.prepare('PRAGMA table_info(library)').all() as Array<{ name: string }>;
    addColumn(db, 'library', columns, 'thumbnail', 'thumbnail TEXT');
    addColumn(db, 'library', columns, 'check_failures', 'check_failures INTEGER NOT NULL DEFAULT 0');
    addColumn(db, 'library', columns, 'migration_suggestion', 'migration_suggestion TEXT');
    addColumn(db, 'library', columns, 'migration_dismissed', 'migration_dismissed TEXT');
    addColumn(db, 'library', columns, 'hidden', 'hidden INTEGER NOT NULL DEFAULT 0');
    addColumn(db, 'library', columns, 'download_failures', 'download_failures INTEGER NOT NULL DEFAULT 0');
    addColumn(db, 'library', columns, 'last_chapter_at', 'last_chapter_at TEXT');
    addColumn(db, 'library', columns, 'staleness_misses', 'staleness_misses INTEGER NOT NULL DEFAULT 0');
    addColumn(db, 'library', columns, 'staleness_next_probe_at', 'staleness_next_probe_at TEXT');
    addColumn(db, 'library', columns, 'paused', 'paused INTEGER NOT NULL DEFAULT 0');
    addColumn(db, 'library', columns, 'aliases', 'aliases TEXT');
    // canonical series folder ('/'-separated, relative to the data directory);
    // NOT unique - legacy libraries can contain real shares, and the index
    // records reality instead of denying it (uniqueness is enforced at
    // allocation time)
    addColumn(db, 'library', columns, 'directory', 'directory TEXT');
    // created after the column exists on every database (old and new alike)
    db.db.exec('CREATE INDEX IF NOT EXISTS idx_library_directory ON library(directory)');
    // unknown last-new-chapter date (existing databases, imports, or rows
    // created between the ALTER and a crash): start from today so the
    // auto-unfollow cannot fire right on startup - runs on every boot, a
    // no-op once every row carries a date
    db.db.prepare('UPDATE library SET last_chapter_at = ? WHERE last_chapter_at IS NULL').run(new Date().toISOString());
    const chapterColumns = db.db.prepare('PRAGMA table_info(library_chapters)').all() as Array<{ name: string }>;
    addColumn(db, 'library_chapters', chapterColumns, 'prev_status', 'prev_status TEXT');

    // no FK on the journal tables: purge rows orphaned by older deletes
    db.db.exec(`
        DELETE FROM chapter_history WHERE entry_id NOT IN (SELECT id FROM library);
        DELETE FROM entry_snapshots WHERE entry_id NOT IN (SELECT id FROM library);
        DELETE FROM library_chapters WHERE entry_id NOT IN (SELECT id FROM library);
    `);
    // one-shot data migration: the Asura Scans build code embedded in every
    // series/chapter URL rotates on each site redeploy - ids are now stored
    // normalized (code stripped), rewrite existing rows once so they match
    // and drop the duplicates the rotations created
    if (!db.kvGet('schema.asuraIdsNormalized')) {
        normalizeAsuraIds(db);
        db.kvSet('schema.asuraIdsNormalized', new Date().toISOString());
    }
}

/** Rewrite stored Asura Scans ids without the volatile build code and merge
 *  the duplicate rows created by past rotations: entries whose ids collide
 *  once normalized collapse into one survivor, chapter rows merge (the kept
 *  row keeps its status and inherits the loser's file path when it has none). */
function normalizeAsuraIds(db: Database): void {
    db.transaction(() => {
        const entries = db.db
            .prepare(
                `SELECT l.id, l.manga_id, l.url,
                    (SELECT COUNT(*) FROM library_chapters lc WHERE lc.entry_id = l.id) AS chapters,
                    (SELECT COUNT(*) FROM library_chapters lc WHERE lc.entry_id = l.id AND lc.status = 'downloaded') AS downloaded
                 FROM library l WHERE l.source_id = 'asurascans'`
            )
            .all() as Array<{ id: number; manga_id: string; url: string | null; chapters: number; downloaded: number }>;
        const updateEntry = db.db.prepare('UPDATE library SET manga_id = ?, url = ? WHERE id = ?');
        const byMangaId = new Map<string, typeof entries>();
        for (const entry of entries) {
            const key = normalizeAsuraId(entry.manga_id);
            const group = byMangaId.get(key);
            if (group) {
                group.push(entry);
            } else {
                byMangaId.set(key, [entry]);
            }
        }
        for (const group of byMangaId.values()) {
            // survivor first: most downloaded chapters, then most chapters,
            // then the oldest entry
            group.sort((a, b) => b.downloaded - a.downloaded || b.chapters - a.chapters || a.id - b.id);
            const survivor = group[0];
            for (const loser of group.slice(1)) {
                mergeAsuraEntry(db, loser.id, survivor.id);
            }
            const mangaId = normalizeAsuraId(survivor.manga_id);
            const url = survivor.url ? normalizeAsuraId(survivor.url) : null;
            if (mangaId !== survivor.manga_id || url !== survivor.url) {
                updateEntry.run(mangaId, url, survivor.id);
            }
        }
        normalizeAsuraChapters(db);
    });
}

/** Fold a losing entry into its survivor: chapters, download jobs, journals
 *  and linked provenances follow, then the duplicate entry row is dropped. */
function mergeAsuraEntry(db: Database, loserId: number, survivorId: number): void {
    const chapters = db.db.prepare('SELECT id, chapter_id, status, path, downloaded_at FROM library_chapters WHERE entry_id = ?').all(loserId) as Array<{
        id: number;
        chapter_id: string;
        status: string;
        path: string | null;
        downloaded_at: string | null;
    }>;
    const findChapter = db.db.prepare('SELECT id, status, path FROM library_chapters WHERE entry_id = ? AND chapter_id = ?');
    const fillChapter = db.db.prepare(
        'UPDATE library_chapters SET status = ?, path = COALESCE(path, ?), downloaded_at = COALESCE(downloaded_at, ?) WHERE id = ?'
    );
    const moveChapter = db.db.prepare('UPDATE library_chapters SET entry_id = ? WHERE id = ?');
    const removeChapter = db.db.prepare('DELETE FROM library_chapters WHERE id = ?');
    for (const chapter of chapters) {
        const existing = findChapter.get(survivorId, chapter.chapter_id) as { id: number; status: string; path: string | null } | undefined;
        if (!existing) {
            moveChapter.run(survivorId, chapter.id);
            continue;
        }
        if (chapter.status === 'downloaded' && existing.status !== 'downloaded') {
            fillChapter.run('downloaded', chapter.path, chapter.downloaded_at, existing.id);
        } else if (chapter.path && !existing.path) {
            fillChapter.run(existing.status, chapter.path, chapter.downloaded_at, existing.id);
        }
        removeChapter.run(chapter.id);
    }
    if (downloadJobsTableExists(db)) {
        const jobs = db.db.prepare('SELECT id, chapter_id FROM download_jobs WHERE entry_id = ?').all(loserId) as Array<{ id: number; chapter_id: string }>;
        const moveJob = db.db.prepare('UPDATE download_jobs SET entry_id = ?, chapter_id = ? WHERE id = ?');
        for (const job of jobs) {
            moveJob.run(survivorId, normalizeAsuraId(job.chapter_id), job.id);
        }
    }
    db.db.prepare('UPDATE chapter_history SET entry_id = ? WHERE entry_id = ?').run(survivorId, loserId);
    db.db.prepare('UPDATE OR IGNORE library_alternatives SET entry_id = ? WHERE entry_id = ?').run(survivorId, loserId);
    db.db.prepare('DELETE FROM library_alternatives WHERE entry_id = ?').run(loserId);
    db.db.prepare('DELETE FROM entry_snapshots WHERE entry_id = ?').run(loserId);
    db.db.prepare('DELETE FROM library WHERE id = ?').run(loserId);
}

function downloadJobsTableExists(db: Database): boolean {
    return db.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'download_jobs'").get() !== undefined;
}

/** Rewrite the chapter ids of the surviving entries and merge the duplicate
 *  rows created by past rotations (the kept row keeps its status and inherits
 *  the loser's file path when it has none). */
function normalizeAsuraChapters(db: Database): void {
    const rows = db.db
        .prepare(
            `SELECT lc.id, lc.entry_id, lc.chapter_id, lc.status, lc.path, lc.downloaded_at
             FROM library_chapters lc JOIN library l ON l.id = lc.entry_id
             WHERE l.source_id = 'asurascans' AND lc.chapter_id NOT LIKE 'local:%'`
        )
        .all() as Array<{ id: number; entry_id: number; chapter_id: string; status: string; path: string | null; downloaded_at: string | null }>;
    const updateChapter = db.db.prepare(
        'UPDATE library_chapters SET chapter_id = ?, path = COALESCE(path, ?), downloaded_at = COALESCE(downloaded_at, ?) WHERE id = ?'
    );
    const remove = db.db.prepare('DELETE FROM library_chapters WHERE id = ?');
    const byKey = new Map<string, typeof rows>();
    for (const row of rows) {
        const key = `${row.entry_id}\u0000${normalizeAsuraId(row.chapter_id)}`;
        const group = byKey.get(key);
        if (group) {
            group.push(row);
        } else {
            byKey.set(key, [row]);
        }
    }
    for (const group of byKey.values()) {
        if (group.length === 1) {
            const only = group[0];
            const normalized = normalizeAsuraId(only.chapter_id);
            if (normalized !== only.chapter_id) {
                updateChapter.run(normalized, only.path, only.downloaded_at, only.id);
            }
            continue;
        }
        // survivor first: downloaded with file, then any row with a file,
        // then any downloaded row, then the newest
        const rank = (row: (typeof group)[number]) =>
            (row.status === 'downloaded' && row.path ? 0 : row.path ? 1 : row.status === 'downloaded' ? 2 : 3) * 1e9 - row.id;
        group.sort((a, b) => rank(a) - rank(b));
        const winner = group[0];
        let mergedPath: string | null = winner.path;
        let mergedDownloadedAt: string | null = winner.downloaded_at;
        for (const loser of group.slice(1)) {
            mergedPath ??= loser.path;
            mergedDownloadedAt ??= loser.downloaded_at;
            remove.run(loser.id);
        }
        updateChapter.run(normalizeAsuraId(winner.chapter_id), mergedPath, mergedDownloadedAt, winner.id);
    }
}

/** Strip the volatile build code from any stored Asura id (path or absolute URL). */
function normalizeAsuraId(id: string): string {
    if (id.startsWith('local:')) {
        return id;
    }
    if (id.startsWith('http')) {
        try {
            const url = new URL(id);
            return `${url.origin}${normalizeAsuraPath(url.pathname)}`;
        } catch {
            return normalizeAsuraPath(id);
        }
    }
    return normalizeAsuraPath(id);
}

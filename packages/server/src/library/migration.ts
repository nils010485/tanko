/**
 * Source migrations: move an entry to another source while carrying the
 * downloaded files over (matched by chapter number), keep a full snapshot
 * for the undo, resume the downloads afterwards, and store/dismiss the
 * failover's migration suggestions.
 */
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ChapterInfo } from '@tanko/core';
import { listChapterEntries } from '../downloader/paths.js';
import type { DownloadQueue } from '../downloader/queue.js';
import { parseChapterNumber } from '../import/scanner.js';
import { chapterAllowed } from '../languages.js';
import { loadSettings } from '../scheduler/settings.js';
import { withTimeout } from '../util/timeout.js';
import { enqueueNewChapters, enqueueSelected, jobsTableExists, markChaptersQueued } from './chapters.js';
import type { StoreContext } from './context.js';
import { createChapterDiskChecker, getEntryRow, seriesDirectory } from './context.js';
import type { ChapterRow, EntryRow, MigrationTarget } from './rows.js';
import { SQL_INSERT_CHAPTER_FULL } from './rows.js';

export function setMigrationSuggestion(ctx: StoreContext, entryId: number, suggestion: MigrationTarget | null): void {
    ctx.db.db.prepare('UPDATE library SET migration_suggestion = ? WHERE id = ?').run(suggestion ? JSON.stringify(suggestion) : null, entryId);
}

/** Dismiss a suggestion AND remember the refusal, so the background
 *  detection does not re-suggest the same target on the next run. */
export function dismissMigrationSuggestion(ctx: StoreContext, entryId: number, suggestion: MigrationTarget): void {
    ctx.db.db.prepare('UPDATE library SET migration_suggestion = NULL, migration_dismissed = ? WHERE id = ?').run(JSON.stringify(suggestion), entryId);
}

/**
 * Move an entry to another source: snapshot the current state, then rebuild
 * the chapter list from the new source. Downloaded chapters keep their
 * local file, matched by chapter number.
 */
export async function migrateEntry(ctx: StoreContext, entryId: number, target: MigrationTarget): Promise<{ kept: number; total: number }> {
    const row = getEntryRow(ctx, entryId);
    if (!row) {
        throw new Error(`Library entry ${entryId} not found`);
    }
    const source = await ctx.registry.get(target.sourceId);
    if (!source) {
        throw new Error(`Source "${target.sourceId}" introuvable`);
    }

    const preferred = ctx.getPreferredLanguages?.() || [];
    const chapters = await withTimeout(
        source.getChapters({ id: target.mangaId, title: target.mangaTitle }, { languages: preferred }),
        2 * 60 * 1000,
        `getChapters(${target.mangaTitle})`
    );
    if (!isDeepStrictEqual(preferred, ctx.getPreferredLanguages?.() ?? [])) {
        throw new Error('Les langues préférées ont changé pendant la migration');
    }
    const result = applyListedMigration(
        ctx,
        { id: entryId, sourceId: row.source_id, mangaId: row.manga_id, title: row.title },
        { ...target, sourceLabel: source.label },
        chapters.filter(chapter => chapterAllowed(chapter.language, preferred))
    );
    if (!result) {
        throw new Error(`Library entry ${entryId} changed or has pending downloads during migration`);
    }
    return result;
}

export function applyListedMigration(
    ctx: StoreContext,
    entry: { id: number; sourceId: string; mangaId: string; title: string },
    target: MigrationTarget,
    chapters: ChapterInfo[]
): { kept: number; total: number } | null {
    if (!chapters.length) {
        throw new Error('Aucun chapitre disponible dans les langues préférées');
    }
    const entryId = entry.id;
    const current = getEntryRow(ctx, entryId);
    if (!current) {
        return null;
    }
    const disk = diskByNumber(seriesDirectory(ctx, entryId, current));
    const isOnDisk = createChapterDiskChecker(ctx, target.sourceLabel, target.mangaTitle, {
        id: entryId,
        directory: current.directory
    });

    const now = new Date().toISOString();
    return ctx.db.transaction(() => {
        const latest = getEntryRow(ctx, entryId);
        if (!latest || latest.source_id !== entry.sourceId || latest.manga_id !== entry.mangaId || latest.title !== entry.title) {
            return null;
        }
        if (
            jobsTableExists(ctx) &&
            ctx.db.prepare("SELECT 1 FROM download_jobs WHERE entry_id = ? AND status IN ('queued', 'downloading') LIMIT 1").get(entryId)
        ) {
            return null;
        }
        snapshotEntry(ctx, entryId, 'failover');
        const downloaded = downloadedByNumber(ctx, entryId);

        ctx.db.prepare('DELETE FROM library_chapters WHERE entry_id = ?').run(entryId);
        ctx.db
            .prepare(
                `UPDATE library SET source_id = ?, source_label = ?, manga_id = ?, title = ?, url = ?,
                    migration_suggestion = NULL, migration_dismissed = NULL, check_failures = 0, last_checked_at = ?,
                    staleness_misses = 0, staleness_next_probe_at = NULL WHERE id = ?`
            )
            .run(target.sourceId, target.sourceLabel, target.mangaId, target.mangaTitle, target.url || null, now, entryId);

        const insert = ctx.db.prepare(SQL_INSERT_CHAPTER_FULL);
        let kept = 0;
        const listedNumbers = new Set<number>();
        for (const chapter of chapters) {
            const number = parseChapterNumber(chapter.title);
            if (number !== null) {
                listedNumbers.add(number);
            }
            const fromDb = number !== null ? downloaded.get(number) : undefined;
            const fromDisk = number !== null ? disk.get(number) : undefined;
            if (fromDb) {
                insert.run(entryId, chapter.id, chapter.title, chapter.language || null, 'downloaded', fromDb.path, now, fromDb.downloaded_at);
                kept++;
            } else if (fromDisk) {
                insert.run(entryId, chapter.id, chapter.title, chapter.language || null, 'downloaded', fromDisk, now, now);
                kept++;
            } else {
                const status = isOnDisk(chapter.title) ? 'downloaded' : 'new';
                insert.run(entryId, chapter.id, chapter.title, chapter.language || null, status, null, now, null);
            }
        }
        for (const [number, localPath] of disk) {
            if (!listedNumbers.has(number)) {
                insert.run(entryId, `local:${number}`, path.basename(localPath).replace(/\.cbz$/i, ''), null, 'downloaded', localPath, now, now);
                kept++;
            }
        }
        ctx.db.prepare('DELETE FROM library_alternatives WHERE entry_id = ? AND source_id = ? AND manga_id = ?').run(entryId, target.sourceId, target.mangaId);
        return { kept, total: chapters.length };
    });
}

/** After a migration rebuilt the chapter list on a new source, resume the
 *  downloads: re-queue the chapters whose download failed on the old one
 *  (matched by chapter number, like the file carry-over) so the interrupted
 *  download resumes by itself, then grab the chapters the new source lists -
 *  when both the entry's autoDownload and the scheduler's autoDownload
 *  setting are on. */
export function resumeDownloadsAfterMigration(ctx: StoreContext, entryId: number, queue: DownloadQueue): number {
    const titles = (
        ctx.db.prepare("SELECT chapter_title FROM download_jobs WHERE entry_id = ? AND status = 'failed'").all(entryId) as unknown as Array<{
            chapter_title: string;
        }>
    ).map(row => row.chapter_title);
    const entry = getEntryRow(ctx, entryId);
    if (!entry) {
        return 0;
    }
    const numbers = new Set(
        titles.flatMap(title => {
            const number = parseChapterNumber(title);
            return number === null ? [] : [number];
        })
    );
    let queued = 0;
    if (typeof queue.removeFailedForEntry === 'function') {
        queue.removeFailedForEntry(entryId);
    } else {
        ctx.db.prepare("DELETE FROM download_jobs WHERE entry_id = ? AND status = 'failed'").run(entryId);
    }
    if (numbers.size > 0) {
        const failed = ctx.q.all<ChapterRow>('SELECT * FROM library_chapters WHERE entry_id = ?', entryId).filter(chapter => {
            const number = parseChapterNumber(chapter.title);
            return chapter.status !== 'downloaded' && number !== null && numbers.has(number);
        });
        queued += enqueueSelected(entry, failed, queue, queuedIds => markChaptersQueued(ctx, entryId, queuedIds));
    }
    // the rebuild leaves every chapter the new source lists as 'new': without
    // this grab they would wait for a manual "download new". 'missing' (the
    // pre-follow backlog) stays out - migration rows are 'new'
    if (entry.auto_download === 1 && loadSettings(ctx.db).autoDownload) {
        queued += enqueueNewChapters(ctx, entryId, queue);
    }
    return queued;
}

/** Downloaded chapters of an entry keyed by chapter number (first occurrence wins). */
function downloadedByNumber(ctx: StoreContext, entryId: number): Map<number, ChapterRow> {
    const oldChapters = ctx.q.all<ChapterRow>('SELECT * FROM library_chapters WHERE entry_id = ?', entryId);
    const byNumber = new Map<number, ChapterRow>();
    for (const chapter of oldChapters) {
        if (chapter.status !== 'downloaded' || !chapter.path) {
            continue;
        }
        const number = parseChapterNumber(chapter.title);
        if (number !== null && !byNumber.has(number)) {
            byNumber.set(number, chapter);
        }
    }
    return byNumber;
}

/** Local chapter files of an entry's series folder, keyed by parsed
 *  chapter number (first occurrence wins). Empty when the folder is
 *  missing or holds nothing usable. */
export function diskByNumber(directory: string | null): Map<number, string> {
    const byNumber = new Map<number, string>();
    if (!directory) {
        return byNumber;
    }
    for (const file of listChapterEntries(directory)) {
        const number = parseChapterNumber(file.replace(/\.cbz$/i, ''));
        if (number !== null && !byNumber.has(number)) {
            byNumber.set(number, path.join(directory, file));
        }
    }
    return byNumber;
}

export function rollbackMigration(ctx: StoreContext, entryId: number): boolean {
    const snapshot = ctx.q.get<{ id: number; data: string }>('SELECT * FROM entry_snapshots WHERE entry_id = ? ORDER BY id DESC LIMIT 1', entryId);
    if (!snapshot) {
        return false;
    }
    // a corrupted snapshot (interrupted write) must not 500 the route - and
    // must not stay in place blocking every later rollback either
    let data: { entry: EntryRow; chapters: ChapterRow[] };
    try {
        data = JSON.parse(snapshot.data) as { entry: EntryRow; chapters: ChapterRow[] };
    } catch {
        ctx.db.prepare('DELETE FROM entry_snapshots WHERE id = ?').run(snapshot.id);
        throw new Error('Snapshot de migration corrompu - il a été supprimé, réessayez');
    }
    ctx.db.transaction(() => {
        ctx.db
            .prepare(
                `UPDATE library SET source_id = ?, source_label = ?, manga_id = ?, title = ?, url = ?,
                    migration_suggestion = NULL, migration_dismissed = NULL, check_failures = 0 WHERE id = ?`
            )
            .run(data.entry.source_id, data.entry.source_label, data.entry.manga_id, data.entry.title, data.entry.url, entryId);
        ctx.db.prepare('DELETE FROM library_chapters WHERE entry_id = ?').run(entryId);
        const insert = ctx.db.prepare(SQL_INSERT_CHAPTER_FULL);
        for (const chapter of data.chapters) {
            insert.run(
                entryId,
                chapter.chapter_id,
                chapter.title,
                chapter.language,
                chapter.status,
                chapter.path,
                chapter.discovered_at,
                chapter.downloaded_at
            );
        }
        ctx.db.prepare('DELETE FROM entry_snapshots WHERE id = ?').run(snapshot.id);
    });
    return true;
}

const MAX_SNAPSHOTS_PER_ENTRY = 3;

function snapshotEntry(ctx: StoreContext, entryId: number, reason: string): number | undefined {
    const entry = getEntryRow(ctx, entryId);
    if (!entry) {
        return undefined;
    }
    const chapters = ctx.q.all<ChapterRow>('SELECT * FROM library_chapters WHERE entry_id = ?', entryId);
    const result = ctx.db
        .prepare('INSERT INTO entry_snapshots (entry_id, reason, data, at) VALUES (?, ?, ?, ?)')
        .run(entryId, reason, JSON.stringify({ entry, chapters }), new Date().toISOString());
    ctx.db
        .prepare('DELETE FROM entry_snapshots WHERE entry_id = ? AND id NOT IN (SELECT id FROM entry_snapshots WHERE entry_id = ? ORDER BY id DESC LIMIT ?)')
        .run(entryId, entryId, MAX_SNAPSHOTS_PER_ENTRY);
    return Number(result.lastInsertRowid);
}

/**
 * Persistent download queue:
 *  - jobs stored in SQLite (survive restarts, resume after crash)
 *  - per-source worker concurrency (parallel sources × parallel chapters), per-domain rate limiting
 *  - page-level retries with backoff
 *  - output: folder of images or CBZ (Hakuneko-compatible layout)
 *  - progress published on the WebSocket event bus
 */
import fs from 'node:fs';
import path from 'node:path';
import type { SourceAdapter, SourceRegistry } from '@tanko/core';
import type { DownloadJobDto, DownloadStatus, QueueSettingsDto, QueueStatusDto } from '@tanko/shared';
import { addColumn, type Database } from '../db.js';
import { makeQueries, ownershipGuard } from '../library/context.js';
import { jobChapterNotLostSql, jobEntryActiveSql } from '../library/rows.js';
import type { EventBus } from '../ws.js';
import { StreamingCbzWriter } from './archive.js';
import { downloadChapterPages } from './chapter-download.js';
import { getPageListWithRetries } from './pages.js';
import type { ChapterPaths } from './paths.js';
import { chapterPaths, type DirectoryLayout, outputExists } from './paths.js';
import { DomainGate } from './rate-limiter.js';

/** Map a job row back to enqueue() input (retry paths). */
function toChapterInput(row: JobRow) {
    return {
        sourceId: row.source_id,
        mangaId: row.manga_id,
        mangaTitle: row.manga_title,
        chapterId: row.chapter_id,
        chapterTitle: row.chapter_title,
        entryId: row.entry_id ?? undefined
    };
}

/** Server-side queue settings: the shared DTO shape, with the paths.ts layout
 *  alias and a retention that stays optional until defaults are applied. */
export type QueueSettings = Omit<QueueSettingsDto, 'directoryLayout' | 'historyRetentionDays'> & {
    directoryLayout: DirectoryLayout;
    historyRetentionDays?: number;
};

/** SQL filter matching finished jobs (history pruning / manual clearing). */
const FINISHED_JOBS = "status IN ('completed', 'failed', 'cancelled')";

/** Default retention when the setting is absent (older installs, tests). */
const DEFAULT_HISTORY_RETENTION_DAYS = 30;

/** Re-run the automatic pruning once a day. */
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Auto-retry of failed jobs: after its n-th failure a job waits
 *  min(AUTO_RETRY_BASE_MS × 2^n, AUTO_RETRY_CAP_MS) before the sweep requeues
 *  it - a dead source is re-probed for ~31 h (30 min, 1 h, 2 h then 4-hourly)
 *  with fewer and fewer requests instead of the old fixed 30 min × 8 (~4 h).
 *  A manual retry resets the ladder; so does resetRetryLadder() when the
 *  source outage closes. */
const AUTO_RETRY_BASE_MS = 30 * 60 * 1000;
const AUTO_RETRY_CAP_MS = 4 * 60 * 60 * 1000;
export const AUTO_RETRY_MAX = 10;
const AUTO_RETRY_SWEEP_MS = 5 * 60 * 1000;
/** Failed jobs whose fast ladder is exhausted (auto_retries >=
 *  AUTO_RETRY_MAX) are NOT abandoned: the sweep revalidates them with one
 *  attempt per cooldown, the cooldown doubling per failed revalidation
 *  (24 h → 7-day cap). A chapter repaired server-side days later self-heals;
 *  a chapter gone for good costs at most ~1 request/week. A manual retry, a
 *  "download all" or an outage closure (resetRetryLadder) still resets the
 *  whole ladder to the fast tier. */
const REVALIDATE_BASE_MS = 24 * 60 * 60 * 1000;
const REVALIDATE_CAP_MS = 7 * 24 * 60 * 60 * 1000;
/** Statuses that make an existing job ineligible for requeue. */
const ACTIVE_STATUSES = new Set<DownloadStatus>(['completed', 'queued', 'downloading']);

export interface JobRow {
    id: number;
    entry_id: number | null;
    source_id: string;
    manga_id: string;
    chapter_id: string;
    manga_title: string;
    chapter_title: string;
    status: DownloadStatus;
    progress: number;
    pages_total: number;
    pages_done: number;
    error: string | null;
    path: string | null;
    created_at: string;
    updated_at: string;
    auto_retries: number;
}

export class DownloadQueue {
    private readonly gate: DomainGate;
    private readonly cancelFlags = new Map<number, boolean>();
    private readonly jobAborts = new Map<number, AbortController>();
    private paused = false;
    /** Whether the library table exists in this database - downloads can run
     *  standalone (no library ever initialised), in which case the
     *  migration-orphan filter of retryFailed/retryJob is disabled. */
    private libraryPresent = false;
    /** Running downloads per source id; keys = busy sources (values are always > 0). */
    private readonly activePerSource = new Map<string, number>();
    private timer: ReturnType<typeof setInterval> | undefined;
    private pruneTimer: ReturnType<typeof setInterval> | undefined;
    private retryTimer: ReturnType<typeof setInterval> | undefined;

    constructor(
        private readonly opts: {
            db: Database;
            registry: SourceRegistry;
            events: EventBus;
            settings: QueueSettings;
            /** Invoked when a job reaches a terminal state (completed/failed/cancelled). */
            onJobFinished?: (job: DownloadJobDto) => void;
            /** Invoked with the (entry, chapter) pairs of queued jobs removed by
             *  clearQueue(), so the library can restore their chapter status. */
            onJobsCleared?: (pairs: Array<{ entryId: number; chapterId: string }>) => void;
        }
    ) {
        this.gate = new DomainGate(opts.settings.throttleMs);
        this._migrate();
        this._recover();
        this._pruneHistory();
        this.pruneTimer = setInterval(() => this._pruneHistory(), PRUNE_INTERVAL_MS);
        this.timer = setInterval(() => this._schedule(), 1000);
        this.retryTimer = setInterval(() => this.sweepFailedJobs(), AUTO_RETRY_SWEEP_MS);
    }

    enqueue(
        chapters: Array<{
            sourceId: string;
            mangaId: string;
            mangaTitle: string;
            chapterId: string;
            chapterTitle: string;
            entryId?: number;
        }>
    ): { added: number; skipped: number; retried: number; queuedIds: string[] } {
        let added = 0;
        let skipped = 0;
        let retried = 0;
        const queuedIds: string[] = [];
        if (chapters.length === 0) {
            return { added, skipped, retried, queuedIds };
        }
        const now = new Date().toISOString();
        this.opts.db.transaction(() => {
            const selectExisting = this.opts.db.prepare(
                'SELECT id, status, entry_id FROM download_jobs WHERE source_id = ? AND manga_id = ? AND chapter_id = ?'
            );
            const backfillEntry = this.opts.db.prepare('UPDATE download_jobs SET entry_id = ? WHERE id = ?');
            const requeueExisting = this.opts.db.prepare(
                'UPDATE download_jobs SET status = ?, error = NULL, progress = 0, pages_done = 0, auto_retries = 0, entry_id = COALESCE(?, entry_id), updated_at = ? WHERE id = ?'
            );
            const insertJob = this.opts.db.prepare(
                `INSERT INTO download_jobs
                    (entry_id, source_id, manga_id, chapter_id, manga_title, chapter_title, status, progress, pages_total, pages_done, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, 'queued', 0, 0, 0, ?, ?)`
            );
            for (const chapter of chapters) {
                const existing = selectExisting.get(chapter.sourceId, chapter.mangaId, chapter.chapterId) as
                    | { id: number; status: DownloadStatus; entry_id: number | null }
                    | undefined;

                if (existing && ACTIVE_STATUSES.has(existing.status)) {
                    if (existing.entry_id === null && chapter.entryId != null) {
                        backfillEntry.run(chapter.entryId, existing.id);
                    }
                    if (existing.status === 'queued' || existing.status === 'downloading') {
                        queuedIds.push(chapter.chapterId);
                    }
                    skipped++;
                    continue;
                }
                if (existing) {
                    requeueExisting.run('queued', chapter.entryId ?? null, now, existing.id);
                    queuedIds.push(chapter.chapterId);
                    retried++;
                    continue;
                }
                insertJob.run(
                    chapter.entryId ?? null,
                    chapter.sourceId,
                    chapter.mangaId,
                    chapter.chapterId,
                    chapter.mangaTitle,
                    chapter.chapterTitle,
                    now,
                    now
                );
                queuedIds.push(chapter.chapterId);
                added++;
            }
        });
        this._schedule();
        this._publishStatus();
        return { added, skipped, retried, queuedIds };
    }

    /** One page of jobs (active first) + total matching rows + per-status counts. */
    list(options: { limit?: number; offset?: number; status?: string; query?: string } = {}): {
        jobs: DownloadJobDto[];
        total: number;
        counts: Record<string, number>;
    } {
        const limit = Math.min(Math.max(options.limit ?? 200, 1), 500);
        const offset = Math.max(options.offset ?? 0, 0);
        const where: string[] = [];
        const params: Array<string | number> = [];
        if (options.status) {
            where.push('status = ?');
            params.push(options.status);
        }
        if (options.query) {
            where.push('(manga_title LIKE ? OR chapter_title LIKE ?)');
            const like = `%${options.query}%`;
            params.push(like, like);
        }
        const clause = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '';
        const counts: Record<string, number> = {};
        for (const row of this.opts.db.db.prepare('SELECT status, COUNT(*) AS n FROM download_jobs GROUP BY status').all() as Array<{
            status: string;
            n: number;
        }>) {
            counts[row.status] = row.n;
        }
        const total = Number((this.opts.db.db.prepare(`SELECT COUNT(*) AS n FROM download_jobs${clause}`).get(...params) as { n: number }).n);
        const rows = this.opts.db.db
            .prepare(
                `SELECT * FROM download_jobs${clause} ORDER BY CASE status WHEN 'downloading' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END, CASE WHEN status = 'downloading' THEN -id ELSE updated_at END DESC, id DESC LIMIT ? OFFSET ?`
            )
            .all(...params, limit, offset) as unknown as JobRow[];
        return { jobs: rows.map(row => this._toDto(row)), total, counts };
    }

    cancel(jobId: number): boolean {
        const row = this.opts.db.db.prepare('SELECT id, status FROM download_jobs WHERE id = ?').get(jobId) as
            | { id: number; status: DownloadStatus }
            | undefined;
        if (!row) {
            return false;
        }
        if (row.status === 'queued') {
            this._update(jobId, { status: 'cancelled' });
            // A queued job never enters _runJob, so its finally-block
            // notification must fire here or the library chapter stays 'queued' forever.
            this._notifyFinished(jobId);
            return true;
        }
        if (row.status === 'downloading') {
            this.cancelFlags.set(jobId, true);
            this.jobAborts.get(jobId)?.abort(new Error('cancelled'));
            return true;
        }
        return false;
    }

    removeFailedForEntry(entryId: number): number {
        return this._deleteFinished("entry_id = ? AND status = 'failed'", [entryId]);
    }

    /** Requeue every failed job whose entry (when tracked) still downloads
     *  from the job's source - jobs left behind by a source migration point
     *  at a dead source and must not be resurrected. Returns the requeued
     *  (entryId, chapterId) pairs so the caller can sync the library chapter
     *  statuses back to 'queued'. */
    retryFailed(): { retried: number; chapters: Array<{ entryId: number; chapterId: string }> } {
        const orphanFilter = this.libraryPresent
            ? ` AND (entry_id IS NULL OR EXISTS(SELECT 1 FROM library WHERE library.id = download_jobs.entry_id AND library.source_id = download_jobs.source_id))`
            : '';
        const rows = this.opts.db.db.prepare(`SELECT * FROM download_jobs WHERE status = 'failed'${orphanFilter}`).all() as unknown as JobRow[];
        if (rows.length === 0) {
            return { retried: 0, chapters: [] };
        }
        const { retried } = this.enqueue(rows.map(row => toChapterInput(row)));
        return {
            retried,
            chapters: rows.flatMap(row => (row.entry_id != null ? [{ entryId: row.entry_id, chapterId: row.chapter_id }] : []))
        };
    }

    /** Requeue a single finished job (failed or cancelled). */
    retryJob(jobId: number): { retried: number; chapters: Array<{ entryId: number; chapterId: string }> } {
        const row = this.opts.db.db.prepare('SELECT * FROM download_jobs WHERE id = ?').get(jobId) as unknown as JobRow | undefined;
        if (!row || (row.status !== 'failed' && row.status !== 'cancelled')) {
            return { retried: 0, chapters: [] };
        }
        if (row.entry_id != null && !this._entryTracksSource(row.entry_id, row.source_id)) {
            return { retried: 0, chapters: [] }; // orphaned by a source migration
        }
        this.enqueue([toChapterInput(row)]);
        return {
            retried: 1,
            chapters: row.entry_id != null ? [{ entryId: row.entry_id, chapterId: row.chapter_id }] : []
        };
    }

    /** Requeue failed jobs that have waited out their backoff slot (bounded
     *  by AUTO_RETRY_MAX for the fast tier, then handed to the slow
     *  revalidation tier - see _sweepRevalidations): temporary source outages
     *  and late timeouts self-heal without a click, and a permanent outage
     *  stays covered until the failover escalates. */
    sweepFailedJobs(): number {
        // Migration-orphaned jobs point at a source the entry no longer
        // tracks: never resurrect them (previously only retryFailed/
        // retryJob filtered, and an unbounded revalidation tier would probe
        // a dead source forever). Both tiers also skip 'lost' chapters: the
        // source delisted them, the download can never succeed - retrying
        // would only flap the chapter status back and forth.
        const skipFilter = this.libraryPresent
            ? ` AND (entry_id IS NULL OR EXISTS(SELECT 1 FROM library WHERE library.id = download_jobs.entry_id AND library.source_id = download_jobs.source_id))
                 AND NOT EXISTS(SELECT 1 FROM library_chapters lc WHERE lc.entry_id = download_jobs.entry_id AND lc.chapter_id = download_jobs.chapter_id AND lc.status = 'lost')`
            : '';
        const fast = this.opts.db.db
            .prepare(`SELECT id, auto_retries FROM download_jobs WHERE status = 'failed' AND auto_retries < ?${skipFilter}`)
            .all(AUTO_RETRY_MAX) as Array<{ id: number; auto_retries: number }>;
        let changed = 0;
        for (const row of fast) {
            changed += this._requeueIfDue(row, Math.min(AUTO_RETRY_BASE_MS * 2 ** row.auto_retries, AUTO_RETRY_CAP_MS));
        }
        changed += this._sweepRevalidations();
        if (changed > 0) {
            this._schedule();
            this._publishStatus();
        }
        return changed;
    }

    /** Requeue a failed job once its backoff slot has elapsed. The status and
     *  updated_at guards in the WHERE clause make it idempotent: overlapping
     *  sweeps or a status change mid-loop cannot double-requeue a row. */
    private _requeueIfDue(row: { id: number }, delay: number): number {
        const changes = Number(
            this.opts.db
                .prepare(
                    "UPDATE download_jobs SET status = 'queued', error = NULL, progress = 0, pages_done = 0, auto_retries = auto_retries + 1, updated_at = ? WHERE id = ? AND status = 'failed' AND updated_at < ?"
                )
                .run(new Date().toISOString(), row.id, new Date(Date.now() - delay).toISOString()).changes
        );
        if (changes > 0) {
            const updated = this.opts.db.prepare('SELECT * FROM download_jobs WHERE id = ?').get(row.id) as unknown as JobRow | undefined;
            if (updated) {
                this.opts.events.publish({ type: 'job.updated', job: this._toDto(updated) });
            }
        }
        return changes;
    }

    /** Exhausted-ladder jobs (auto_retries >= AUTO_RETRY_MAX): one attempt
     *  per cooldown, the cooldown doubling from REVALIDATE_BASE_MS to
     *  REVALIDATE_CAP_MS. Skipped: ad-hoc jobs with no library entry (no UX
     *  state to serve - the user asked once), migration orphans (dead
     *  source), 'lost' chapters (removed from the source listing - the
     *  download can never succeed), and jobs of hidden/paused entries
     *  (monitoring suspended by the user or the auto-unfollow). The attempt
     *  itself is the probe: getPages is the ground truth, no extra listing
     *  request is needed. */
    private _sweepRevalidations(): number {
        if (!this.libraryPresent) {
            return 0; // standalone downloader: no library to give the job meaning
        }
        const rows = this.opts.db.db
            .prepare(
                `SELECT id, auto_retries FROM download_jobs WHERE status = 'failed' AND auto_retries >= ?
                 AND entry_id IS NOT NULL
                 AND ${jobEntryActiveSql()}
                 AND ${jobChapterNotLostSql()}`
            )
            .all(AUTO_RETRY_MAX) as Array<{ id: number; auto_retries: number }>;
        let changed = 0;
        for (const row of rows) {
            changed += this._requeueIfDue(row, Math.min(REVALIDATE_BASE_MS * 2 ** (row.auto_retries - AUTO_RETRY_MAX), REVALIDATE_CAP_MS));
        }
        return changed;
    }

    /** Whether the source still has queued/downloading jobs or failed jobs
     *  the ladder can still requeue. A source in this state must not have its
     *  outage closed by silence: the jobs may simply sit in a deep backoff
     *  slot (up to AUTO_RETRY_CAP_MS without a failure event). */
    hasActiveJobs(sourceId: string): boolean {
        const row = this.opts.db.db
            .prepare(
                "SELECT COUNT(*) AS n FROM download_jobs WHERE source_id = ? AND (status IN ('queued', 'downloading') OR (status = 'failed' AND auto_retries < ?))"
            )
            .get(sourceId, AUTO_RETRY_MAX) as { n: number };
        return row.n > 0;
    }

    /** A source outage just closed (source healed): restart the retry ladder
     *  of its failed jobs and backdate their updated_at to the base delay so
     *  the next sweep (≤ AUTO_RETRY_SWEEP_MS) picks them up immediately
     *  instead of leaving them in a deep backoff slot earned while sick. */
    resetRetryLadder(sourceId: string): number {
        const cutoff = new Date(Date.now() - AUTO_RETRY_BASE_MS).toISOString();
        return Number(
            this.opts.db.db
                .prepare("UPDATE download_jobs SET auto_retries = 0, updated_at = MIN(updated_at, ?) WHERE source_id = ? AND status = 'failed'")
                .run(cutoff, sourceId).changes
        );
    }

    hasPendingJobs(entryId: number): boolean {
        const row = this.opts.db.db
            .prepare("SELECT COUNT(*) AS n FROM download_jobs WHERE entry_id = ? AND status IN ('queued', 'downloading')")
            .get(entryId) as { n: number };
        return row.n > 0;
    }

    /** Stored canonical folder of a job's library entry, when it has one: the
     *  download keeps completing the entry's directory even after a source
     *  migration rewrote its title, or the layout setting changed. */
    private _entrySeriesDir(entryId: number): string | undefined {
        if (!this.libraryPresent) {
            return undefined;
        }
        const entry = this.opts.db.db.prepare('SELECT directory FROM library WHERE id = ?').get(entryId) as { directory: string | null } | undefined;
        return entry?.directory ? path.join(this.opts.settings.dataDirectory, ...entry.directory.split('/')) : undefined;
    }

    /** Whether the library entry (when tracked) still downloads from this
     *  source - jobs orphaned by a source migration must not be retried. */
    private _entryTracksSource(entryId: number, sourceId: string): boolean {
        if (!this.libraryPresent) {
            return true;
        }
        const row = this.opts.db.db.prepare('SELECT 1 AS ok FROM library WHERE id = ? AND source_id = ?').get(entryId, sourceId);
        return row !== undefined;
    }
    pause(): void {
        this.paused = true;
        this._publishStatus();
    }

    resume(): void {
        this.paused = false;
        this._schedule();
        this._publishStatus();
    }

    /** Empty the pending queue: queued jobs are deleted, running ones get the
     *  cancel flag (consumed at the worker's next checkpoint, so they finish
     *  as 'cancelled'). History is left untouched. Chapter statuses of the
     *  removed jobs are restored through onJobsCleared so they do not stay
     *  stuck at 'queued' with no job behind them. */
    clearQueue(): { cancelled: number; removed: number } {
        const active = this.opts.db.db.prepare("SELECT id FROM download_jobs WHERE status = 'downloading'").all() as unknown as Array<{ id: number }>;
        for (const job of active) {
            this.cancelFlags.set(job.id, true);
        }
        const queued = this.opts.db.db.prepare("SELECT id FROM download_jobs WHERE status = 'queued'").all() as unknown as Array<{ id: number }>;
        const pairs = this.opts.db.db
            .prepare("SELECT entry_id AS entryId, chapter_id AS chapterId FROM download_jobs WHERE status = 'queued' AND entry_id IS NOT NULL")
            .all() as unknown as Array<{ entryId: number; chapterId: string }>;
        const removed = Number(this.opts.db.db.prepare("DELETE FROM download_jobs WHERE status = 'queued'").run().changes);
        // tell the dashboard the queued rows are gone (no job.updated will ever fire for them)
        for (const row of queued) {
            this.opts.events.publish({ type: 'job.removed', jobId: row.id });
        }
        if (pairs.length > 0) {
            this.opts.onJobsCleared?.(pairs);
        }
        this._publishStatus();
        return { cancelled: active.length, removed };
    }

    status(): QueueStatusDto {
        const row = this.opts.db.db.prepare("SELECT COUNT(*) AS n FROM download_jobs WHERE status = 'queued'").get() as { n: number };
        const active = [...this.activePerSource.values()].reduce((total, count) => total + count, 0);
        return { paused: this.paused, active, queued: row.n };
    }

    getSettings(): QueueSettings {
        return { ...this.opts.settings, historyRetentionDays: this._retentionDays() };
    }

    updateSettings(patch: Partial<QueueSettings>): QueueSettings {
        // NB: fields are mutated IN PLACE on purpose. opts.settings is shared
        // by reference with LibraryStore / CoverService / failover, which read
        // it at call time (disk paths, chapter format) - replacing the object
        // would freeze them on stale values. Single-threaded + this comment is
        // the contract.
        const settings = this.opts.settings;
        if (patch.chapterFormat === 'img' || patch.chapterFormat === 'cbz') {
            settings.chapterFormat = patch.chapterFormat;
        }
        // both concurrency knobs share the same validation; _schedule() is idempotent
        for (const key of ['parallelSources', 'concurrencyPerSource'] as const) {
            const value = patch[key];
            if (typeof value === 'number' && value >= 1) {
                settings[key] = Math.floor(value);
                this._schedule();
            }
        }
        if (typeof patch.throttleMs === 'number' && patch.throttleMs >= 0) {
            settings.throttleMs = patch.throttleMs;
            this.gate.setMinInterval(patch.throttleMs);
        }
        if (patch.directoryLayout === 'source' || patch.directoryLayout === 'series') {
            settings.directoryLayout = patch.directoryLayout;
        }
        if (typeof patch.dataDirectory === 'string' && patch.dataDirectory.trim()) {
            const directory = patch.dataDirectory.trim();
            const resolved = path.resolve(directory);
            fs.mkdirSync(resolved, { recursive: true });
            settings.dataDirectory = resolved;
        }
        if (typeof patch.historyRetentionDays === 'number' && patch.historyRetentionDays >= 0) {
            settings.historyRetentionDays = Math.floor(patch.historyRetentionDays);
            this._pruneHistory(); // apply the new limit right away
        }
        return this.getSettings();
    }

    /** Delete finished jobs (completed/failed/cancelled), optionally scoped to
     *  one finished status; returns the number removed. */
    clearHistory(status?: DownloadStatus): number {
        if (status === undefined) {
            return this._deleteFinished('1 = 1');
        }
        return this._deleteFinished('status = ?', [status]);
    }

    /** Remove a single finished job from the history (per-row dismiss). */
    dismiss(jobId: number): boolean {
        return this._deleteFinished('id = ?', [jobId]) > 0;
    }

    stop(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = undefined;
        }
        if (this.pruneTimer) {
            clearInterval(this.pruneTimer);
            this.pruneTimer = undefined;
        }
        for (const [id, controller] of this.jobAborts) {
            this.cancelFlags.set(id, true);
            controller.abort(new Error('cancelled'));
        }
        if (this.retryTimer) {
            clearInterval(this.retryTimer);
            this.retryTimer = undefined;
        }
    }

    private _migrate(): void {
        this.libraryPresent = this.opts.db.db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'library'").get() !== undefined;
        this.opts.db.db.exec(`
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
            CREATE INDEX IF NOT EXISTS idx_download_jobs_status_source ON download_jobs(status, source_id);
            CREATE INDEX IF NOT EXISTS idx_download_jobs_entry_chapter ON download_jobs(entry_id, chapter_id, status);
            CREATE INDEX IF NOT EXISTS idx_download_jobs_entry_status ON download_jobs(entry_id, status);
            DROP INDEX IF EXISTS idx_download_jobs_status; -- old installs: covered by the composite
        `);
        // older installs: add the auto-retry counter
        const columns = this.opts.db.db.prepare('PRAGMA table_info(download_jobs)').all() as Array<{ name: string }>;
        addColumn(this.opts.db, 'download_jobs', columns, 'auto_retries', 'auto_retries INTEGER NOT NULL DEFAULT 0');
    }

    /** After a crash/restart, jobs stuck in queued/downloading go back to queued. */
    private _recover(): void {
        this.opts.db.db
            .prepare("UPDATE download_jobs SET status = ?, updated_at = ? WHERE status IN ('queued', 'downloading')")
            .run('queued', new Date().toISOString());
    }

    /** Effective retention in days (setting absent → default). */
    private _retentionDays(): number {
        return this.opts.settings.historyRetentionDays ?? DEFAULT_HISTORY_RETENTION_DAYS;
    }

    /** Drop finished jobs older than the configured retention; 0 keeps
     *  everything. Failed jobs still backed by a library entry are exempt:
     *  they carry the slow revalidation promise (a paused entry freezes them
     *  mid-ladder, a 'lost' chapter freezes its job) - pruning them would
     *  strand the chapter with no job behind it. A failed job whose entry is
     *  gone has nothing left to revalidate and is pruned like the rest. */
    private _pruneHistory(): void {
        const days = this._retentionDays();
        if (days <= 0) {
            return;
        }
        // updated_at is ISO-8601, so a lexicographic cutoff works
        const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
        const entryExempt = this.libraryPresent ? " AND NOT (status = 'failed' AND EXISTS(SELECT 1 FROM library l WHERE l.id = download_jobs.entry_id))" : '';
        this._deleteFinished(`updated_at < ?${entryExempt}`, [cutoff]);
    }

    private _schedule(): void {
        if (this.paused) {
            return;
        }
        // bounded pass: never materialize the whole queue (a large "download
        // missing" backlog would be re-read on every tick) - list the sources
        // having queued jobs (oldest job first), then fetch per source only
        // the jobs it can start under the caps
        const db = this.opts.db.db;
        const sources = db
            .prepare("SELECT source_id, MIN(id) AS head FROM download_jobs WHERE status = 'queued' GROUP BY source_id ORDER BY head ASC")
            .all() as Array<{ source_id: string }>;
        for (const { source_id: sourceId } of sources) {
            const running = this.activePerSource.get(sourceId) ?? 0;
            // skip while the source already downloads its full share of chapters…
            if (running >= this.opts.settings.concurrencyPerSource) {
                continue;
            }
            // …or while starting it would need a source slot and none is left
            if (running === 0 && this.activePerSource.size >= this.opts.settings.parallelSources) {
                continue;
            }
            const rows = db
                .prepare("SELECT * FROM download_jobs WHERE status = 'queued' AND source_id = ? ORDER BY id ASC LIMIT ?")
                .all(sourceId, this.opts.settings.concurrencyPerSource - running) as unknown as JobRow[];
            this.activePerSource.set(sourceId, running + rows.length);
            for (const row of rows) {
                this._startJob(row);
            }
        }
    }

    private _startJob(row: JobRow): void {
        this._update(row.id, { status: 'downloading' });
        this._runJob(row)
            .finally(() => {
                const remaining = (this.activePerSource.get(row.source_id) ?? 1) - 1;
                if (remaining > 0) {
                    this.activePerSource.set(row.source_id, remaining);
                } else {
                    this.activePerSource.delete(row.source_id);
                }
                this._schedule();
            })
            .catch(error => {
                // _runJob handles download errors internally - a rejection
                // here comes from the cleanup path (SQLite write, finish
                // hooks). Swallow it into the log: an unhandled rejection
                // would take the whole server down.
                this.opts.events.publishLog({
                    level: 'error',
                    category: 'system',
                    code: 'downloads.internalError',
                    params: { jobId: row.id, error: String((error as Error)?.message ?? error) },
                    message: `Erreur interne après le job #${row.id} : ${String((error as Error)?.message ?? error)}`
                });
            });
    }

    private async _runJob(row: JobRow): Promise<void> {
        const abortController = new AbortController();
        this.jobAborts.set(row.id, abortController);
        let writer: StreamingCbzWriter | undefined;
        try {
            const source = await this.opts.registry.get(row.source_id);
            if (!source) {
                throw new Error(`Source "${row.source_id}" not found`);
            }

            const pages = await getPageListWithRetries(source, row, () => this._checkCancel(row.id));
            const seriesDir = row.entry_id != null ? this._entrySeriesDir(row.entry_id) : undefined;
            const owned = ownershipGuard(makeQueries(this.opts.db), this.opts.settings.dataDirectory, row.entry_id ?? undefined);
            const paths = chapterPaths(
                this.opts.settings.dataDirectory,
                source.label,
                row.manga_title,
                row.chapter_title,
                this.opts.settings.directoryLayout,
                seriesDir,
                owned
            );
            const isCbz = this.opts.settings.chapterFormat === 'cbz';
            const output = isCbz ? paths.cbzFile : paths.directory;

            // already downloaded -> mark completed without re-downloading
            if (outputExists(paths, isCbz ? 'cbz' : 'img', pages.length)) {
                this._update(row.id, {
                    status: 'completed',
                    progress: 100,
                    pages_total: pages.length,
                    pages_done: pages.length,
                    path: paths.existing ?? output
                });
                return;
            }

            this._update(row.id, { pages_total: pages.length });
            writer = isCbz ? new StreamingCbzWriter(paths) : undefined;
            if (!isCbz) {
                // an interrupted img chapter resumes in its existing directory
                // (alternate name included) instead of forking a second folder
                if (paths.existing) {
                    paths.directory = paths.existing;
                }
                await fs.promises.mkdir(paths.directory, { recursive: true });
            }
            const { mode, pageCount } = await this._downloadPages(row, pages, source, paths, writer, abortController.signal);
            if (mode === 'cbz' && writer) {
                await writer.finalize(row.manga_title, row.chapter_title, pageCount);
                if (paths.existing && paths.existing !== paths.cbzFile && !/\.cbz$/i.test(paths.existing)) {
                    await fs.promises.rm(paths.existing, { recursive: true, force: true }).catch(() => undefined);
                }
            }

            this._update(row.id, { status: 'completed', progress: 100, path: mode === 'cbz' ? paths.cbzFile : paths.directory });
        } catch (error: unknown) {
            await writer?.abort();
            // _checkCancel() aborts a job by throwing Error('cancelled');
            // matching by message (not instanceof) is the tested contract.
            const message = (error as { message?: unknown })?.message;
            const cancelled = message === 'cancelled' || abortController.signal.aborted;
            this._update(row.id, {
                status: cancelled ? 'cancelled' : 'failed',
                error: cancelled ? undefined : String(message || error)
            });
        } finally {
            // a cancel flag set just before an unrelated failure would
            // otherwise linger in the Map forever
            this.cancelFlags.delete(row.id);
            this.jobAborts.delete(row.id);
            this._notifyFinished(row.id);
        }
    }

    private _downloadPages(
        row: JobRow,
        pages: string[],
        source: SourceAdapter,
        paths: ChapterPaths,
        zip: StreamingCbzWriter | undefined,
        signal: AbortSignal
    ): Promise<{ mode: 'cbz' | 'img'; pageCount: number }> {
        return downloadChapterPages(row, pages, source, paths, zip, {
            events: this.opts.events,
            gate: this.gate,
            checkCancel: jobId => this._checkCancel(jobId),
            signal,
            waitWhilePaused: jobId => this._waitWhilePaused(jobId),
            update: (jobId, patch) => this._update(jobId, patch)
        });
    }

    private _notifyFinished(jobId: number): void {
        if (!this.opts.onJobFinished) {
            return;
        }
        const row = this.opts.db.db.prepare('SELECT * FROM download_jobs WHERE id = ?').get(jobId) as unknown as JobRow;
        if (row.status === 'completed' || row.status === 'failed' || row.status === 'cancelled') {
            this.opts.onJobFinished(this._toDto(row));
        }
    }

    private _checkCancel(jobId: number): void {
        if (this.cancelFlags.get(jobId)) {
            this.cancelFlags.delete(jobId);
            throw new Error('cancelled');
        }
    }

    private async _waitWhilePaused(jobId: number): Promise<void> {
        while (this.paused) {
            // a cancel during a pause must free the per-source slot now,
            // not when the queue happens to resume
            this._checkCancel(jobId);
            await new Promise(resolve => setTimeout(resolve, 1000));
        }
    }

    private _update(jobId: number, patch: Partial<Pick<JobRow, 'status' | 'progress' | 'pages_total' | 'pages_done' | 'error' | 'path'>>): void {
        const fields: string[] = [];
        const values: (string | number | null)[] = [];
        for (const [key, value] of Object.entries(patch)) {
            if (value !== undefined) {
                fields.push(`${key} = ?`);
                values.push(value);
            }
        }
        fields.push('updated_at = ?');
        values.push(new Date().toISOString(), jobId);
        this.opts.db.db.prepare(`UPDATE download_jobs SET ${fields.join(', ')} WHERE id = ?`).run(...values);
        const row = this.opts.db.db.prepare('SELECT * FROM download_jobs WHERE id = ?').get(jobId) as unknown as JobRow;
        this.opts.events.publish({ type: 'job.updated', job: this._toDto(row) });
        // status transitions change the queue counters - push them with the job
        if (patch.status !== undefined) {
            this._publishStatus();
        }
    }

    /** Shared delete for finished jobs (history clear + retention prune):
     *  drops the rows and notifies WS clients via job.removed. */
    private _deleteFinished(where: string, params: (string | number)[] = []): number {
        const ids = (
            this.opts.db.db.prepare(`SELECT id FROM download_jobs WHERE ${FINISHED_JOBS} AND ${where}`).all(...params) as unknown as Array<{ id: number }>
        ).map(row => row.id);
        if (ids.length === 0) {
            return 0;
        }
        const removed = Number(this.opts.db.db.prepare(`DELETE FROM download_jobs WHERE ${FINISHED_JOBS} AND ${where}`).run(...params).changes);
        for (const id of ids) {
            this.opts.events.publish({ type: 'job.removed', jobId: id });
        }
        return removed;
    }

    /** Push the authoritative queue counters (paused/active/queued) to WS clients. */
    private _publishStatus(): void {
        this.opts.events.publish({ type: 'queue.status', status: this.status() });
    }

    private _toDto(row: JobRow): DownloadJobDto {
        return {
            id: row.id,
            entryId: row.entry_id,
            sourceId: row.source_id,
            mangaId: row.manga_id,
            chapterId: row.chapter_id,
            mangaTitle: row.manga_title,
            chapterTitle: row.chapter_title,
            status: row.status,
            progress: Math.round(row.progress),
            pagesTotal: row.pages_total,
            pagesDone: row.pages_done,
            error: row.error || undefined,
            path: row.path || undefined,
            autoRetries: row.auto_retries,
            revalidating: row.status === 'failed' && row.auto_retries >= AUTO_RETRY_MAX ? this._isRevalidating(row) || undefined : undefined,
            createdAt: row.created_at,
            updatedAt: row.updated_at
        };
    }

    /** Whether this exhausted failed job sits in the slow revalidation tier
     *  (mirrors _sweepRevalidations' predicates): the dashboard must not
     *  promise slow retries for jobs that will never run again - ad-hoc
     *  downloads, migration orphans, 'lost' chapters, paused/hidden entries. */
    private _isRevalidating(row: JobRow): boolean {
        if (!this.libraryPresent || row.entry_id == null) {
            return false;
        }
        return (
            this.opts.db.db
                .prepare(`SELECT 1 AS ok FROM download_jobs j WHERE j.id = ? AND ${jobEntryActiveSql('j')} AND ${jobChapterNotLostSql('j')}`)
                .get(row.id) !== undefined
        );
    }
}

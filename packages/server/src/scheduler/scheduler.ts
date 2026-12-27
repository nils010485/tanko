/**
 * Scheduler: periodically checks every library entry for new chapters.
 * New chapters are flagged in the library and (optionally) auto-enqueued
 * into the download queue. Status is published on the WebSocket bus.
 *
 * The scheduler is a facade over focused modules: settings.ts (settings +
 * last-run persistence) and notify.ts (webhook notifications).
 */

import type { LibraryEntryDto, ScheduleStatusDto } from '@tanko/shared';
import { Cron } from 'croner';
import type { Database } from '../db.js';
import type { DownloadQueue } from '../downloader/queue.js';
import {
    type DetectionOutcome,
    DOWNLOAD_FAILOVER_FAILURES,
    INCOMPLETE_SOURCE_CHAPTERS,
    OUTAGE_SILENCE_MS,
    SOURCE_OUTAGE_ENTRIES
} from '../library/failover.js';
import { mergeNotificationSettings, type NotificationEvent, type NotificationSettings, notificationEnabled, sendNotification } from '../library/notify.js';
import type { ChapterRow, LibraryStore } from '../library/store.js';
import type { EventBus } from '../ws.js';
import { failoverMessage, notifyNewChapters } from './notify.js';
import { type LastRunSummary, loadLastRun, loadSettings, type ScheduleSettings, saveLastRun, saveSettings } from './settings.js';

/** Delay before re-checking the entries that failed a run (transient errors
 *  self-heal within minutes; real outages arm the failover in ~30min instead
 *  of ~18h at cron 6h × 3 failures). */
const RETRY_DELAY_MS = 12 * 60 * 1000;
/** Max suggestion probes per scheduler run, shared by the starved and the
 *  stalled passes (see _detectIncompleteSources). */
const DETECTION_PROBES = 10;
/** Retry rounds after a run: t0 + 12min + 24min reaches the 3-failure threshold. */
const MAX_RETRY_ROUNDS = 2;
/** Raised when the source still answers but lists zero chapters in the
 *  preferred languages (license takedown typically) - a per-series CONTENT
 *  signal: it must keep migrating at its own pace, never open an outage. */
const NO_USABLE_CHAPTERS = 'la source ne référence plus aucun chapitre dans les langues préférées';
/** A series with no new chapter for this long gets its monitoring paused
 *  (autoUnfollow setting). 120 days: monthly series publish every ~30 days,
 *  quarterly ones every ~92. */
const UNFOLLOW_STALE_DAYS = 120;
/** Distinct sources checked concurrently during a run (entries of the same
 *  source stay sequential so no site is hit in parallel). */
const SOURCE_CHECK_CONCURRENCY = 6;

/** Parse a strict boolean from an HTTP patch; undefined keeps the current value. */
function strictBoolean(name: string, value: unknown, fallback: boolean): boolean {
    if (value === undefined) {
        return fallback;
    }
    if (typeof value === 'boolean') {
        return value;
    }
    if (value === 'true') {
        return true;
    }
    if (value === 'false') {
        return false;
    }
    throw new Error(`${name} doit être un booléen`);
}

/** Reject a cron expression croner cannot schedule. */
function assertValidCron(expression: unknown): asserts expression is string {
    if (typeof expression !== 'string' || !expression.trim()) {
        throw new Error('cron doit être une expression cron non vide');
    }
    try {
        new Cron(expression).stop();
    } catch (error) {
        throw new Error(`Expression cron invalide : ${(error as Error).message}`);
    }
}

export type { ScheduleSettings } from './settings.js';

export class Scheduler {
    private job: Cron | undefined;
    private retryTimer: ReturnType<typeof setTimeout> | undefined;
    /** stop() is final until the next _startJob(): an in-flight run must not re-arm timers after it. */
    private stopped = false;
    private settings: ScheduleSettings;
    private running = false;
    private lastRun: LastRunSummary = { seriesChecked: 0, newChaptersFound: 0 };
    /** A suggestion-detection pass is in flight (prevents overlapping passes). */
    private detectPassRunning = false;

    constructor(
        private readonly opts: {
            db: Database;
            store: LibraryStore;
            queue: DownloadQueue;
            events: EventBus;
            /** Optional source failover: invoked after repeated check failures. */
            failover?: {
                maybeMigrate(entry: { id: number; sourceId: string; title: string }, auto?: boolean): Promise<'migrated' | 'suggested' | 'none'>;
                /** Shared probe guard: false when a probe already crawls for the entry. */
                tryBeginProbe(entryId: number): boolean;
                endProbe(entryId: number): void;
                /** Starved-source detection: opt-in via the Settings toggle,
                 *  manual bulk runs pass their own threshold. */
                suggestIfIncomplete?(
                    entry: { id: number; sourceId: string; title: string },
                    chapterCount: number,
                    opts?: { manual?: boolean; maxChapters?: number }
                ): Promise<DetectionOutcome>;
                /** Stalled-source detection: opt-in via the Settings toggle;
                 *  candidates and back-off state live in the store. */
                suggestIfStalled?(entry: { id: number; sourceId: string; title: string }, chapterCount: number): Promise<DetectionOutcome>;
            };
        }
    ) {
        this.settings = loadSettings(this.opts.db);
        this.lastRun = loadLastRun(this.opts.db);
        this._startJob();
    }

    getSettings(): ScheduleSettings {
        return { ...this.settings, notifications: { ...this.settings.notifications, events: { ...this.settings.notifications.events } } };
    }

    /** Fire-and-forget webhook for `event` when its toggle is on. */
    notify(event: NotificationEvent, title: string, body: string): void {
        if (notificationEnabled(this.settings.notifications, event)) {
            void sendNotification(this.settings.notifications, title, body);
        }
    }

    updateSettings(patch: Partial<Omit<ScheduleSettings, 'notifications'>> & { notifications?: Partial<NotificationSettings> }): ScheduleSettings {
        const enabled = strictBoolean('enabled', patch.enabled, typeof this.settings.enabled === 'boolean' ? this.settings.enabled : true);
        const autoDownload = strictBoolean(
            'autoDownload',
            patch.autoDownload,
            typeof this.settings.autoDownload === 'boolean' ? this.settings.autoDownload : true
        );
        const autoUnfollow = strictBoolean(
            'autoUnfollow',
            patch.autoUnfollow,
            typeof this.settings.autoUnfollow === 'boolean' ? this.settings.autoUnfollow : false
        );
        if (patch.cron !== undefined) {
            assertValidCron(patch.cron);
        }
        this.settings = {
            enabled,
            cron: patch.cron ?? this.settings.cron,
            autoDownload,
            autoUnfollow,
            notifications: mergeNotificationSettings(this.settings.notifications, patch.notifications)
        };
        saveSettings(this.opts.db, this.settings);
        this._startJob();
        this._publishStatus();
        return this.getSettings();
    }

    async runNow(): Promise<{ checked: number; newChapters: number; alreadyRunning?: boolean }> {
        if (this.running) {
            // distinguishable from a real empty run (API clients, logs)
            return { checked: 0, newChapters: 0, alreadyRunning: true };
        }
        this.running = true;
        const startedAt = Date.now();
        let checked = 0;
        let totalNew = 0;
        const newBySeries: Array<{ title: string; chapters: string[] }> = [];
        // entries already failover-probed in this run (the check-failure and
        // download-failure loops can both target the same entry - probing it
        // once is enough and halves the catalog crawls)
        const failoverProbed = new Set<number>();
        const failedIds = new Set<number>();
        try {
            const entries = await this.opts.store.listFollowedEntries();
            const summary = await this._checkEntriesBySource(entries, failoverProbed, failedIds);
            checked = summary.checked;
            totalNew = summary.totalNew;
            newBySeries.push(...summary.newBySeries);
            // outage maintenance, before the backstop: close outages whose
            // last observed failure is stale (the source quietly recovered -
            // restart the failed jobs' retry ladder) and arm the escalation
            // of outages whose jobs stopped retrying before OUTAGE_ESCALATION_MS
            for (const outage of this.opts.store.listSourceOutages()) {
                if (Date.parse(outage.lastSeenAt) + OUTAGE_SILENCE_MS < Date.now()) {
                    // deep backoff slots (up to 4 h) produce no failure events:
                    // only close by silence once the source has nothing left to retry
                    if (this.opts.queue.hasActiveJobs(outage.sourceId)) {
                        continue;
                    }
                    this.opts.store.closeSourceOutage(outage.sourceId);
                    this.opts.queue.resetRetryLadder(outage.sourceId);
                    const recovered = `La source ${outage.sourceId} n'échoue plus - clôture de la panne, reprise des téléchargements en échec`;
                    this.opts.events.publishLog({
                        level: 'info',
                        category: 'source',
                        code: 'outage.closed',
                        params: { source: outage.sourceId },
                        sourceId: outage.sourceId,
                        message: recovered
                    });
                    this.notify('outages', 'Source rétablie', recovered);
                    continue;
                }
                const escalated = this.opts.store.armOutageEscalation(outage.sourceId);
                if (escalated?.escalatedAt && !outage.escalatedAt) {
                    const escalation = `Panne de la source ${outage.sourceId} persistante - migration de source réautorisée`;
                    this.opts.events.publishLog({
                        level: 'warn',
                        category: 'source',
                        code: 'outage.escalated',
                        params: { source: outage.sourceId },
                        sourceId: outage.sourceId,
                        message: escalation
                    });
                    this.notify('outages', 'Panne de source persistante', escalation);
                }
            }
            // backstop for download failures that did not trip the immediate
            // probe (index.ts): same threshold, on the scheduler cadence
            if (this.opts.failover) {
                for (const entry of this.opts.store.listDownloadFailing(DOWNLOAD_FAILOVER_FAILURES)) {
                    if (failoverProbed.has(entry.id) || this.opts.queue.hasPendingJobs(entry.id)) {
                        continue; // already probed in this run, or the immediate probe owns it once the running jobs settle
                    }
                    // source-wide outage: migration stays suspended until it is
                    // escalated (persistent) - otherwise the queue's auto-retry
                    // heals the failed jobs when the source comes back
                    const outage = this.opts.store.getSourceOutage(entry.sourceId);
                    if (outage && !outage.escalatedAt) {
                        continue;
                    }
                    failoverProbed.add(entry.id);
                    if (!this.opts.failover.tryBeginProbe(entry.id)) {
                        continue; // an immediate probe is already crawling for this entry
                    }
                    try {
                        const outcome = await this.opts.failover.maybeMigrate({ id: entry.id, sourceId: entry.sourceId, title: entry.title });
                        if (outcome !== 'none') {
                            this._publishEntryUpdated(entry.id);
                        }
                        this.opts.events.publishLog({
                            level: outcome === 'migrated' ? 'info' : 'warn',
                            category: 'failover',
                            code: `failover.downloadFailures.${outcome}`,
                            params: { title: entry.title, failures: entry.downloadFailures },
                            entryId: entry.id,
                            sourceId: entry.sourceId,
                            message: `${failoverMessage(entry.title, outcome)} (${entry.downloadFailures} téléchargements en échec)`
                        });
                    } catch (error) {
                        console.warn(`[failover] "${entry.title}":`, (error as Error).message);
                    } finally {
                        // implicit backoff: the probe only re-arms after as
                        // many fresh download failures (DOWNLOAD_FAILOVER_FAILURES)
                        this.opts.store.resetDownloadFailures(entry.id);
                        this.opts.failover.endProbe(entry.id);
                    }
                }
            }

            const pausedStale = this._pauseStaleEntries();
            this.lastRun.lastRunResult = `checked ${checked} series, ${totalNew} new chapter(s)${pausedStale > 0 ? `, ${pausedStale} stale series paused` : ''} in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`;
            this._detectIncompleteSources(); // background, opt-in
            if (totalNew > 0) {
                await notifyNewChapters(this.settings.notifications, newBySeries);
            }
        } catch (error) {
            this.lastRun.lastRunResult = `failed: ${(error as Error).message}`;
        } finally {
            this.running = false;
            this.lastRun = {
                lastRunAt: new Date().toISOString(),
                lastRunResult: this.lastRun.lastRunResult,
                seriesChecked: checked,
                newChaptersFound: totalNew
            };
            saveLastRun(this.opts.db, this.lastRun);
            this._publishStatus();
            this._scheduleRetry(failedIds, 0);
        }
        return { checked, newChapters: totalNew };
    }

    /** Opt-in pass run after each check run: series whose last new chapter is
     *  older than UNFOLLOW_STALE_DAYS get their monitoring paused - they stay
     *  visible in the library (badge + filter) and can be resumed at any
     *  time; files and history are kept. Entries with pending check failures
     *  are skipped by the store - an unreachable source is not an abandoned
     *  series. */
    private _pauseStaleEntries(): number {
        if (!this.settings.autoUnfollow) {
            return 0;
        }
        let paused = 0;
        for (const stale of this.opts.store.listStaleEntries(UNFOLLOW_STALE_DAYS)) {
            this.opts.store.setPaused(stale.id, true);
            paused++;
            this.opts.events.publishLog({
                level: 'info',
                category: 'system',
                code: 'system.autoPause',
                params: { title: stale.title, days: UNFOLLOW_STALE_DAYS },
                entryId: stale.id,
                message: `Suivi de "${stale.title}" mis en pause automatiquement (aucun nouveau chapitre depuis plus de ${UNFOLLOW_STALE_DAYS} jours)`
            });
            const updated = this.opts.store.getEntry(stale.id);
            if (updated) {
                this.opts.events.publish({ type: 'library.updated', entry: updated });
            }
        }
        return paused;
    }

    /** Background pass after each run (opt-in): starved sources - entries
     *  with very few chapters - and stalled sources - entries with no new
     *  chapter for abnormally long given their own release rhythm - get
     *  searched on the other sources; a much richer alternative is surfaced
     *  as a migration suggestion. Bounded to DETECTION_PROBES entries per
     *  run (shared budget) to keep the source load sane. */
    private _detectIncompleteSources(): void {
        const failover = this.opts.failover;
        if (!failover || (!failover.suggestIfIncomplete && !failover.suggestIfStalled) || this.detectPassRunning) {
            return;
        }
        this.detectPassRunning = true;
        void (async () => {
            let probes = 0;
            try {
                const followed = await this.opts.store.listFollowedEntries();
                // bound on purpose: the probes rely on `this`
                probes = await this._runProbePass(
                    followed.filter(entry => !entry.migrationSuggestion && !(entry.chapterCount > INCOMPLETE_SOURCE_CHAPTERS)),
                    failover.suggestIfIncomplete?.bind(failover),
                    probes
                );
                // stalled regime: candidates and back-off state live in the
                // store. A miss (probable hiatus) spaces the next probe out
                // exponentially, so the same entries don't crawl every run;
                // 'skipped' (detection disabled, probe already running…)
                // moves nothing and consumes no budget.
                await this._runProbePass(this.opts.store.listStalledCandidates(), failover.suggestIfStalled?.bind(failover), probes, (entry, suggested) =>
                    this.opts.store.recordStalenessProbe(entry.id, suggested)
                );
            } catch {
                /* the pass is best-effort background work */
            } finally {
                this.detectPassRunning = false;
            }
        })();
    }

    private async _runProbePass(
        entries: { id: number; sourceId: string; title: string; chapterCount: number }[],
        probe: ((entry: { id: number; sourceId: string; title: string }, chapterCount: number) => Promise<DetectionOutcome>) | undefined,
        probes: number,
        onOutcome?: (entry: { id: number }, suggested: boolean) => void
    ): Promise<number> {
        for (const entry of entries) {
            if (probes >= DETECTION_PROBES) {
                break;
            }
            let outcome: DetectionOutcome | undefined;
            try {
                outcome = await probe?.({ id: entry.id, sourceId: entry.sourceId, title: entry.title }, entry.chapterCount);
            } catch {
                // an errored probe cannot distinguish hiatus from a broken
                // crawl: back off (bounded) rather than re-crawl on the next
                // run - and the crawl ran before throwing: it still cost a probe
                onOutcome?.(entry, false);
                probes++;
                continue;
            }
            if (outcome === undefined) {
                break; // probe not wired for this regime
            }
            if (outcome === 'skipped') {
                continue; // nothing crawled: the budget stays untouched
            }
            probes++;
            // hit or miss, the outcome drives the back-off
            const hit = outcome === 'suggested' || outcome === 'migrated';
            onOutcome?.(entry, hit);
            if (hit) {
                this._publishEntryUpdated(entry.id);
            }
            await new Promise(resolve => setTimeout(resolve, 250));
        }
        return probes;
    }

    status(): ScheduleStatusDto {
        const next = this.job?.nextRun();
        return {
            enabled: this.settings.enabled,
            cron: this.settings.cron,
            nextRunAt: next ? next.toISOString() : undefined,
            lastRunAt: this.lastRun.lastRunAt,
            lastRunResult: this.lastRun.lastRunResult,
            seriesChecked: this.lastRun.seriesChecked,
            newChaptersFound: this.lastRun.newChaptersFound
        };
    }

    stop(): void {
        this.stopped = true;
        this.job?.stop();
        this.job = undefined;
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = undefined;
        }
    }

    /** Check one entry for new chapters; logs, auto-enqueues and returns the fresh chapters. */
    private async _checkEntry(entry: LibraryEntryDto, failoverProbed: Set<number>, failedIds?: Set<number>): Promise<ChapterRow[]> {
        if (this.stopped) {
            return [];
        }
        const { fresh, usableSeen } = await this.opts.store.checkForNewChapters(entry.id);
        const latest = this.opts.store.getEntry(entry.id);
        if (!latest || latest.sourceId !== entry.sourceId || latest.mangaId !== entry.mangaId) {
            return [];
        }
        if (usableSeen === 0 && (entry.downloadedCount > 0 || entry.autoDownload)) {
            // La source ne référence plus aucun chapitre dans les langues préférées
            // (retrait pour licence typiquement) alors que la série est suivie -
            // déjà téléchargée ou en attente de nouveautés : compter comme un échec
            // pour armer le failover au lieu de rester silencieusement à « 0 nouveau ».
            await this._handleCheckFailure(entry, new Error(NO_USABLE_CHAPTERS), failoverProbed, failedIds);
            return [];
        }
        this.opts.store.resetCheckFailures(entry.id);
        if (fresh.length > 0) {
            this.opts.events.publishLog({
                level: 'info',
                category: 'check',
                code: 'check.newChapters',
                params: { title: entry.title, count: fresh.length, source: entry.sourceLabel },
                entryId: entry.id,
                sourceId: entry.sourceId,
                message: `${entry.title}: ${fresh.length} new chapter(s) on ${entry.sourceLabel}`
            });
            if (this.settings.autoDownload && entry.autoDownload) {
                this.opts.store.enqueueChapters(
                    entry.id,
                    fresh.map(chapter => chapter.chapter_id),
                    this.opts.queue
                );
            }
        }
        this._publishEntryUpdated(entry.id);
        return fresh;
    }

    /** Check followed entries concurrently across distinct sources while keeping
     *  entries of the same source sequential (politeness + coherent outage accounting). */
    private async _checkEntriesBySource(
        entries: LibraryEntryDto[],
        failoverProbed: Set<number>,
        failedIds: Set<number>
    ): Promise<{ checked: number; totalNew: number; newBySeries: Array<{ title: string; chapters: string[] }> }> {
        const bySource = new Map<string, LibraryEntryDto[]>();
        for (const entry of entries) {
            const bucket = bySource.get(entry.sourceId);
            if (bucket) {
                bucket.push(entry);
            } else {
                bySource.set(entry.sourceId, [entry]);
            }
        }
        const queues = [...bySource.values()];
        let cursor = 0;
        let checked = 0;
        let totalNew = 0;
        const newBySeries: Array<{ title: string; chapters: string[] }> = [];
        const worker = async (): Promise<void> => {
            while (cursor < queues.length) {
                const sourceEntries = queues[cursor++];
                for (const entry of sourceEntries) {
                    const fresh = await this._checkOne(entry, failoverProbed, failedIds);
                    checked++;
                    totalNew += fresh.length;
                    if (fresh.length > 0) {
                        newBySeries.push({ title: entry.title, chapters: fresh.map(chapter => chapter.title) });
                    }
                }
            }
        };
        await Promise.all(Array.from({ length: Math.min(SOURCE_CHECK_CONCURRENCY, queues.length) }, worker));
        return { checked, totalNew, newBySeries };
    }

    /** Jitter + check one entry; failures are routed to _handleCheckFailure and reported as []. */
    private async _checkOne(entry: LibraryEntryDto, failoverProbed: Set<number>, failedIds: Set<number>): Promise<ChapterRow[]> {
        await new Promise(resolve => setTimeout(resolve, 300 + Math.random() * 1200));
        try {
            return await this._checkEntry(entry, failoverProbed, failedIds);
        } catch (error) {
            await this._handleCheckFailure(entry, error, failoverProbed, failedIds);
            return [];
        }
    }

    /** A series check failed: log it, count the failure, and try a failover after repeated failures. */
    private async _handleCheckFailure(entry: LibraryEntryDto, error: unknown, failoverProbed?: Set<number>, failedIds?: Set<number>): Promise<void> {
        failedIds?.add(entry.id);
        this.opts.events.publishLog({
            level: 'warn',
            category: 'check',
            code: 'check.failed',
            params: { title: entry.title, source: entry.sourceLabel, error: (error as Error).message },
            entryId: entry.id,
            sourceId: entry.sourceId,
            message: `Check failed for "${entry.title}" (${entry.sourceLabel}): ${(error as Error).message}`
        });
        // repeated failures -> the source is probably dead for this series: try a failover
        const failures = this.opts.store.recordCheckFailure(entry.id);
        // a source-wide outage suspends migration on this path too (same
        // policy as the download path - probes resume once it escalates).
        // Only thrown errors (network, API) may OPEN the outage: a listing
        // that succeeds with zero usable chapters is a per-series takedown
        // and keeps migrating at its own 3-strike pace, outage or not
        const open = (error as Error).message !== NO_USABLE_CHAPTERS && this.opts.store.countEntriesWithCheckFailures(entry.sourceId) >= SOURCE_OUTAGE_ENTRIES;
        const outage = this.opts.store.noteSourceFailure(entry.sourceId, open);
        if (outage && !outage.escalatedAt) {
            return;
        }

        // attempt at the 3rd failure, then sparsely (every 20th): probing the
        // alternative sources is slow, it must not dominate every scheduled run
        if (failures < 3 || (failures !== 3 && failures % 20 !== 0) || !this.opts.failover) {
            return;
        }
        if (failoverProbed?.has(entry.id)) {
            return; // already probed in this run (download-failure loop)
        }
        if (this.opts.queue.hasPendingJobs(entry.id)) {
            return; // active downloads own the entry: migrating under them races the queue
        }
        failoverProbed?.add(entry.id);
        if (!this.opts.failover.tryBeginProbe(entry.id)) {
            return; // an immediate or backstop probe already crawls for this entry
        }
        try {
            const outcome = await this.opts.failover.maybeMigrate({ id: entry.id, sourceId: entry.sourceId, title: entry.title });
            this.opts.events.publishLog({
                level: outcome === 'migrated' ? 'info' : 'warn',
                category: 'failover',
                code: `failover.afterCheckFailures.${outcome}`,
                params: { title: entry.title },
                entryId: entry.id,
                message: failoverMessage(entry.title, outcome)
            });
            this._publishEntryUpdated(entry.id);
        } catch (migrationError) {
            console.warn(`[failover] "${entry.title}":`, (migrationError as Error).message);
        } finally {
            this.opts.failover.endProbe(entry.id);
        }
    }

    /** Schedule a one-off re-check of the entries that just failed (see RETRY_DELAY_MS). */
    private _scheduleRetry(failedIds: Set<number>, round: number): void {
        if (this.stopped || failedIds.size === 0 || round >= MAX_RETRY_ROUNDS || !this.settings.enabled) {
            return;
        }
        // a pending retry from a previous run is superseded by the fresh id set
        clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            this._retryFailed(failedIds, round).catch(error => console.warn('[scheduler] retry run failed:', error));
        }, RETRY_DELAY_MS);
    }

    /** Re-check only the given entries; entries still failing arm the next round. */
    private async _retryFailed(entryIds: Set<number>, round: number): Promise<void> {
        if (this.running || this.stopped || !this.settings.enabled) {
            return;
        }
        this.running = true;
        const failoverProbed = new Set<number>();
        const stillFailing = new Set<number>();
        const newBySeries: Array<{ title: string; chapters: string[] }> = [];
        try {
            const entries: LibraryEntryDto[] = [];
            for (const id of entryIds) {
                const entry = this.opts.store.getEntry(id);
                if (entry && !entry.hidden && !entry.paused) {
                    entries.push(entry);
                }
            }
            const summary = await this._checkEntriesBySource(entries, failoverProbed, stillFailing);
            newBySeries.push(...summary.newBySeries);
            if (newBySeries.length > 0) {
                await notifyNewChapters(this.settings.notifications, newBySeries);
            }
        } finally {
            this.running = false;
            this._publishStatus();
        }
        this._scheduleRetry(stillFailing, round + 1);
    }

    /** Push the current state of a library entry to the dashboard. */
    private _publishEntryUpdated(entryId: number): void {
        const entry = this.opts.store.getEntry(entryId);
        if (entry) {
            this.opts.events.publish({ type: 'library.updated', entry });
        }
    }

    private _startJob(): void {
        this.stopped = false;
        this.job?.stop();
        this.job = undefined;
        if (!this.settings.enabled || !this.settings.cron) {
            if (this.retryTimer) {
                clearTimeout(this.retryTimer);
                this.retryTimer = undefined;
            }
            return;
        }
        try {
            this.job = new Cron(this.settings.cron, () => {
                this.runNow().catch(error => console.error('[scheduler] run failed:', error));
            });
        } catch (error) {
            console.error(`[scheduler] invalid cron expression "${this.settings.cron}":`, (error as Error).message);
        }
    }

    private _publishStatus(): void {
        this.opts.events.publish({ type: 'schedule.status', status: this.status() });
    }
}

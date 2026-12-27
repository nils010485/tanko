/**
 * Global (all visible sources) manga search for the Discover tab.
 *
 * A job fans out to every non-hidden source through a bounded worker pool
 * (pattern of ImportService): cached legacy lists resolve instantly, uncached
 * ones get one catalog fetch (warming the 24h cache), native endpoints answer
 * their own search API. Each source gets a wall-clock timeout and the whole
 * job a deadline - sources that don't fit are reported 'skipped', never
 * silently dropped. The dashboard polls get() for progressive results.
 */

import { type MangaInfo, type SourceAdapter, withAbortScope } from '@tanko/core';
import { type GlobalSearchSourceResultDto, type GlobalSearchStatusDto, type MangaDto, normalizeTitle, titleScorer } from '@tanko/shared';
import { mangaLanguagesAllowed, sourceUsable } from '../languages.js';

const CONCURRENCY = 16;
/** Per-source wall-clock budget (clamped to the remaining overall deadline). */
const SOURCE_TIMEOUT_MS = 12_000;
/** Overall budget after which remaining sources are skipped. Generous on
 *  purpose: "search everywhere" must actually reach every visible source. */
const OVERALL_DEADLINE_MS = 180_000;
/** Result cap per source (the UI groups by source, 20 cards is plenty). */
const RESULTS_PER_SOURCE = 20;
const JOB_RETENTION_MS = 60_000;
export const MAX_QUERY_LENGTH = 200;
export const MAX_CONCURRENT_JOBS = 2;

export function selectSourceSearchResults(
    mangas: MangaInfo[],
    preferred: string[],
    sourceId: string,
    cap: number,
    query: string
): { total: number; hiddenByLanguage: number; mangas: MangaDto[] } {
    // native MangaDex search emits one entry per title/alt-title (import
    // matching relies on it): display keeps a single card per manga
    const scoreTitle = titleScorer(query);
    const unique = new Map<string, { manga: MangaInfo; score: number }>();
    for (const manga of mangas) {
        const id = String(manga.id);
        const score = scoreTitle(normalizeTitle(manga.title));
        const previous = unique.get(id);
        if (!previous || score > previous.score) unique.set(id, { manga, score });
    }
    // titles known to lack chapters in the preferred languages (native
    // MangaDex metadata) are dropped instead of looking empty later
    const allowed = [...unique.values()].filter(({ manga }) => mangaLanguagesAllowed(manga.languages, preferred)).sort((a, b) => b.score - a.score);
    return {
        total: allowed.length,
        hiddenByLanguage: unique.size - allowed.length,
        mangas: allowed.slice(0, cap).map(({ manga }) => ({
            sourceId,
            id: manga.id,
            title: manga.title,
            url: manga.url,
            thumbnail: manga.thumbnail,
            genres: manga.genres,
            languages: manga.languages
        }))
    };
}

export interface GlobalSearchTarget {
    id: string;
    label: string;
    kind: 'legacy' | 'native';
    /** Source tags, used to detect preferred-language mismatches. */
    tags?: string[];
}

interface GlobalSearchJob {
    id: number;
    query: string;
    done: boolean;
    /** Timestamp the job completed (used to expire finished jobs). */
    finishedAt?: number;
    /** Set by cancel(): workers stop pulling targets, remaining ones are skipped. */
    cancelled?: boolean;
    targets: GlobalSearchTarget[];
    results: GlobalSearchSourceResultDto[];
}

export class GlobalSearchService {
    private readonly jobs = new Map<number, GlobalSearchJob>();
    private nextJobId = 1;

    constructor(
        private readonly opts: {
            listSources: () => Promise<GlobalSearchTarget[]>;
            getAdapter: (id: string) => Promise<SourceAdapter | undefined>;
            /** Preferred chapter languages (ISO codes); empty = no filter (all). */
            getPreferredLanguages?: () => string[];
            getSourceIds?: () => string[];
            /** Timing overrides for tests (fast budgets); defaults are production-tuned. */
            concurrency?: number;
            sourceTimeoutMs?: number;
            overallDeadlineMs?: number;
            jobRetentionMs?: number;
        }
    ) {}

    private retention(): number {
        return this.opts.jobRetentionMs ?? JOB_RETENTION_MS;
    }

    private purgeFinished(): void {
        const now = Date.now();
        for (const [id, job] of this.jobs) {
            if (job.finishedAt !== undefined && now - job.finishedAt >= this.retention()) {
                this.jobs.delete(id);
            }
        }
    }

    /** Start a search job; results accumulate in the background. */
    async start(query: string): Promise<{ jobId: number; targets: number }> {
        if (query.length > MAX_QUERY_LENGTH) {
            throw Object.assign(new Error(`Recherche trop longue (max ${MAX_QUERY_LENGTH} caractères)`), { statusCode: 400 });
        }
        this.purgeFinished();
        const active = [...this.jobs.values()].filter(job => !job.done).length;
        if (active >= MAX_CONCURRENT_JOBS) {
            throw Object.assign(new Error('Trop de recherches globales en cours - réessayez quand une recherche est terminée'), { statusCode: 400 });
        }
        const job: GlobalSearchJob = { id: this.nextJobId++, query, done: false, targets: [], results: [] };
        this.jobs.set(job.id, job);
        try {
            const selected = new Set(this.opts.getSourceIds?.());
            const visible = await this.opts.listSources();
            job.targets = selected.size ? visible.filter(source => selected.has(source.id)) : visible;
        } catch (error) {
            this.jobs.delete(job.id);
            throw error;
        }
        void this._run(job)
            .catch(error => {
                console.warn('[global-search] job failed:', (error as Error).message);
                job.done = true;
            })
            .finally(() => {
                job.finishedAt = Date.now();
                const timer = setTimeout(() => this.jobs.delete(job.id), this.retention());
                timer.unref();
            });
        return { jobId: job.id, targets: job.targets.length };
    }

    /** Polling snapshot; undefined once the job has been purged. `since` skips already-received results (append-only). */
    get(jobId: number, since = 0): GlobalSearchStatusDto | undefined {
        const job = this.jobs.get(jobId);
        if (!job) {
            return undefined;
        }
        return {
            jobId: job.id,
            query: job.query,
            total: job.targets.length,
            completed: job.results.length,
            done: job.done,
            cancelled: job.cancelled || undefined,
            results: job.results.slice(since)
        };
    }

    /** Stop a running job: in-flight source searches finish, the rest is skipped. */
    cancel(jobId: number): boolean {
        const job = this.jobs.get(jobId);
        if (!job || job.done) {
            return false;
        }
        job.cancelled = true;
        return true;
    }

    private async _run(job: GlobalSearchJob): Promise<void> {
        const deadline = Date.now() + (this.opts.overallDeadlineMs ?? OVERALL_DEADLINE_MS);
        const sourceTimeout = this.opts.sourceTimeoutMs ?? SOURCE_TIMEOUT_MS;
        // native adapters answer fast and reliably: schedule them first so
        // useful results appear early in the progressive UI
        const pending = [...job.targets].sort((a, b) => Number(b.kind === 'native') - Number(a.kind === 'native'));
        const worker = async (): Promise<void> => {
            for (;;) {
                if (Date.now() >= deadline || job.cancelled) {
                    return;
                }
                const target = pending.shift();
                if (!target) {
                    return;
                }
                await this._searchSource(job, target, deadline, sourceTimeout);
            }
        };
        await Promise.all(Array.from({ length: Math.min(this.opts.concurrency ?? CONCURRENCY, pending.length) }, worker));
        for (const target of pending) {
            job.results.push({ sourceId: target.id, sourceLabel: target.label, kind: target.kind, status: 'skipped', mangas: [] });
        }
        job.done = true;
    }

    private async _searchSource(job: GlobalSearchJob, target: GlobalSearchTarget, deadline: number, sourceTimeout: number): Promise<void> {
        const startedAt = Date.now();
        let timedOut = false;
        try {
            const adapter = await this.opts.getAdapter(target.id);
            if (!adapter) {
                throw new Error('source not available');
            }
            const budget = Math.max(1, Math.min(sourceTimeout, deadline - Date.now()));
            const preferred = this.opts.getPreferredLanguages?.() || [];
            const mangas = await withAbortScope(
                scope =>
                    new Promise<MangaInfo[]>((resolve, reject) => {
                        const timer = setTimeout(() => {
                            timedOut = true;
                            const reason = new Error('source search timed out');
                            scope.abort(reason);
                            reject(reason);
                        }, budget);
                        timer.unref();
                        adapter.searchMangas(job.query, { languages: preferred }).then(
                            value => {
                                clearTimeout(timer);
                                resolve(value);
                            },
                            error => {
                                clearTimeout(timer);
                                reject(error);
                            }
                        );
                    })
            );
            job.results.push({
                sourceId: target.id,
                sourceLabel: target.label,
                kind: target.kind,
                status: 'ok',
                tookMs: Date.now() - startedAt,
                // titles known to lack chapters in the preferred languages
                // (native MangaDex metadata) are dropped instead of looking
                // empty later; sources without the preferred language at all
                // are flagged so the UI can de-emphasize rather than hide them
                outOfLanguages: (preferred.length > 0 && !sourceUsable(target.tags || [], preferred)) || undefined,
                mangas: selectSourceSearchResults(mangas, preferred, target.id, RESULTS_PER_SOURCE, job.query).mangas
            });
        } catch (error) {
            job.results.push({
                sourceId: target.id,
                sourceLabel: target.label,
                kind: target.kind,
                status: timedOut ? 'timeout' : 'error',
                tookMs: Date.now() - startedAt,
                error: String((error as Error)?.message || error),
                mangas: []
            });
        }
    }
}

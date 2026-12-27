/**
 * Shared DTO types between the server (REST/WS) and the dashboard.
 */

export { normalizeTitle, titleScorer } from './search.js';

export interface SourceDto {
    id: string;
    label: string;
    tags: string[];
    /** 'legacy' = adapted Hakuneko connector, 'native' = rewritten connector */
    kind: 'legacy' | 'native';
    url?: string;
    health?: 'ok' | 'error' | 'checking' | 'untested';
    healthLatencyMs?: number;
    healthCheckedAt?: string;
    /** How the last health check reached the site (anti-bot sources: browser). */
    healthVia?: 'http' | 'browser';
    /** Manually hidden (broken) until the next full health re-check. */
    hidden?: boolean;
}
export interface SourceHealthDto {
    sourceId: string;
    status: 'ok' | 'error' | 'checking' | 'untested';
    latencyMs?: number;
    error?: string;
    checkedAt?: string;
    via?: 'http' | 'browser';
}

/** Last completed connectors sync from upstream Hakuneko. */
export interface ConnectorsUpdateInfo {
    date: string;
    commit: string;
    previousCount: number;
    connectorCount: number;
}

/** Updater state for the dashboard (GET /api/sources/update). */
export interface ConnectorsUpdateStatus {
    running: boolean;
    last: ConnectorsUpdateInfo | null;
    activeCount: number;
}

/** Last applied sources pack (remote overrides JSON). */
export interface SourcesPackInfo {
    date: string;
    version: string;
    applied: boolean;
    error?: string;
}

export type OverrideValue = string | boolean | number | string[] | Record<string, string>;

export function isOverrideValue(value: unknown): value is OverrideValue {
    if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') {
        return true;
    }
    if (Array.isArray(value)) {
        return value.every(item => typeof item === 'string');
    }
    return typeof value === 'object' && value !== null && Object.values(value).every(item => typeof item === 'string');
}

const BLOCKED_V4_RANGES: Array<[string, number]> = [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['240.0.0.0', 4]
];
const BLOCKED_V6_RANGES: Array<[string, number]> = [
    ['::', 128],
    ['::1', 128],
    ['64:ff9b::', 96],
    ['2002::', 16],
    ['fc00::', 7],
    ['fe80::', 10]
];

function parseIPv4(address: string): number[] | undefined {
    const parts = address.split('.');
    if (parts.length !== 4) {
        return undefined;
    }
    const bytes: number[] = [];
    for (const part of parts) {
        if (!/^(0|[1-9]\d{0,2})$/.test(part)) {
            return undefined;
        }
        const value = Number(part);
        if (value > 255) {
            return undefined;
        }
        bytes.push(value);
    }
    return bytes;
}

function parseIPv6(address: string): number[] | undefined {
    const halves = address.toLowerCase().split('::');
    if (halves.length > 2) {
        return undefined;
    }
    const parseSide = (side: string): number[] | undefined => {
        if (!side) {
            return [];
        }
        const groups: number[] = [];
        for (const token of side.split(':')) {
            if (token.includes('.')) {
                const v4 = parseIPv4(token);
                if (!v4) {
                    return undefined;
                }
                groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
                continue;
            }
            if (!/^[0-9a-f]{1,4}$/.test(token)) {
                return undefined;
            }
            groups.push(Number.parseInt(token, 16));
        }
        return groups;
    };
    const head = parseSide(halves[0]);
    if (!head) {
        return undefined;
    }
    let groups: number[];
    if (halves.length === 1) {
        if (head.length !== 8) {
            return undefined;
        }
        groups = head;
    } else {
        const tail = parseSide(halves[1]);
        if (!tail) {
            return undefined;
        }
        const missing = 8 - head.length - tail.length;
        if (missing < 1) {
            return undefined;
        }
        groups = [...head, ...new Array<number>(missing).fill(0), ...tail];
    }
    const bytes: number[] = [];
    for (const group of groups) {
        bytes.push(group >> 8, group & 0xff);
    }
    return bytes;
}

function matchesPrefix(bytes: number[], network: number[], bits: number): boolean {
    const fullBytes = Math.floor(bits / 8);
    for (let i = 0; i < fullBytes; i++) {
        if (bytes[i] !== network[i]) {
            return false;
        }
    }
    const remainder = bits % 8;
    if (remainder === 0) {
        return true;
    }
    const mask = (0xff << (8 - remainder)) & 0xff;
    return (bytes[fullBytes] & mask) === (network[fullBytes] & mask);
}

function inRanges(bytes: number[], ranges: Array<[string, number]>, parse: (value: string) => number[] | undefined): boolean {
    return ranges.some(([network, bits]) => {
        const prefix = parse(network);
        return prefix !== undefined && matchesPrefix(bytes, prefix, bits);
    });
}

function isPrivateIPv4(bytes: number[]): boolean {
    return inRanges(bytes, BLOCKED_V4_RANGES, parseIPv4);
}

/**
 * True for private/loopback/link-local/reserved addresses (IPv4, IPv6 and
 * IPv4-mapped IPv6). Browser-safe: no node:net dependency.
 */
export function isPrivateAddress(address: string): boolean {
    const clean = address.includes('%') ? address.slice(0, address.indexOf('%')) : address;
    const v4 = parseIPv4(clean);
    if (v4) {
        return isPrivateIPv4(v4);
    }
    const v6 = parseIPv6(clean);
    if (!v6) {
        return false;
    }
    const mapped = clean.match(/^::ffff:(.+)$/i);
    if (mapped) {
        const tail = mapped[1];
        if (parseIPv4(tail)) {
            return isPrivateAddress(tail);
        }
        const groups = tail.split(':');
        if (groups.length === 2) {
            const high = Number.parseInt(groups[0], 16);
            const low = Number.parseInt(groups[1], 16);
            if (Number.isFinite(high) && Number.isFinite(low)) {
                return isPrivateIPv4([high >> 8, high & 0xff, low >> 8, low & 0xff]);
            }
        }
        return true;
    }
    return inRanges(v6, BLOCKED_V6_RANGES, parseIPv6);
}

export interface SourcesPackStatus {
    running: boolean;
    last: { date: string; version: string } | null;
}

export interface SourcesUpdateStatus extends ConnectorsUpdateStatus {
    pack: SourcesPackStatus;
}

export type DiscoveryFeed = 'latest' | 'newSeries';

export interface DiscoveryOptionsDto extends DiscoverySettings {
    sources: { id: string; feeds: DiscoveryFeed[] }[];
    languages: string[];
}

export interface DiscoveryItemDto extends MangaDto {
    date: string;
    chapter?: string;
}

export interface DiscoveryPageDto {
    items: DiscoveryItemDto[];
    hasMore: boolean;
    failed: string[];
}

export interface MangaDto {
    languages?: string[];
    genres?: string[];
    sourceId: string;
    id: string;
    title: string;
    url?: string;
    thumbnail?: string;
}

/** Response of GET /api/sources/:sourceId/search: the cards plus the truncation
 *  signals the UI must be honest about (display cap, preferred-language drops). */
export interface SourceSearchResponseDto {
    mangas: MangaDto[];
    /** Total after dedup, before the display cap (mangas.length < total = truncated). */
    total: number;
    /** Titles dropped because they lack a chapter in the preferred languages. */
    hiddenByLanguage: number;
}
export interface ChapterDto {
    sourceId: string;
    mangaId: string;
    id: string;
    title: string;
    language?: string;
}

/** One source's outcome in a global (all-sources) search. */
export interface GlobalSearchSourceResultDto {
    sourceId: string;
    sourceLabel: string;
    kind: 'legacy' | 'native';
    status: 'ok' | 'error' | 'timeout' | 'skipped';
    tookMs?: number;
    error?: string;
    /** True when the source declares languages and none is preferred: results
     *  are shown de-emphasized instead of hidden (the title may still be wanted). */
    outOfLanguages?: boolean;
    mangas: MangaDto[];
}

/** Polling snapshot of a running or finished global search. */
export interface GlobalSearchStatusDto {
    jobId: number;
    query: string;
    total: number;
    completed: number;
    done: boolean;
    /** True once the dashboard cancelled the job: remaining sources are skipped. */
    cancelled?: boolean;
    results: GlobalSearchSourceResultDto[];
}

/** Suggested source migration (awaiting user confirmation). */
export interface MigrationSuggestion {
    sourceId: string;
    sourceLabel: string;
    mangaId: string;
    mangaTitle: string;
    score: number;
    /** Chapters offered by the suggested source (set by the picker/detection). */
    chapterCount?: number;
}

/** Same series on another source, as shown by the manual source picker. */
export interface SourceAlternativeDto {
    sourceId: string;
    sourceLabel: string;
    mangaId: string;
    mangaTitle: string;
    url?: string;
    /** Title similarity, 0..1. */
    score?: number;
    /** Chapters offered by this source in the preferred languages. */
    chapterCount: number;
}

/** Response of GET /api/library/:id/alternatives (manual source picker). */
export interface SourceAlternativesResponseDto {
    current: { sourceId: string; sourceLabel: string; chapterCount: number };
    alternatives: SourceAlternativeDto[];
    /** Names the search was retried under after an automatic AniList lookup
     *  (set only when the first crawl found nothing and new names were merged). */
    autoAliases?: string[];
}

export interface LibraryEntryDto {
    id: number;
    sourceId: string;
    sourceLabel: string;
    mangaId: string;
    title: string;
    thumbnail?: string;
    /** Cached first-chapter WebP cover (set when the cover cache is enabled). */
    coverUrl?: string;
    autoDownload: boolean;
    chapterCount: number;
    downloadedCount: number;
    newCount: number;
    /** Chapters currently in 'failed' state (drives the download-new disabled rule). */
    failedCount?: number;
    /** Chapters that predate the follow ('missing' state - monitor-only backlog). */
    missingCount?: number;
    lastCheckedAt?: string;
    /** Date the last new chapter was discovered (drives the stale-series auto-pause). */
    lastChapterAt?: string;
    addedAt: string;
    /** Consecutive failed checks against the current source. */
    checkFailures?: number;
    /** Suggested source migration (awaiting user confirmation). */
    migrationSuggestion?: MigrationSuggestion;
    /** Migration target the user explicitly dismissed (detection must not re-suggest it). */
    dismissedMigration?: MigrationSuggestion;
    /** A migration snapshot exists -> the last source change can be undone. */
    canRollbackMigration?: boolean;
    /** Hidden entries stay out of the default library list and the scheduler. */
    hidden?: boolean;
    /** Paused entries stay visible but are not monitored (auto or manual pause). */
    paused?: boolean;
    /** Alternative titles (manual or AniList) searched by the failover when
     *  the current source goes bad - manhwas are often listed under another name. */
    aliases?: string[];
}

/** A recorded alternative provenance of a library entry's work: same series
 *  on another source, or another manga id on the same source (second team,
 *  retranslation). Preferred failover candidate and manual migration target. */
export interface LibraryAlternativeDto {
    id: number;
    entryId: number;
    sourceId: string;
    sourceLabel: string;
    mangaId: string;
    title: string;
    url?: string | null;
    addedAt: string;
}

/** Actions accepted by POST /api/library/bulk (library selection mode). */
export type LibraryBulkAction = 'pause' | 'resume' | 'hide' | 'unhide' | 'check' | 'downloadNew' | 'rematch' | 'delete';
/** Recap returned by POST /api/library/bulk. */
export interface LibraryBulkSummary {
    processed: number;
    failed: number;
    newChapters: number;
    queued: number;
    deleted: number;
    /** Rematch skipped on purpose (downloads still running for the entry). */
    skipped: number;
}

export interface LibraryChapterDto {
    id: number;
    entryId: number;
    chapterId: string;
    title: string;
    language?: string;
    status: 'new' | 'missing' | 'queued' | 'downloading' | 'downloaded' | 'failed' | 'lost';
    path?: string;
    /** Local-only chapter: a file on disk with no source counterpart (ghost row). */
    localOnly?: boolean;
    downloadedAt?: string;
    /** Number of history entries (path/status changes) for this chapter. */
    historyCount?: number;
    /** The matching download job exhausted its fast retry ladder: automatic
     *  retries continue on the slow revalidation tier (at most one per week). */
    retryExhausted?: boolean;
    /** A matching failed download job still exists: either retry tier may
     *  requeue it automatically. Absent when no job exists (migration
     *  rollback, cleared history) - nothing retries it on its own. */
    retryPlanned?: boolean;
}

export interface DeadSeriesDto {
    id: number;
    title: string;
    /** Last known series folder on disk (null when it cannot be determined). */
    directory: string | null;
}

export type DownloadStatus = 'queued' | 'downloading' | 'completed' | 'failed' | 'cancelled';

export interface DownloadJobDto {
    id: number;
    entryId: number | null;
    sourceId: string;
    mangaId: string;
    chapterId: string;
    mangaTitle: string;
    chapterTitle: string;
    status: DownloadStatus;
    progress: number;
    pagesTotal: number;
    pagesDone: number;
    error?: string;
    path?: string;
    /** Auto-retries consumed so far (>= AUTO_RETRY_MAX = slow revalidation tier). */
    autoRetries?: number;
    /** True when this exhausted job sits in the slow revalidation tier (an
     *  entry-linked, non-lost chapter of a visible, unpaused entry). */
    revalidating?: boolean;
    createdAt: string;
    updatedAt: string;
}

export interface DownloadsPageDto {
    jobs: DownloadJobDto[];
    /** Total jobs matching the current filters (across all pages). */
    total: number;
    /** Job count per status, ignoring filters. */
    counts: Record<string, number>;
}

export interface ScheduleSettingsDto {
    enabled: boolean;
    cron: string;
    autoDownload: boolean;
    /** Hide series with no new chapter for over 120 days. */
    autoUnfollow: boolean;
    notifications: NotificationSettingsDto;
}

export interface ScheduleStatusDto {
    enabled: boolean;
    cron: string;
    nextRunAt?: string;
    lastRunAt?: string;
    lastRunResult?: string;
    seriesChecked: number;
    newChaptersFound: number;
}

/** Queue settings actually served by GET /api/settings (queue.getSettings()). */
export interface QueueSettingsDto {
    /** Base directory for downloads. */
    dataDirectory: string;
    /** 'source' = <base>/<Source>/<Série>/ (Hakuneko), 'series' = <base>/<Série>/. */
    directoryLayout: 'source' | 'series';
    /** 'img' = folder of images, 'cbz' = comic archive. */
    chapterFormat: 'img' | 'cbz';
    /** Max number of distinct sources downloading at the same time. */
    parallelSources: number;
    /** Max number of chapters downloaded in parallel per source. */
    concurrencyPerSource: number;
    /** Minimum delay (ms) between two requests to the same domain. */
    throttleMs: number;
    /** Days to keep finished jobs (completed/failed/cancelled); 0 keeps them forever. */
    historyRetentionDays: number;
}

/** Outbound proxy used by every request the server makes (sources, downloads,
 *  covers, webhooks). Disabled or empty URL = direct connection. */
export interface ProxySettingsDto {
    enabled: boolean;
    /** socks5://, socks5h://, http://, https://, http2:// (gost h2 listener),
     *  with optional user:password@ credentials. */
    url: string;
}

/** Response of POST /api/settings/proxy/test. */
export interface ProxyTestResultDto {
    ok: boolean;
    /** Round-trip time of the probe request, in milliseconds. */
    ms: number;
    /** Public IP the probe appeared to come from (the proxy's exit IP). */
    ip?: string;
    error?: string;
}

/** Response of GET /api/settings (diskUsedBytes is absent on PATCH). */
export interface DiscoverySettings {
    showLatestChapters: boolean;
    showNewSeries: boolean;
}

export interface AppSettingsResponseDto extends DiscoverySettings {
    queue: QueueSettingsDto;
    preferredLanguages: string[];
    globalSearchSourceIds?: string[];
    /** Dashboard interface language; English until the user picks otherwise. */
    uiLanguage: 'en' | 'fr';
    /** Use the first downloaded chapter page as the library cover (WebP cache in SQLite). */
    useFirstChapterCovers: boolean;
    /** Opt-in: starved sources (very few chapters) get searched on other
     *  sources after a check; a migration suggestion is stored when one of
     *  them offers far more chapters. */
    incompleteSourceDetection: boolean;
    /** Opt-in: stalled series (no new chapter for abnormally long given
     *  their own rhythm) get searched on other sources; a migration
     *  suggestion is stored when one of them carries more chapters. */
    stalledSourceDetection: boolean;
    /** Opt-in: migration suggestions with an exact title match (score 100 %)
     *  are applied immediately, without user confirmation. */
    autoMigrateExactMatch: boolean;
    /** Hide adult sources (tags 'hentai'/'porn'/'adult') from search and lists. */
    hideAdultSources: boolean;
    proxy: ProxySettingsDto;
    diskUsedBytes: number;
}

export type LogLevel = 'info' | 'warn' | 'error';

/** Event families shown as icons/filter chips in the Activity tab. */
export type LogCategory = 'check' | 'source' | 'failover' | 'scan' | 'system';

/** Structured extras carried by `log` events and persisted activity rows.
 *  `code` + `params` let the dashboard translate the message (the raw
 *  `message` stays as fallback); the entity refs make the line clickable. */
export interface LogEventMeta {
    category?: LogCategory;
    code?: string;
    params?: Record<string, string | number>;
    entryId?: number;
    sourceId?: string;
}

/** One Activity tab entry (GET /api/activity, live WS `log` events). */
export interface ActivityLogDto extends LogEventMeta {
    id: number;
    level: LogLevel;
    message: string;
    at: string;
}

/** Long-running background job (bulk tools, import, covers, rescan) - GET /api/activity/jobs. */
export interface JobStatusDto {
    id: number;
    /** i18n code prefix of the tool, e.g. 'scan.betterSources' or 'import.run'. */
    kind: string;
    label: string;
    running: boolean;
    done: number;
    total: number;
    /** Migrations/suggestions found, covers generated… depending on the tool. */
    hits: number;
    startedAt: string;
    finishedAt?: string;
    cancelled?: boolean;
}

/** Live snapshot of the background jobs - GET /api/activity/jobs. */
export interface ActivityJobsDto {
    /** Jobs currently running (at most one "crawl" job, any number of local ones). */
    running: JobStatusDto[];
    /** Most recently finished jobs, newest first (bounded). */
    history: JobStatusDto[];
}

/** System pulse - GET /api/activity/stats. */
export interface ActivityStatsDto {
    /** Visible library entries. */
    series: number;
    /** New chapters discovered by checks over the last 7 days (activity log). */
    newChapters7d: number;
    /** Visible entries whose source keeps failing checks. */
    activeFailures: number;
    /** Healthy vs known sources (health probes). */
    sourcesHealthy: number;
    sourcesTotal: number;
    /** error-level log rows newer than `?since=` - unread-errors badge. */
    errorsSince?: number;
}

/** Per-event webhook opt-in. Absent fields fall back to the defaults
 *  (only new chapters notify - the historical behavior). */
export interface NotificationEventToggles {
    newChapters: boolean;
    outages: boolean;
    migrations: boolean;
    scans: boolean;
}

export interface NotificationSettingsDto {
    enabled: boolean;
    webhookUrl: string;
    events?: Partial<NotificationEventToggles>;
}

/** Queue counters (GET /api/downloads/status, pause/resume responses, WS pushes). */
export interface QueueStatusDto {
    paused: boolean;
    /** Jobs currently downloading (workers running). */
    active: number;
    /** Jobs waiting in the queue. */
    queued: number;
}

/** Phases of the persistent import pipeline (scan → match → confirm → sync). */
export type ImportJobPhase = 'scanning' | 'matching' | 'ready' | 'syncing' | 'done' | 'error';

/** Match confirmation policy: 'auto' = high-confidence only, 'all' = also
 *  review tier, 'none' = wait for the user. */
export type AutoConfirmMode = 'auto' | 'all' | 'none';

/** Match tier assigned by the similarity scorer. */
export type MatchConfidence = 'auto' | 'review' | 'none';

/** Options of a POST /api/import/start job. */
export interface ImportOptionsDto {
    /** 'auto': confirm high-confidence matches only; 'all': also review-tier; 'none': wait for the user. */
    autoConfirm?: AutoConfirmMode;
    /** auto-download future new chapters on imported entries (default false). */
    autoDownload?: boolean;
    /** parallel search workers (default: server-side MATCH_CONCURRENCY). */
    concurrency?: number;
    /** restrict matching to these source ids (default: all usable). */
    sourceIds?: string[];
}

/** One local series of an import job, with its match state and candidates. */
export interface ImportJobSeriesDto {
    path: string;
    name: string;
    chapterCount: number;
    status: string;
    confidence?: MatchConfidence;
    score?: number;
    confirmed: boolean;
    sourceId?: string;
    sourceLabel?: string;
    mangaId?: string;
    mangaTitle?: string;
    candidates: MigrationSuggestion[];
    matchMode?: 'number' | 'ordinal';
    matched?: number;
    localChapters?: number;
    sourceChapters?: number;
    entryId?: number;
    error?: string;
}

/** Dashboard-facing shape of GET /api/import/jobs/current. */
export interface ImportJobStatusDto {
    job: {
        id: number;
        root: string;
        status: ImportJobPhase;
        options: ImportOptionsDto;
        error?: string;
        createdAt: string;
        updatedAt: string;
    };
    counters: {
        total: number;
        matched: number;
        auto: number;
        review: number;
        none: number;
        confirmed: number;
        synced: number;
        failed: number;
    };
    series: ImportJobSeriesDto[];
}

export type WsEvent =
    | { type: 'job.updated'; job: DownloadJobDto }
    | { type: 'job.removed'; jobId: number }
    | { type: 'library.updated'; entry: LibraryEntryDto }
    | { type: 'schedule.status'; status: ScheduleStatusDto }
    | { type: 'queue.status'; status: QueueStatusDto }
    | { type: 'sources.updated' }
    | ({ type: 'log'; id?: number; level: LogLevel; message: string; at: string } & LogEventMeta);

export interface ApiError {
    error: string;
    /** Stable machine code (e.g. 'source_error'): the dashboard localizes it. */
    code?: string;
    /** Raw technical detail that goes with a code. */
    message?: string;
    details?: string;
    /** Duplicate-series guard (HTTP 409): the tracked entry this add collided with. */
    existingEntry?: { id: number; title: string; sourceId: string; sourceLabel: string };
}

/** Header carrying the same-origin API token guarding all mutations. */
export const TOKEN_HEADER = 'x-tanko-token';

export interface AuthUserDto {
    name: string;
    email?: string;
}

export interface BootstrapDto {
    token: string;
    authEnabled: boolean;
    setupPending?: boolean;
    user?: AuthUserDto;
}

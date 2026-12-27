import fs from 'node:fs';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket, { type WebSocket } from '@fastify/websocket';
import { checkBrowser, createEngine, loadConnectors, SourceRegistry } from '@tanko/core';
import type { DownloadJobDto, DownloadStatus } from '@tanko/shared';
import Fastify from 'fastify';
import { JobRunner } from './activity/jobs.js';
import { ActivityService } from './activity/service.js';
import { OidcAuthService } from './auth/oidc.js';
import { CachedSourceAdapter } from './cache/cached-adapter.js';
import { SqliteCacheStore } from './cache/sqlite-store.js';
import { TieredCacheStore } from './cache/tiered-store.js';
import { loadConfig } from './config.js';
import { Database } from './db.js';
import { DownloadQueue, type QueueSettings } from './downloader/queue.js';
import { ImportService } from './import/service.js';
import { adultAllowed } from './languages.js';
import { CoverService } from './library/covers.js';
import {
    classifyFailure,
    DOWNLOAD_FAILOVER_FAILURES,
    FailoverService,
    OUTAGE_ESCALATION_MS,
    SOURCE_OUTAGE_ENTRIES,
    SOURCE_OUTAGE_WINDOW_MS
} from './library/failover.js';
import { LibraryStore } from './library/store.js';
import { registerActivityRoutes } from './routes/activity.js';
import { registerCacheRoutes } from './routes/cache.js';
import { registerCoverRoutes } from './routes/covers.js';
import { registerDiscoveryRoutes } from './routes/discovery.js';
import { registerDownloadRoutes } from './routes/downloads.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerImageRoutes } from './routes/images.js';
import { registerImportRoutes } from './routes/import.js';
import { registerLibraryRoutes } from './routes/library.js';
import {
    createAutoMigrateExactPref,
    createHideAdultSourcesPref,
    createIncompleteDetectionPref,
    createLanguagePreference,
    createStalledDetectionPref,
    discoverySettings,
    globalSearchSourceIds,
    loadPersistedQueueSettings,
    PROXY_KEY,
    readProxySettings,
    registerSettingsRoutes
} from './routes/settings.js';
import { registerSourceHealthRoutes } from './routes/source-health.js';
import { registerSourceRoutes } from './routes/sources.js';
import { registerSourceUpdateRoutes } from './routes/sources-update.js';
import { failoverDownloadMessage } from './scheduler/notify.js';
import { Scheduler } from './scheduler/scheduler.js';
import { GlobalSearchService } from './sources/global-search.js';
import { SourceHealthService } from './sources/health.js';
import { startPackPolling, stopPackPolling } from './sources/pack-updater.js';
import { activeProxy, applyProxy, installProxyFetch } from './util/proxy.js';
import { apiToken, registerTokenGuard } from './util/token-guard.js';
import { EventBus } from './ws.js';

const config = loadConfig();

// the database comes first: it holds the persisted proxy, which must be live
// before the first outbound request (connector pack download)
const database = new Database(config.dataDirectory);
installProxyFetch();
let proxyBootError: string | undefined;
try {
    await applyProxy(readProxySettings(database));
} catch (error) {
    // a proxy persisted by an older build must not brick the boot: disable
    // it, start direct, and surface the problem once Activity is wired
    proxyBootError = (error as Error).message;
    database.kvSet(PROXY_KEY, JSON.stringify({ ...readProxySettings(database), enabled: false }));
    console.error(`[server] invalid persisted proxy, starting without it: ${proxyBootError}`);
}
// credentials stay out of the startup log
function maskProxyUrl(raw: string | undefined): string {
    if (!raw) {
        return 'direct connection';
    }
    try {
        const url = new URL(raw);
        return `${url.protocol}//${url.username || url.password ? '***@' : ''}${url.host}`;
    } catch {
        return '***';
    }
}
console.log(`[server] outbound proxy: ${maskProxyUrl(activeProxy() ?? undefined)}`);

await createEngine({ dataDirectory: config.dataDirectory });
const { connectors, failures } = await loadConnectors();
console.log(`[engine] loaded ${connectors.length} connectors (${failures} failed)`);
await checkBrowser();

const events = new EventBus();

// last-resort handlers: log (and surface in Activity) instead of dying
// silently - the downloader owns long-running state that must not vanish.
// During shutdown the database may already be closed: console only.
let shuttingDown = false;
process.on('unhandledRejection', reason => {
    console.error('[server] unhandled rejection:', reason);
    if (!shuttingDown) {
        events.publishLog({
            level: 'error',
            category: 'system',
            code: 'system.unhandledRejection',
            params: { error: String(reason) },
            message: `Rejet de promesse non géré : ${String(reason)}`
        });
    }
});
process.on('uncaughtException', error => {
    console.error('[server] uncaught exception:', error);
    if (!shuttingDown) {
        events.publishLog({
            level: 'error',
            category: 'system',
            code: 'system.uncaughtException',
            params: { error: error.message },
            message: `Exception non interceptée : ${error.message}`
        });
    }
});

const activity = new ActivityService({ db: database });
// every `log` event is persisted; the returned row id tags the broadcast copy
events.setLogSink(event => activity.add(event));
if (proxyBootError) {
    events.publishLog({
        level: 'error',
        category: 'system',
        code: 'system.proxyDisabled',
        params: { error: proxyBootError },
        message: `Proxy invalide au démarrage, désactivé (connexion directe) : ${proxyBootError}`
    });
}
const cacheStore = new TieredCacheStore(new SqliteCacheStore(database));
const sourceRegistry = new SourceRegistry(adapter => new CachedSourceAdapter(adapter, cacheStore));
const persistedQueueSettings = loadPersistedQueueSettings(database);
const queueSettings: QueueSettings = {
    // persisted settings win over the built-in defaults so a reboot keeps the
    // user-configured values (all editable in the Settings tab). Default layout
    // is flat ('series'): existing entries keep their stored directory, so this
    // only decides where NEW series are allocated.
    dataDirectory: persistedQueueSettings.dataDirectory || config.dataDirectory,
    directoryLayout: persistedQueueSettings.directoryLayout || 'series',
    chapterFormat: persistedQueueSettings.chapterFormat || 'cbz',
    // NB: || (not ??) on the concurrency fields is intentional - a persisted 0
    // must not override the default, while throttleMs 0 is a valid value (hence ??).
    // Old installs only knew "concurrency": it becomes the per-source cap.
    parallelSources: persistedQueueSettings.parallelSources || 2,
    concurrencyPerSource: persistedQueueSettings.concurrencyPerSource || persistedQueueSettings.concurrency || 2,
    throttleMs: persistedQueueSettings.throttleMs ?? 250,
    historyRetentionDays: persistedQueueSettings.historyRetentionDays ?? 30
};
// NB: queueSettings stays shared by reference with LibraryStore/failover -
// queue.updateSettings() mutates it in place so retargeting propagates live.
const preferredLanguages = createLanguagePreference(database);
const hideAdultSourcesPref = createHideAdultSourcesPref(database);
const library = new LibraryStore({ db: database, registry: sourceRegistry, queueSettings, getPreferredLanguages: preferredLanguages });
// instantiated before the services that report to it (covers, import) - the registry has no dependencies
const jobs = new JobRunner();
const covers = new CoverService({ db: database, events, jobs, directoryOf: entryId => library.seriesDirectory(entryId) });
const healthService = new SourceHealthService({
    db: database,
    events,
    getAdapter: id => sourceRegistry.get(id),
    listAdapterIds: async () => (await sourceRegistry.list()).map(source => source.id)
});
const listSourceInfos = async () => {
    const sources = await sourceRegistry.list();
    const hideAdult = hideAdultSourcesPref();
    const health = healthService.getAll();
    const hidden = healthService.getHiddenSet();
    return sources
        .filter(source => adultAllowed(source.tags || [], hideAdult))
        .map(source => ({
            id: source.id,
            label: source.label,
            tags: source.tags || [],
            kind: source.kind,
            health: health[source.id]?.status,
            hidden: hidden.has(source.id)
        }));
};

/** Library chapter status for each finished download-job status (absent = handled separately). */
const CHAPTER_STATUS: Partial<Record<DownloadStatus, 'downloaded' | 'failed'>> = {
    completed: 'downloaded',
    failed: 'failed'
};
const failover = new FailoverService({
    registry: sourceRegistry,
    store: library,
    listSources: listSourceInfos,
    getPreferredLanguages: preferredLanguages,
    log: message => events.publishLog({ level: 'info', category: 'failover', message }),
    isDetectionEnabled: createIncompleteDetectionPref(database),
    isStalledDetectionEnabled: createStalledDetectionPref(database),
    isAutoMigrateExactEnabled: createAutoMigrateExactPref(database),
    // late-bound: `scheduler` is declared below - suggestions only fire long after init
    onSuggestion: (entry, target, currentChapters) =>
        scheduler.notify(
            'migrations',
            'Migration suggérée',
            `« ${entry.title} » : ${target.sourceLabel} propose ${target.chapterCount ?? '?'} chapitres (contre ${currentChapters}) - à confirmer dans la Librairie`
        ),
    onAutoMigrate: (entry, target, kept, total) =>
        scheduler.notify(
            'migrations',
            'Migration automatique',
            `« ${entry.title} » migré vers ${target.sourceLabel} (correspondance exacte, ${kept}/${total} chapitres conservés) - annulable depuis la fiche de la série`
        ),
    // late-bound like the hooks above: `queue` is declared below. Best-effort -
    // a queueing failure must never turn an applied migration into an error
    afterMigrate: entryId => {
        try {
            library.resumeDownloadsAfterMigration(entryId, queue);
        } catch (error) {
            console.warn('[failover] reprise des téléchargements après migration:', (error as Error).message);
        }
    }
});

const queue = new DownloadQueue({
    db: database,
    registry: sourceRegistry,
    events,
    settings: queueSettings,
    onJobFinished: job => {
        if (job.entryId == null) {
            return;
        }
        if (job.status === 'cancelled') {
            // a cancel restores the pre-queue status ('missing' stays out of the new-chapter badge)
            library.revertCancelledChapter(job.entryId, job.chapterId);
        } else {
            const chapterStatus = CHAPTER_STATUS[job.status];
            if (chapterStatus) {
                // job.path is only ever set on completion, so failed chapters keep a null path
                library.markChapter(job.entryId, job.chapterId, chapterStatus, job.path);
            }
        }
        if (job.status === 'failed') {
            handleDownloadFailure(job);
        }
        // a download succeeded on a source with an open outage: the source
        // healed - close the outage and fast-track the failed jobs' retries
        if (job.status === 'completed' && library.closeSourceOutage(job.sourceId)) {
            queue.resetRetryLadder(job.sourceId);
            const recovered = `La source ${job.sourceId} semble rétablie - nouvelle tentative rapide des téléchargements en échec`;
            events.publishLog({
                level: 'info',
                category: 'source',
                code: 'source.recovered',
                params: { source: job.sourceId },
                sourceId: job.sourceId,
                message: recovered
            });
            scheduler.notify('outages', 'Source rétablie', recovered);
        }
        if (job.status === 'completed' && covers.isEnabled() && !covers.hasCover(job.entryId)) {
            // first downloaded chapter of this series: fill the cover cache in the background
            void covers.generateForEntry(job.entryId).catch(() => undefined);
        }
        const entry = library.getEntry(job.entryId);
        if (entry) {
            events.publish({ type: 'library.updated', entry });
        }
    },
    /** "Clear queue" drops the jobs without finishing them - put the chapters back. */
    onJobsCleared: pairs => library.revertClearedChapters(pairs)
});

/** Throttle for the "source outage" log line: at most one per source per 15 min. */
const SOURCE_OUTAGE_LOG_MS = 15 * 60 * 1000;
const sourceOutageWarnAt = new Map<string, number>();

/** A hard download failure on one entry: probe the alternative sources right
 *  away instead of waiting for the next scheduler run (hours later). When a
 *  migration is applied, the failed chapters are re-queued on the new source
 *  so the interrupted download resumes by itself. */
function handleDownloadFailure(job: DownloadJobDto): void {
    const { entryId } = job;
    if (entryId == null) {
        return;
    }
    // the entry may have been deleted since its downloads were queued -
    // recordDownloadFailure must not run against a missing row
    const entry = library.getEntry(entryId);
    if (!entry) {
        return;
    }

    // failure accounting ALWAYS runs, outage or not: the scheduler backstop
    // (listDownloadFailing) must keep seeing these entries once the outage
    // closes or escalates - the old code skipped this while suspended, which
    // left entries invisible after their auto-retries ran out
    const failures = library.recordDownloadFailure(entryId);

    // infra failure (non-image CDN page, 5xx, timeout): feed the source
    // outage state and never probe blind - a fresh outage suspends migration
    // until escalation. Content failure (404, removed): probe at once, the
    // same URL can never succeed again.
    if (classifyFailure(job.error) === 'infra') {
        const recentEntries = library.countRecentSourceFailures(entry.sourceId, SOURCE_OUTAGE_WINDOW_MS);
        const outage = library.noteSourceFailure(entry.sourceId, recentEntries >= SOURCE_OUTAGE_ENTRIES);
        // infra failures never probe on their own: an isolated one heals
        // through the queue's retry ladder (or the scheduler backstop), a
        // source-wide one suspends migration until it escalates
        if (!outage?.escalatedAt) {
            const lastWarnAt = sourceOutageWarnAt.get(entry.sourceId) ?? 0;
            if (outage?.escalatedAt === null && Date.now() - lastWarnAt > SOURCE_OUTAGE_LOG_MS) {
                sourceOutageWarnAt.set(entry.sourceId, Date.now());
                const outageText = `Panne de la source ${entry.sourceLabel} - migration suspendue ${Math.round(OUTAGE_ESCALATION_MS / 60000)} min, téléchargements retentés automatiquement`;
                events.publishLog({
                    level: 'warn',
                    category: 'source',
                    code: 'outage.opened',
                    params: { source: entry.sourceLabel, minutes: Math.round(OUTAGE_ESCALATION_MS / 60000) },
                    sourceId: entry.sourceId,
                    message: outageText
                });
                scheduler.notify('outages', 'Panne de source', outageText);
            }
            return;
        }
        // escalated outage: probe below right away instead of waiting for the scheduler
    }

    // sibling jobs may still settle (their own finish events re-arm the probe)
    // or the entry sits in its probe cooldown
    if (failures < DOWNLOAD_FAILOVER_FAILURES || queue.hasPendingJobs(entryId) || !failover.tryBeginProbe(entryId)) {
        return;
    }
    void (async () => {
        try {
            const outcome = await failover.maybeMigrate({ id: entry.id, sourceId: entry.sourceId, title: entry.title });
            events.publishLog({
                level: outcome === 'migrated' ? 'info' : 'warn',
                category: 'failover',
                code: `failover.downloadFailures.${outcome}`,
                params: { title: entry.title, failures },
                entryId: entry.id,
                sourceId: entry.sourceId,
                message: failoverDownloadMessage(entry.title, failures, outcome)
            });
        } catch (error) {
            console.warn(`[failover] "${entry.title}":`, (error as Error).message);
        } finally {
            // implicit backoff: the cooldown in tryBeginProbe plus this reset
            // keep a dead source from re-arming a probe on every failure
            library.resetDownloadFailures(entryId);
            failover.endProbe(entryId);
            const updated = library.getEntry(entryId);
            if (updated) {
                events.publish({ type: 'library.updated', entry: updated });
            }
        }
    })();
}

const scheduler = new Scheduler({ db: database, store: library, queue, events, failover });
const importer = new ImportService({
    db: database,
    registry: sourceRegistry,
    store: library,
    getPreferredLanguages: preferredLanguages,
    listSources: listSourceInfos,
    events,
    jobs
});

const globalSearch = new GlobalSearchService({
    getSourceIds: () => globalSearchSourceIds(database),
    getAdapter: id => sourceRegistry.get(id),
    getPreferredLanguages: preferredLanguages,
    listSources: async () => {
        const hidden = healthService.getHiddenSet();
        const hideAdult = hideAdultSourcesPref();
        return (await sourceRegistry.list())
            .filter(source => !hidden.has(source.id) && adultAllowed(source.tags || [], hideAdult))
            .map(source => ({ id: source.id, label: source.label, kind: source.kind, tags: source.tags }));
    }
});

const app = Fastify({ logger: false });
await app.register(fastifyWebsocket);

const auth = config.oidc ? new OidcAuthService({ config: config.oidc, db: database }) : undefined;
registerTokenGuard(app, auth, { publicUrl: config.oidc?.publicUrl, setupPending: () => database.setupPending });
if (auth) {
    await auth.registerRoutes(app);
    console.log(`[server] OIDC auth enabled (issuer: ${config.oidc?.issuer})`);
}

app.decorate('healthService', healthService);
app.decorate('globalSearch', globalSearch);
registerHealthRoutes(app);
registerActivityRoutes(app, activity, { library, sourceHealth: healthService }, jobs);
registerSourceRoutes(app, sourceRegistry, preferredLanguages, hideAdultSourcesPref);
registerSourceHealthRoutes(app, healthService);
registerSourceUpdateRoutes(app, config, database, { registry: sourceRegistry, events, shutdown: () => shutdown('sources-update') });
registerDownloadRoutes(app, queue, sourceRegistry, library);
registerLibraryRoutes(app, library, scheduler, queue, events, failover, covers, jobs);
const cancelDisabledFeeds = registerDiscoveryRoutes(
    app,
    () => sourceRegistry.list(),
    () => ({
        ...discoverySettings(database),
        languages: preferredLanguages(),
        selected: globalSearchSourceIds(database),
        hidden: healthService.getHiddenSet(),
        hideAdult: hideAdultSourcesPref()
    }),
    cacheStore
);
registerSettingsRoutes(app, queue, database, covers, () => {
    cancelDisabledFeeds();
    events.publish({ type: 'sources.updated' });
});
registerCacheRoutes(app, cacheStore);
registerCoverRoutes(app, covers);
registerImageRoutes(app, sourceRegistry);
registerImportRoutes(app, importer, queue, database);

// WebSocket endpoint: dashboard live events (token via query - WebSocket cannot carry headers)
app.register(async fastify => {
    fastify.get<{ Querystring: { token?: string } }>('/ws', { websocket: true }, (socket: WebSocket, request) => {
        if (request.query.token !== apiToken || (auth && !auth.sessionFromHeaders(request.headers.cookie))) {
            socket.close(1008, 'invalid token');
            return;
        }
        events.attach(socket);
    });
});

// Deploy automation: IMPORT_PATH triggers an unattended import at startup;
// skipped on reboots once a job for the same path has completed.
if (config.importPath) {
    const previous = importer.status();
    const alreadyDone = previous.job && previous.job.root === config.importPath && previous.job.status === 'done';
    if (alreadyDone) {
        console.log(`[import] ${config.importPath} déjà importé (job #${previous.job.id}) - saut de l'auto-import`);
    } else {
        console.log(`[import] auto-import of ${config.importPath} (confirm=${config.importAutoConfirm}, autoDownload=${config.importAutoDownload})`);
        importer
            .start(config.importPath, {
                autoConfirm: config.importAutoConfirm,
                autoDownload: config.importAutoDownload
            })
            .catch(error => console.error('[import] auto-import failed:', error));
    }
}

// note: a job that finds 0 series ends in 'error' (never 'done'), so a boot
// where the library mount was not ready yet simply retries next time.

// Serve the dashboard (SPA) when it has been built
if (fs.existsSync(config.dashboardDirectory)) {
    await app.register(fastifyStatic, { root: config.dashboardDirectory });
    app.setNotFoundHandler((request, reply) => {
        if (request.method === 'GET' && !request.url.startsWith('/api')) {
            return reply.sendFile('index.html');
        }
        return reply.code(404).send({ error: 'Not found' });
    });
} else {
    console.warn('[server] dashboard build not found - run the dashboard build to enable the web UI');
}

// Background health probe for the (few) native sources at startup
healthService.probeNative().catch(error => console.warn('[health] native probe failed:', error));
// rolling re-check: probes due/dead sources in the background (backoff ladder)
healthService.start();
// daily sources-pack poll: hot-applies remote overrides (domain fixes)
startPackPolling({
    dataDirectory: config.dataDirectory,
    db: database,
    onApplied: () => {
        sourceRegistry.reloadNatives();
        events.publish({ type: 'sources.updated' });
    }
});

await app.listen({ host: config.host, port: config.port });
console.log(`[server] listening on http://${config.host}:${config.port} (data: ${config.dataDirectory})`);

async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) {
        return;
    }
    shuttingDown = true;
    console.log(`[server] received ${signal}, shutting down...`);
    queue.stop();
    scheduler.stop();
    healthService.stop();
    stopPackPolling();
    jobs.cancelAll();
    covers.abort();
    events.close();
    await app.close();
    cacheStore.dispose();
    // solved-session pages + Chromium: teardown is ours, not puppeteer's.
    // The database closes LAST: pool/browser teardown and the last-resort
    // process handlers still write Activity rows through it.
    const { closeBrowser, getConnectorPool } = await import('@tanko/core');
    await getConnectorPool()?.dispose();
    await closeBrowser().catch(() => undefined);
    database.close();
    process.exit(0);
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
        void shutdown(signal);
    });
}

declare module 'fastify' {
    interface FastifyInstance {
        healthService: SourceHealthService;
        globalSearch: GlobalSearchService;
    }
}

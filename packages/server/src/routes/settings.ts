import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { DiscoverySettings, ProxySettingsDto } from '@tanko/shared';
import type { FastifyInstance } from 'fastify';
import type { Database } from '../db.js';
import type { DownloadQueue, QueueSettings } from '../downloader/queue.js';
import { parseLanguageList } from '../languages.js';
import type { CoverService } from '../library/covers.js';
import { applyProxy, parseProxyUrl, testProxy } from '../util/proxy.js';

const QUEUE_SETTINGS_KEY = 'queue-settings';
const GLOBAL_SOURCES_KEY = 'global-search-source-ids';
const LANGUAGES_KEY = 'preferred-languages';
const UI_LANGUAGE_KEY = 'ui-language';
const INCOMPLETE_DETECTION_KEY = 'incomplete-detection';
const STALLED_DETECTION_KEY = 'stalled-detection';
const AUTO_MIGRATE_EXACT_KEY = 'auto-migrate-exact';
const HIDE_ADULT_SOURCES_KEY = 'hide-adult-sources';
export const PROXY_KEY = 'proxy';

const DISCOVERY_FLAGS = [
    { field: 'showLatestChapters', key: 'show-latest-chapters', defaultValue: true },
    { field: 'showNewSeries', key: 'show-new-series', defaultValue: true }
] as const;

const BOOLEAN_FLAGS = [
    ...DISCOVERY_FLAGS,
    { field: 'incompleteSourceDetection', key: INCOMPLETE_DETECTION_KEY },
    { field: 'stalledSourceDetection', key: STALLED_DETECTION_KEY },
    { field: 'autoMigrateExactMatch', key: AUTO_MIGRATE_EXACT_KEY },
    { field: 'hideAdultSources', key: HIDE_ADULT_SOURCES_KEY }
] as const;

export type UiLanguage = 'en' | 'fr';

/** Read a JSON value from the KV store, falling back when missing or corrupt. */
function readJsonSetting<T>(db: Database, key: string, fallback: T): T {
    try {
        const raw = db.kvGet(key);
        return raw === undefined ? fallback : (JSON.parse(raw) as T);
    } catch {
        return fallback;
    }
}

function readBooleanFlags<Field extends string>(db: Database, flags: readonly { field: Field; key: string; defaultValue?: boolean }[]): Record<Field, boolean> {
    return Object.fromEntries(flags.map(({ field, key, defaultValue = false }) => [field, readJsonSetting(db, key, defaultValue)])) as Record<Field, boolean>;
}

export function discoverySettings(db: Database): DiscoverySettings {
    return readBooleanFlags(db, DISCOVERY_FLAGS);
}

/** Queue settings persisted in the KV store. Legacy installs (single global
 * concurrency cap) may still carry an old "concurrency" value, hence the extra field. */
export type PersistedQueueSettings = Partial<QueueSettings> & { concurrency?: number };

/** Load persisted queue settings (merged over the built-in defaults at startup). */
export function loadPersistedQueueSettings(db: Database): PersistedQueueSettings {
    return readJsonSetting<PersistedQueueSettings>(db, QUEUE_SETTINGS_KEY, {});
}

/** Persist queue settings in the KV store (read back at startup). */
export function persistQueueSettings(db: Database, settings: QueueSettings): void {
    db.kvSet(QUEUE_SETTINGS_KEY, JSON.stringify(settings));
}

/** Preferred chapter/source languages (ISO codes); empty = no filter (all).
 *  Defaults to English until the user picks otherwise; the dashboard always
 *  saves an explicit list (possibly empty), so the default only applies to
 *  installs that never touched the setting. Persisted in the KV store. */
export function createLanguagePreference(db: Database): () => string[] {
    return () => readJsonSetting<string[]>(db, LANGUAGES_KEY, ['en']);
}

export function globalSearchSourceIds(db: Database): string[] {
    return readJsonSetting<string[]>(db, GLOBAL_SOURCES_KEY, []);
}

function boolPref(db: Database, key: string): () => boolean {
    return () => readJsonSetting<boolean>(db, key, false);
}

/** Opt-in starved-source detection: after a check, entries carrying very few
 *  chapters get searched on the other sources and a migration suggestion is
 *  stored when one of them offers far more chapters. */
export const createIncompleteDetectionPref = (db: Database): (() => boolean) => boolPref(db, INCOMPLETE_DETECTION_KEY);

/** Opt-in stalled-source detection: series with no new chapter for
 *  abnormally long given their own release rhythm get searched on the other
 *  sources; a migration suggestion is stored when one of them carries more
 *  chapters. */
export const createStalledDetectionPref = (db: Database): (() => boolean) => boolPref(db, STALLED_DETECTION_KEY);

/** Opt-in auto-migration: migration suggestions whose title match is exact
 *  (score ~1) are applied immediately without user confirmation. */
export const createAutoMigrateExactPref = (db: Database): (() => boolean) => boolPref(db, AUTO_MIGRATE_EXACT_KEY);

/** Opt-in: hide adult sources (tags 'hentai'/'porn'/'adult') from the source
 *  list, global search, failover and import matching. */
export const createHideAdultSourcesPref = (db: Database): (() => boolean) => boolPref(db, HIDE_ADULT_SOURCES_KEY);

/** Dashboard interface language; English until the user picks otherwise. */
export function readUiLanguage(db: Database): UiLanguage {
    return db.kvGet(UI_LANGUAGE_KEY) === 'fr' ? 'fr' : 'en';
}

/** Outbound proxy applied to every request the server makes (sources, cover
 *  fetching, webhooks, pack update). Applied through applyProxy() so a saved
 *  setting takes effect without a restart. */
export function readProxySettings(db: Database): ProxySettingsDto {
    const stored = readJsonSetting<Partial<ProxySettingsDto>>(db, PROXY_KEY, {});
    return { enabled: stored.enabled === true, url: typeof stored.url === 'string' ? stored.url : '' };
}

function proxyCredentials(url: string): { redacted: string; hasAuth: boolean } {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return { redacted: url, hasAuth: false };
    }
    const hasAuth = Boolean(parsed.username || parsed.password);
    if (!hasAuth) {
        return { redacted: url, hasAuth };
    }
    parsed.username = '***';
    parsed.password = '';
    return { redacted: parsed.href, hasAuth };
}

function publicProxySettings(db: Database): ProxySettingsDto & { hasAuth: boolean } {
    const settings = readProxySettings(db);
    const { redacted, hasAuth } = proxyCredentials(settings.url);
    return { enabled: settings.enabled, url: redacted, hasAuth };
}

const QUEUE_BOUNDS = {
    parallelSources: { min: 1, max: 16 },
    concurrencyPerSource: { min: 1, max: 32 },
    throttleMs: { min: 0, max: 60_000 }
} as const;

/** Disk usage moves slowly and the walk is expensive (tens of thousands of
 *  CBZ) - serve the last result for a minute instead of walking repeatedly. */
const SIZE_CACHE_TTL_MS = 60 * 1000;
const STAT_CONCURRENCY = 24;
let sizeCache: { directory: string; bytes: number; at: number } | null = null;
const sizeInflight = new Map<string, Promise<number>>();

export async function directorySize(directory: string): Promise<number> {
    // keyed by directory: the data directory can be retargeted at runtime
    if (sizeCache && sizeCache.directory === directory && Date.now() - sizeCache.at < SIZE_CACHE_TTL_MS) {
        return sizeCache.bytes;
    }
    const existing = sizeInflight.get(directory);
    if (existing) {
        return existing;
    }
    const compute = (async () => {
        let total = 0;
        const dirs = [directory];
        const files: string[] = [];
        while (dirs.length > 0) {
            const dir = dirs.pop() as string;
            let entries: fs.Dirent[];
            try {
                entries = await fsp.readdir(dir, { withFileTypes: true });
            } catch {
                continue;
            }
            for (const entry of entries) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    dirs.push(full);
                } else if (entry.isFile()) {
                    files.push(full);
                }
            }
        }
        let cursor = 0;
        const worker = async () => {
            while (cursor < files.length) {
                const full = files[cursor++];
                try {
                    total += (await fsp.stat(full)).size;
                } catch {
                    /* skip unreadable files */
                }
            }
        };
        await Promise.all(Array.from({ length: Math.min(STAT_CONCURRENCY, files.length) }, worker));
        sizeCache = { directory, bytes: total, at: Date.now() };
        return total;
    })().finally(() => {
        if (sizeInflight.get(directory) === compute) {
            sizeInflight.delete(directory);
        }
    });
    sizeInflight.set(directory, compute);
    return compute;
}

export function registerSettingsRoutes(app: FastifyInstance, queue: DownloadQueue, db: Database, covers?: CoverService, onDiscoveryChange?: () => void): void {
    const getLanguages = createLanguagePreference(db);

    app.post('/api/settings/setup/complete', async () => {
        db.completeSetup();
        return { ok: true };
    });

    app.get('/api/settings', async (_request, reply) => {
        reply.header('Cache-Control', 'no-store');
        const settings = queue.getSettings();
        return {
            queue: settings,
            diskUsedBytes: await directorySize(settings.dataDirectory),
            globalSearchSourceIds: globalSearchSourceIds(db),
            preferredLanguages: getLanguages(),
            uiLanguage: readUiLanguage(db),
            useFirstChapterCovers: covers?.isEnabled() ?? false,
            proxy: publicProxySettings(db),
            ...readBooleanFlags(db, BOOLEAN_FLAGS)
        };
    });

    /** Probe a proxy without saving it (or the active one when `url` is omitted). */
    app.post<{ Body: { url?: string } }>('/api/settings/proxy/test', async request => {
        return testProxy(typeof request.body?.url === 'string' ? request.body.url : undefined);
    });

    app.patch<{
        Body: Partial<QueueSettings & DiscoverySettings> & {
            preferredLanguages?: string[] | string;
            globalSearchSourceIds?: string[];
            uiLanguage?: string;
            useFirstChapterCovers?: boolean;
            incompleteSourceDetection?: boolean;
            stalledSourceDetection?: boolean;
            autoMigrateExactMatch?: boolean;
            hideAdultSources?: boolean;
            proxy?: Partial<ProxySettingsDto>;
        };
    }>('/api/settings', async (request, reply) => {
        const body = request.body;
        if (!body || typeof body !== 'object') {
            return reply.code(400).send({ error: 'Body must be an object' });
        }
        if (body.chapterFormat !== undefined && body.chapterFormat !== 'img' && body.chapterFormat !== 'cbz') {
            return reply.code(400).send({ error: 'chapterFormat must be "img" or "cbz"' });
        }
        if (body.uiLanguage !== undefined && body.uiLanguage !== 'en' && body.uiLanguage !== 'fr') {
            return reply.code(400).send({ error: 'uiLanguage must be "en" or "fr"' });
        }
        if (
            body.historyRetentionDays !== undefined &&
            (typeof body.historyRetentionDays !== 'number' || !Number.isFinite(body.historyRetentionDays) || body.historyRetentionDays < 0)
        ) {
            return reply.code(400).send({ error: 'historyRetentionDays must be a number of days (0 keeps everything)' });
        }
        if (body.useFirstChapterCovers !== undefined && typeof body.useFirstChapterCovers !== 'boolean') {
            return reply.code(400).send({ error: 'useFirstChapterCovers must be a boolean' });
        }
        for (const [field, { min, max }] of Object.entries(QUEUE_BOUNDS)) {
            const value = body[field as keyof typeof QUEUE_BOUNDS];
            if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)) {
                return reply.code(400).send({ error: `${field} must be an integer between ${min} and ${max}` });
            }
        }
        for (const { field } of BOOLEAN_FLAGS) {
            if (body[field] !== undefined && typeof body[field] !== 'boolean') {
                return reply.code(400).send({ error: `${field} must be a boolean` });
            }
        }
        if (body.proxy !== undefined) {
            if (typeof body.proxy !== 'object' || body.proxy === null) {
                return reply.code(400).send({ error: 'proxy must be an object' });
            }
            if (body.proxy.enabled !== undefined && typeof body.proxy.enabled !== 'boolean') {
                return reply.code(400).send({ error: 'proxy.enabled must be a boolean' });
            }
            if (body.proxy.url !== undefined && typeof body.proxy.url !== 'string') {
                return reply.code(400).send({ error: 'proxy.url must be a string' });
            }
            const current = readProxySettings(db);
            const requestedUrl = body.proxy.url === undefined ? current.url : body.proxy.url.trim();
            const effectiveUrl = requestedUrl === proxyCredentials(current.url).redacted ? current.url : requestedUrl;
            if (body.proxy.enabled ?? current.enabled) {
                try {
                    parseProxyUrl(effectiveUrl);
                } catch (error) {
                    return reply.code(400).send({ error: (error as Error).message });
                }
            }
        }
        const ids = body.globalSearchSourceIds;
        if (ids !== undefined && (!Array.isArray(ids) || ids.length > 5000 || ids.some(id => typeof id !== 'string' || !id.trim() || id.length > 256))) {
            return reply.code(400).send({ error: 'globalSearchSourceIds must be an array of source identifiers' });
        }
        if (body.dataDirectory !== undefined) {
            if (typeof body.dataDirectory !== 'string' || !body.dataDirectory.trim()) {
                return reply.code(400).send({ error: 'dataDirectory must be a non-empty path' });
            }
            try {
                const directory = path.resolve(body.dataDirectory.trim());
                fs.mkdirSync(directory, { recursive: true });
                fs.accessSync(directory, fs.constants.W_OK | fs.constants.X_OK);
            } catch (error) {
                return reply.code(400).send({ error: `Cannot create/use directory: ${(error as Error).message}` });
            }
        }
        if (ids !== undefined) db.kvSet(GLOBAL_SOURCES_KEY, JSON.stringify([...new Set(ids.map(id => id.trim()))]));
        if (body.preferredLanguages !== undefined) {
            const raw = Array.isArray(body.preferredLanguages) ? body.preferredLanguages.join(',') : String(body.preferredLanguages);
            db.kvSet(LANGUAGES_KEY, JSON.stringify(parseLanguageList(raw)));
        }
        if (body.uiLanguage !== undefined) {
            db.kvSet(UI_LANGUAGE_KEY, body.uiLanguage);
        }
        for (const { field, key } of BOOLEAN_FLAGS) {
            if (body[field] !== undefined) {
                db.kvSet(key, JSON.stringify(body[field]));
            }
        }
        if (
            ids !== undefined ||
            body.preferredLanguages !== undefined ||
            body.hideAdultSources !== undefined ||
            DISCOVERY_FLAGS.some(({ field }) => body[field] !== undefined)
        )
            onDiscoveryChange?.();
        if (body.useFirstChapterCovers !== undefined && covers) {
            const previous = covers.isEnabled();
            covers.setEnabled(body.useFirstChapterCovers);
            if (body.useFirstChapterCovers && !previous) {
                covers.regenerate(); // builds the cache in the background
            } else if (!body.useFirstChapterCovers && previous) {
                covers.clear();
            }
        }
        if (body.proxy !== undefined) {
            const current = readProxySettings(db);
            const requestedUrl = body.proxy.url === undefined ? current.url : body.proxy.url.trim();
            const effectiveUrl = requestedUrl === proxyCredentials(current.url).redacted ? current.url : requestedUrl;
            const merged: ProxySettingsDto = { enabled: body.proxy.enabled ?? current.enabled, url: effectiveUrl };
            // apply first: a failing runtime must not leave a bad URL in SQLite
            await applyProxy(merged);
            db.kvSet(PROXY_KEY, JSON.stringify(merged));
        }
        const settings = queue.updateSettings(body);
        persistQueueSettings(db, settings);
        reply.header('Cache-Control', 'no-store');
        return {
            queue: settings,
            globalSearchSourceIds: globalSearchSourceIds(db),
            preferredLanguages: getLanguages(),
            uiLanguage: readUiLanguage(db),
            useFirstChapterCovers: covers?.isEnabled() ?? false,
            proxy: publicProxySettings(db),
            ...readBooleanFlags(db, BOOLEAN_FLAGS)
        };
    });
}

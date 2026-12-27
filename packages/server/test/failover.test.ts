import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Database } from '../src/db.js';
import type { SourceInfo } from '../src/import/service.js';
import { FailoverService } from '../src/library/failover.js';
import { LibraryStore } from '../src/library/store.js';

let tmpDir: string;
let database: Database;
let store: LibraryStore;
let detectionEnabled = false;

/** Adapter factory: chapters numbered 1..count in English, one working page. */
const adapterWith = (count: number, title: string) => ({
    label: title,
    searchMangas: async () => [{ id: 'm1', title }],
    getChapters: async () => Array.from({ length: count }, (_, index) => ({ id: `c${index + 1}`, title: `Chapter ${index + 1}`, language: 'en' })),
    getPages: async () => ['https://img.example/p1.jpg']
});

const adapters: Record<string, ReturnType<typeof adapterWith>> = {
    current: adapterWith(8, 'Starved Series'),
    richer: adapterWith(120, 'Starved Series'),
    poorer: adapterWith(3, 'Starved Series'),
    stranger: adapterWith(90, 'Starved Series - Official')
};

const sourceInfos: SourceInfo[] = [
    { id: 'current', label: 'Current', tags: ['English'], kind: 'native' },
    { id: 'richer', label: 'Richer', tags: ['English'], kind: 'native' },
    { id: 'poorer', label: 'Poorer', tags: ['English'], kind: 'native' },
    { id: 'stranger', label: 'Stranger', tags: ['English'], kind: 'legacy' }
];

const registry = {
    get: async (id: string) => adapters[id],
    list: async () => []
};

let failover: FailoverService;
let entryId = 0;

beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'haku-failover-'));
    database = new Database(tmpDir);
    store = new LibraryStore({
        db: database,
        registry: registry as never,
        queueSettings: {
            dataDirectory: path.join(tmpDir, 'downloads'),
            directoryLayout: 'source',
            chapterFormat: 'cbz',
            parallelSources: 1,
            concurrencyPerSource: 1,
            throttleMs: 0
        }
    });
    failover = new FailoverService({
        registry: registry as never,
        store,
        listSources: async () => sourceInfos,
        getPreferredLanguages: () => ['en'],
        isDetectionEnabled: () => detectionEnabled
    });
    const { entry } = await store.addEntry({ sourceId: 'current', mangaId: 'm1', title: 'Starved Series', backlog: 'ignore' });
    entryId = entry.id;
});

afterAll(() => {
    database.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('manual source picker (listAlternatives)', () => {
    it('lists one candidate per source, sorted by chapter count', async () => {
        const alternatives = await failover.listAlternatives({ id: entryId, sourceId: 'current', title: 'Starved Series' });
        // the current source is excluded; one row per remaining source
        expect(alternatives.map(a => a.sourceId)).toEqual(['richer', 'stranger', 'poorer']);
        expect(alternatives[0].chapterCount).toBe(120);
        expect(alternatives[0].score ?? 0).toBeGreaterThan(0.9);
    });

    it('goes deeper when a perfect match carries no preferred-language chapters', async () => {
        // wave 1 must be full of natives so the crawl early-exits on the decoy
        // (MangaDex-like: perfect title, foreign-language rips only); the
        // rescue aggregator (legacy, preferred-language chapters) can then
        // only be reached by round 2's exclusion set - the exact scenario
        // the rounds exist for
        let rescueSearches = 0;
        const localAdapters: Record<string, unknown> = {
            decoy: {
                searchMangas: async () => [{ id: 'd1', title: 'Starved Series' }],
                getChapters: async () => [{ id: 'c1', title: 'Ch.1', language: 'pl' }]
            },
            rescue: {
                searchMangas: async () => {
                    rescueSearches++;
                    return [{ id: 'r1', title: 'Starved Series' }];
                },
                getChapters: async () => Array.from({ length: 9 }, (_, index) => ({ id: `r${index}`, title: `Ch.${index + 1}`, language: 'en' }))
            }
        };
        const listSources = async (): Promise<SourceInfo[]> => [
            { id: 'decoy', label: 'Decoy', tags: ['English'], kind: 'native' },
            ...Array.from({ length: 24 }, (_, index): SourceInfo => ({ id: `filler${index}`, label: `Filler ${index}`, tags: ['English'], kind: 'native' })),
            { id: 'rescue', label: 'Rescue', tags: ['English'], kind: 'legacy' }
        ];
        const localFailover = new FailoverService({
            registry: { get: async (id: string) => localAdapters[id] ?? { searchMangas: async () => [] } } as never,
            store,
            listSources,
            getPreferredLanguages: () => ['en']
        });
        const alternatives = await localFailover.listAlternatives({ id: entryId, sourceId: 'current', title: 'Starved Series' });
        expect(alternatives.map(a => a.sourceId)).toEqual(['rescue']);
        expect(alternatives[0].chapterCount).toBe(9);
        expect(rescueSearches).toBe(1); // searched in round 2 only, never re-crawled
    });
});

describe('opt-in starved-source detection (suggestIfIncomplete)', () => {
    it('does nothing while the setting is off', async () => {
        detectionEnabled = false;
        expect(await failover.suggestIfIncomplete({ id: entryId, sourceId: 'current', title: 'Starved Series' }, 8)).toBe('skipped');
        expect(store.getEntry(entryId)?.migrationSuggestion).toBeUndefined();
    });

    it('suggests a source with at least twice the chapters when enabled', async () => {
        detectionEnabled = true;
        expect(await failover.suggestIfIncomplete({ id: entryId, sourceId: 'current', title: 'Starved Series' }, 8)).toBe('suggested');
        const suggestion = store.getEntry(entryId)?.migrationSuggestion;
        expect(suggestion?.sourceId).toBe('richer');
        expect(suggestion?.chapterCount ?? 0).toBeGreaterThanOrEqual(16);
    });

    it('skips entries that already have a pending suggestion', async () => {
        expect(await failover.suggestIfIncomplete({ id: entryId, sourceId: 'current', title: 'Starved Series' }, 8)).toBe('skipped');
    });

    it('skips entries with more chapters than the threshold', async () => {
        store.setMigrationSuggestion(entryId, null);
        expect(await failover.suggestIfIncomplete({ id: entryId, sourceId: 'current', title: 'Starved Series' }, 42)).toBe('skipped');
        expect(store.getEntry(entryId)?.migrationSuggestion).toBeUndefined();
    });

    it('does not re-suggest a target the user dismissed (a different source is fine)', async () => {
        store.setMigrationSuggestion(entryId, null);
        // the user rejected the richer source: only that exact target is barred
        store.dismissMigrationSuggestion(entryId, { sourceId: 'richer', sourceLabel: 'Richer', mangaId: 'm1', mangaTitle: 'Starved Series', score: 1 });
        expect(await failover.suggestIfIncomplete({ id: entryId, sourceId: 'current', title: 'Starved Series' }, 8)).toBe('suggested');
        expect(store.getEntry(entryId)?.migrationSuggestion?.sourceId).toBe('stranger');
    });
});

describe('opt-in stalled-source detection (suggestIfStalled)', () => {
    let stalledEnabled = false;
    let stalledFailover: FailoverService;
    let stalledId = 0;

    beforeAll(async () => {
        // own adapters: a long series stalled at ch. 150, alternatives at
        // 152 (enough), 151 (one short) and 12 (way behind)
        const adapters: Record<string, unknown> = {
            current: adapterWith(150, 'Stalled Series'),
            ahead: adapterWith(152, 'Stalled Series'),
            barely: adapterWith(151, 'Stalled Series'),
            poorer: adapterWith(12, 'Stalled Series')
        };
        stalledFailover = new FailoverService({
            registry: { get: async (id: string) => adapters[id], list: async () => [] } as never,
            store,
            listSources: async () => [
                { id: 'current', label: 'Current', tags: ['English'], kind: 'native' },
                { id: 'ahead', label: 'Ahead', tags: ['English'], kind: 'native' },
                { id: 'barely', label: 'Barely', tags: ['English'], kind: 'native' },
                { id: 'poorer', label: 'Poorer', tags: ['English'], kind: 'native' }
            ],
            getPreferredLanguages: () => ['en'],
            isStalledDetectionEnabled: () => stalledEnabled
        });
        const { entry } = await store.addEntry({ sourceId: 'current', mangaId: 'sm', title: 'Stalled Series', backlog: 'ignore' });
        stalledId = entry.id;
    });

    it("returns 'skipped' and stores nothing while the setting is off", async () => {
        expect(await stalledFailover.suggestIfStalled({ id: stalledId, sourceId: 'current', title: 'Stalled Series' }, 150)).toBe('skipped');
        expect(store.getEntry(stalledId)?.migrationSuggestion).toBeUndefined();
    });

    it('suggests a source with at least two more chapters - not twice as many', async () => {
        stalledEnabled = true;
        expect(await stalledFailover.suggestIfStalled({ id: stalledId, sourceId: 'current', title: 'Stalled Series' }, 150)).toBe('suggested');
        const suggestion = store.getEntry(stalledId)?.migrationSuggestion;
        expect(suggestion?.sourceId).toBe('ahead'); // 152 = 150 + 2; the starved 2× rule would demand 300
        expect(suggestion?.chapterCount).toBe(152);
    });

    it('never migrates by itself: the entry stays on its current source', () => {
        const entry = store.getEntry(stalledId);
        expect(entry?.sourceId).toBe('current');
        expect(entry?.canRollbackMigration).toBe(false);
    });

    it("returns 'skipped' while a suggestion is pending", async () => {
        expect(await stalledFailover.suggestIfStalled({ id: stalledId, sourceId: 'current', title: 'Stalled Series' }, 150)).toBe('skipped');
    });

    it("returns 'miss' when the best source is only one chapter ahead", async () => {
        store.setMigrationSuggestion(stalledId, null);
        // the user rejected the only source with ≥ +2 chapters…
        store.dismissMigrationSuggestion(stalledId, { sourceId: 'ahead', sourceLabel: 'Ahead', mangaId: 'm1', mangaTitle: 'Stalled Series', score: 1 });
        // …leaving barely (151 = 150 + 1): a real probe, but not enough chapters
        expect(await stalledFailover.suggestIfStalled({ id: stalledId, sourceId: 'current', title: 'Stalled Series' }, 150)).toBe('miss');
        expect(store.getEntry(stalledId)?.migrationSuggestion).toBeUndefined();
    });
});

describe('search aliases (manual / AniList names)', () => {
    it('searches every alias until a source answers and scores against the best matching name', async () => {
        const queries: string[] = [];
        const adapters: Record<string, unknown> = {
            current: adapterWith(5, 'Aliased Series'),
            renamed: {
                // answers only when searched by the alias (the current title misses)
                searchMangas: async (query: string) => {
                    queries.push(query);
                    return query === 'Other Name' ? [{ id: 'x1', title: 'Other Name' }] : [];
                },
                getChapters: async () => Array.from({ length: 30 }, (_, index) => ({ id: `x${index + 1}`, title: `Ch.${index + 1}`, language: 'en' }))
            }
        };
        const aliasFailover = new FailoverService({
            registry: { get: async (id: string) => adapters[id], list: async () => [] } as never,
            store,
            listSources: async () => [
                { id: 'current', label: 'Current', tags: ['English'], kind: 'native' },
                { id: 'renamed', label: 'Renamed', tags: ['English'], kind: 'native' }
            ],
            getPreferredLanguages: () => ['en']
        });
        const { entry } = await store.addEntry({ sourceId: 'current', mangaId: 'am', title: 'Aliased Series', backlog: 'ignore' });
        store.setAliases(entry.id, ['Other Name']);
        const alternatives = await aliasFailover.listAlternatives({ id: entry.id, sourceId: 'current', title: 'Aliased Series' });
        // both names were tried per source; the alias is what found it
        expect(queries).toEqual(['Aliased Series', 'Other Name']);
        expect(alternatives.map(a => a.sourceId)).toEqual(['renamed']);
        // listed under the alias exactly: a perfect best-name match even
        // though the current title shares nothing with it
        expect(alternatives[0].score).toBe(1);
    });
});

describe('opt-in auto-migration on exact matches (autoMigrateExactMatch)', () => {
    let autoExactEnabled = false;
    let autoFailover: FailoverService;
    let autoId = 0;
    const afterMigrate = vi.fn();

    beforeAll(async () => {
        autoFailover = new FailoverService({
            registry: {
                get: async (id: string) => ({
                    ...adapters[id],
                    searchMangas: async () => [{ id: 'ax', title: adapters[id].label }]
                })
            } as never,
            store,
            listSources: async () => sourceInfos,
            getPreferredLanguages: () => ['en'],
            isDetectionEnabled: () => true,
            isAutoMigrateExactEnabled: () => autoExactEnabled,
            afterMigrate
        });
        const { entry } = await store.addEntry({ sourceId: 'current', mangaId: 'ax', title: 'Starved Series', backlog: 'ignore' });
        autoId = entry.id;
    });

    it('stores a suggestion, never migrates, while the setting is off - even on an exact match', async () => {
        afterMigrate.mockClear();
        expect(await autoFailover.suggestIfIncomplete({ id: autoId, sourceId: 'current', title: 'Starved Series' }, 8)).toBe('suggested');
        const entry = store.getEntry(autoId);
        expect(entry?.migrationSuggestion?.sourceId).toBe('richer'); // score 1
        expect(entry?.sourceId).toBe('current');
        expect(afterMigrate).not.toHaveBeenCalled();
    });

    it('keeps the manual better-source scan suggestion-only even with automatic migration enabled', async () => {
        store.setMigrationSuggestion(autoId, null);
        autoExactEnabled = true;
        const entry = store.getEntry(autoId)!;
        expect(await autoFailover.suggestIfIncomplete(entry, 8, { manual: true })).toBe('suggested');
        expect(store.getEntry(autoId)?.sourceId).toBe('current');
        expect(store.getEntry(autoId)?.migrationSuggestion?.sourceId).toBe('richer');
        expect(await autoFailover.maybeMigrate(entry)).toBe('none');
    });

    it('migrates immediately on an exact match once enabled', async () => {
        store.setMigrationSuggestion(autoId, null);
        autoExactEnabled = true;
        afterMigrate.mockClear();
        expect(await autoFailover.suggestIfIncomplete({ id: autoId, sourceId: 'current', title: 'Starved Series' }, 8)).toBe('migrated');
        const entry = store.getEntry(autoId);
        expect(entry?.sourceId).toBe('richer');
        expect(entry?.migrationSuggestion).toBeUndefined();
        expect(entry?.canRollbackMigration).toBe(true); // undo stays available
        expect(afterMigrate).toHaveBeenCalledWith(autoId);
    });

    it('still only suggests when the best match is not exact (score < 100 %)', async () => {
        // the entry now lives on 'richer'; the only alternative with ≥ 2×
        // chapters is 'stranger' ("Starved Series - Official", score < 1)
        afterMigrate.mockClear();
        expect(await autoFailover.suggestIfIncomplete({ id: autoId, sourceId: 'richer', title: 'Starved Series' }, 8)).toBe('suggested');
        const entry = store.getEntry(autoId);
        expect(entry?.sourceId).toBe('richer');
        expect(entry?.migrationSuggestion?.sourceId).toBe('stranger');
        expect(afterMigrate).not.toHaveBeenCalled();
    });

    it('does not auto-migrate while another probe holds the entry', async () => {
        const localAfterMigrate = vi.fn();
        const local = new FailoverService({
            registry: registry as never,
            store,
            listSources: async () => sourceInfos,
            getPreferredLanguages: () => ['en'],
            isDetectionEnabled: () => true,
            isAutoMigrateExactEnabled: () => true,
            afterMigrate: localAfterMigrate
        });
        const { entry } = await store.addEntry({ sourceId: 'current', mangaId: 'lock-1', title: 'Starved Series', backlog: 'ignore' });
        expect(local.tryBeginProbe(entry.id)).toBe(true);

        expect(await local.suggestIfIncomplete({ id: entry.id, sourceId: 'current', title: 'Starved Series' }, 8)).toBe('miss');
        expect(store.getEntry(entry.id)?.sourceId).toBe('current');
        expect(store.getEntry(entry.id)?.migrationSuggestion).toBeUndefined();
        expect(localAfterMigrate).not.toHaveBeenCalled();
    });
});

describe('minimum match score (weak lookalikes)', () => {
    it('never migrates, suggests, nor even probes a candidate below the review threshold', async () => {
        let probed = 0;
        const weakAdapters: Record<string, unknown> = {
            current: adapterWith(8, 'Into the Light, Once Again'),
            lookalike: {
                // 0.38 against the entry title - the KunManga case
                searchMangas: async () => [{ id: 'w1', title: 'Bait For Returning to The Cage' }],
                getChapters: async () => {
                    probed++;
                    return Array.from({ length: 100 }, (_, index) => ({ id: `w${index + 1}`, title: `Ch.${index + 1}`, language: 'en' }));
                }
            }
        };
        const weakFailover = new FailoverService({
            registry: { get: async (id: string) => weakAdapters[id] } as never,
            store,
            listSources: async () => [
                { id: 'current', label: 'Current', tags: ['English'], kind: 'native' },
                { id: 'lookalike', label: 'Lookalike', tags: ['English'], kind: 'native' }
            ],
            getPreferredLanguages: () => ['en'],
            isDetectionEnabled: () => true
        });
        const { entry } = await store.addEntry({ sourceId: 'current', mangaId: 'wm', title: 'Into the Light, Once Again', backlog: 'ignore' });
        // outage flow: the weak title is skipped before any chapter/page probe
        expect(await weakFailover.maybeMigrate({ id: entry.id, sourceId: 'current', title: entry.title })).toBe('none');
        expect(probed).toBe(0);
        // detection flow: the chapter count never makes up for the weak title
        expect(await weakFailover.suggestIfIncomplete({ id: entry.id, sourceId: 'current', title: entry.title }, 8)).toBe('miss');
        expect(store.getEntry(entry.id)?.migrationSuggestion).toBeUndefined();
    });
});

describe('outage failover (maybeMigrate)', () => {
    it.each([
        ['The Return of the Legendary Hero Season 1', 'The Return of the Legendary Hero Season 2'],
        ['The Return of the Legendary Hero Part 1', 'The Return of the Legendary Hero Part 2'],
        ['The Return of the Legendary Hero Vol. 1', 'The Return of the Legendary Hero Vol. 2'],
        ['Starved Series', 'Series Starved']
    ])('requires confirmation for %s → %s', async (title, other) => {
        const { entry } = await store.addEntry({ sourceId: 'current', mangaId: other, title, backlog: 'ignore' });
        const local = new FailoverService({
            registry: { get: async () => adapterWith(100, other) } as never,
            store,
            listSources: async () => [sourceInfos[1]],
            getPreferredLanguages: () => ['en'],
            isAutoMigrateExactEnabled: () => true
        });
        expect(await local.maybeMigrate(entry)).toBe('suggested');
        expect(store.getEntry(entry.id)?.sourceId).toBe('current');
    });

    it('never applies a regression in chapter coverage, even with an exact title', async () => {
        const { entry } = await store.addEntry({ sourceId: 'current', mangaId: 'short', title: 'Starved Series', backlog: 'ignore' });
        const local = new FailoverService({
            registry: registry as never,
            store,
            listSources: async () => [sourceInfos[2]],
            getPreferredLanguages: () => ['en'],
            isAutoMigrateExactEnabled: () => true
        });
        expect(await local.maybeMigrate(entry)).toBe('suggested');
        expect(store.getEntry(entry.id)?.migrationSuggestion?.chapterCount).toBe(3);
    });

    it('stores the probed chapter count on the suggestion - never “0 chapters”', async () => {
        const { entry } = await store.addEntry({ sourceId: 'current', mangaId: 'om', title: 'Starved Series', backlog: 'ignore' });
        expect(await failover.maybeMigrate({ id: entry.id, sourceId: 'current', title: entry.title }, false)).toBe('suggested');
        const suggestion = store.getEntry(entry.id)?.migrationSuggestion;
        expect(suggestion?.sourceId).toBe('richer');
        expect(suggestion?.chapterCount).toBe(120);
    });

    it('calls afterMigrate when the migration is applied, never when only suggested', async () => {
        const afterMigrate = vi.fn();
        const local = new FailoverService({
            registry: { get: async (id: string) => ({ ...adapters[id], searchMangas: async () => [{ id: 'af', title: 'Starved Series' }] }) } as never,
            store,
            listSources: async () => sourceInfos,
            getPreferredLanguages: () => ['en'],
            isAutoMigrateExactEnabled: () => true,
            afterMigrate
        });
        const { entry } = await store.addEntry({ sourceId: 'current', mangaId: 'af', title: 'Starved Series', backlog: 'ignore' });

        expect(await local.maybeMigrate({ id: entry.id, sourceId: 'current', title: entry.title }, false)).toBe('suggested');
        expect(afterMigrate).not.toHaveBeenCalled();

        store.setMigrationSuggestion(entry.id, null);
        expect(await local.maybeMigrate({ id: entry.id, sourceId: 'current', title: entry.title }, true)).toBe('migrated');
        expect(afterMigrate).toHaveBeenCalledWith(entry.id);
    });
});

describe('automatic target validation', () => {
    async function setup(key: string) {
        const { entry } = await store.addEntry({ sourceId: 'current', mangaId: key, title: 'Target Series', backlog: 'ignore' });
        const adapter = adapterWith(20, entry.title);
        const getChapters = vi.fn(adapter.getChapters);
        const getPages = vi.fn(async (_manga: unknown, _chapter: { title: string }) => ['page']);
        const onAutoMigrate = vi.fn();
        const onSuggestion = vi.fn();
        const settings = { auto: true, languages: ['en'] };
        const target = { sourceId: 'rescue', sourceLabel: 'Rescue', mangaId: key, mangaTitle: entry.title };
        const service = new FailoverService({
            registry: { get: async () => ({ ...adapter, getChapters, getPages, searchMangas: async () => [{ id: key, title: target.mangaTitle }] }) } as never,
            store,
            listSources: async () => [{ id: 'rescue', label: 'Rescue', kind: 'native', tags: ['English'] }],
            getPreferredLanguages: () => settings.languages,
            isAutoMigrateExactEnabled: () => settings.auto,
            isDetectionEnabled: () => true,
            isStalledDetectionEnabled: () => true,
            onAutoMigrate,
            onSuggestion
        });
        return { service, entry, settings, target, getChapters, getPages, onAutoMigrate, onSuggestion };
    }

    it('uses the single verified listing and notifies once before allowing rollback', async () => {
        const { service, entry, getChapters, getPages, onAutoMigrate, onSuggestion } = await setup('single-read');
        getChapters.mockResolvedValueOnce(await adapterWith(20, entry.title).getChapters()).mockResolvedValue([]);
        expect(await service.suggestIfStalled(entry, entry.chapterCount)).toBe('migrated');
        expect(getChapters).toHaveBeenCalledTimes(1);
        expect(getPages.mock.calls[0][1].title).toBe('Chapter 20');
        expect(store.getEntry(entry.id)).toMatchObject({ sourceId: 'rescue', chapterCount: 20 });
        expect(onAutoMigrate).toHaveBeenCalledTimes(1);
        expect(onSuggestion).not.toHaveBeenCalled();
        expect(store.rollbackMigration(entry.id)).toBe(true);
        expect(store.getEntry(entry.id)).toMatchObject({ sourceId: 'current', chapterCount: 8 });
    });

    it('checks a failed chapter instead of the first chapter', async () => {
        const { service, entry, getPages } = await setup('failed-chapter');
        store.markChapter(entry.id, 'c5', 'failed');
        expect(await service.maybeMigrate(entry)).toBe('migrated');
        expect(getPages.mock.calls[0][1].title).toBe('Chapter 5');
    });

    it('rejects broken pages during incomplete-source detection', async () => {
        const { service, entry, getPages, onAutoMigrate } = await setup('broken-pages');
        getPages.mockResolvedValue([]);
        expect(await service.suggestIfIncomplete(entry, entry.chapterCount)).toBe('miss');
        expect(getPages).toHaveBeenCalledTimes(1);
        expect(onAutoMigrate).not.toHaveBeenCalled();
        expect(store.getEntry(entry.id)?.canRollbackMigration).toBe(false);
    });

    it('does not reapply a refused source on failure', async () => {
        const { service, entry, target, getPages } = await setup('refused');
        store.dismissMigrationSuggestion(entry.id, target);
        expect(await service.maybeMigrate(entry)).toBe('none');
        expect(getPages).not.toHaveBeenCalled();
        expect(store.getEntry(entry.id)?.migrationSuggestion).toBeUndefined();
    });

    it.each(['auto', 'language', 'identity'])('abandons the switch when %s changes during validation', async change => {
        const { service, entry, getPages, settings } = await setup(`changed-${change}`);
        getPages.mockImplementation(async () => {
            if (change === 'auto') settings.auto = false;
            if (change === 'language') settings.languages = ['fr'];
            if (change === 'identity') database.db.prepare("UPDATE library SET manga_id = 'replaced' WHERE id = ?").run(entry.id);
            return ['page'];
        });
        expect(await service.maybeMigrate(entry)).toBe('none');
        expect(store.getEntry(entry.id)).toMatchObject({ sourceId: 'current', canRollbackMigration: false });
    });

    it('accepts a normalized alias but rejects an alias that changes the season', async () => {
        const { service, entry, target } = await setup('alias-guard');
        store.setAliases(entry.id, ['Other Name Season 2', 'Other Name']);
        target.mangaTitle = 'Other Name Season 2';
        expect(await service.maybeMigrate(entry)).toBe('suggested');
        store.setMigrationSuggestion(entry.id, null);
        target.mangaTitle = 'OTHER-NAME';
        expect(await service.maybeMigrate(entry)).toBe('migrated');
    });

    it('requires confirmation if some numbers are missing despite a larger catalog', async () => {
        const { service, entry, getChapters, onSuggestion } = await setup('gaps');
        getChapters.mockResolvedValue((await adapterWith(20, entry.title).getChapters()).filter(chapter => chapter.id !== 'c4'));
        expect(await service.maybeMigrate(entry)).toBe('suggested');
        expect(onSuggestion).toHaveBeenCalledOnce();
        expect(store.getEntry(entry.id)?.sourceId).toBe('current');
    });
});

describe('linked provenances (library_alternatives)', () => {
    it('are offered first by the picker, without crawling', async () => {
        await store.addAlternative(entryId, { sourceId: 'stranger', mangaId: 'linked-1', title: 'Starved Series - Official' });
        const alternatives = await failover.listAlternatives({ id: entryId, sourceId: 'current', title: 'Starved Series' });
        // the linked provenance leads, ahead of any crawl hit
        expect(alternatives[0]).toMatchObject({ sourceId: 'stranger', mangaId: 'linked-1' });
        // consumed by a migration to it
        await store.migrateEntry(entryId, { sourceId: 'stranger', sourceLabel: 'Stranger', mangaId: 'linked-1', mangaTitle: 'Starved Series - Official' });
        expect(store.listAlternatives(entryId)).toHaveLength(0);
    });

    it('are the failover’s first migration target when the source dies', async () => {
        const { entry } = await store.addEntry({ sourceId: 'current', mangaId: 'lm', title: 'Linked Rescue', backlog: 'ignore' });
        await store.addAlternative(entry.id, { sourceId: 'richer', mangaId: 'lm-2', title: 'Linked Rescue' });
        expect(await failover.maybeMigrate(entry)).toBe('suggested');
        expect(store.getEntry(entry.id)?.migrationSuggestion?.sourceId).toBe('richer');
        store.setMigrationSuggestion(entry.id, null);
        const enabled = new FailoverService({
            registry: registry as never,
            store,
            listSources: async () => sourceInfos,
            getPreferredLanguages: () => ['en'],
            isAutoMigrateExactEnabled: () => true
        });
        expect(await enabled.maybeMigrate(entry)).toBe('migrated');
        const migrated = store.getEntry(entry.id);
        expect(migrated?.sourceId).toBe('richer');
        expect(migrated?.mangaId).toBe('lm-2');
    });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Database } from '../src/db.js';
import { DownloadQueue } from '../src/downloader/queue.js';
import { FailoverService } from '../src/library/failover.js';
import { LibraryStore } from '../src/library/store.js';
import { registerLibraryRoutes } from '../src/routes/library.js';
import { Scheduler } from '../src/scheduler/scheduler.js';
import { EventBus } from '../src/ws.js';

const jsonResponse = (payload: unknown, ok = true, status = 200) => ({ ok, status, json: async () => payload });
const anilistMedia = (english: string | null, romaji: string | null, synonyms: string[] = []) => ({
    title: { romaji, english, native: null },
    synonyms
});

let tmpDir: string;
let database: Database;
let store: LibraryStore;
let app: ReturnType<typeof Fastify>;
let scheduler: Scheduler;
let queue: DownloadQueue;
let entryId = 0;

beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'haku-alt-readonly-'));
    database = new Database(tmpDir);
    const settings = {
        dataDirectory: path.join(tmpDir, 'downloads'),
        directoryLayout: 'source' as const,
        chapterFormat: 'cbz' as const,
        parallelSources: 1,
        concurrencyPerSource: 1,
        throttleMs: 0
    };
    const adapters = {
        s1: { label: 'Source One', searchMangas: async () => [], getChapters: async () => [] },
        s2: {
            label: 'Source Two',
            searchMangas: async (query: string) => (query === 'Other Name' ? [{ id: 'x1', title: 'Other Name' }] : []),
            getChapters: async () => Array.from({ length: 30 }, (_, index) => ({ id: `x${index + 1}`, title: `Ch.${index + 1}`, language: 'en' }))
        }
    };
    const registry = { get: async (id: string) => adapters[id as keyof typeof adapters], list: async () => [] };
    store = new LibraryStore({ db: database, registry: registry as never, queueSettings: settings });
    const events = new EventBus();
    queue = new DownloadQueue({ db: database, registry: registry as never, events, settings });
    scheduler = new Scheduler({ db: database, store, queue, events });
    const failover = new FailoverService({
        registry: registry as never,
        store,
        listSources: async () => [
            { id: 's1', label: 'Source One', tags: ['English'], kind: 'native' },
            { id: 's2', label: 'Source Two', tags: ['English'], kind: 'native' }
        ],
        getPreferredLanguages: () => ['en']
    });
    app = Fastify();
    registerLibraryRoutes(app, store, scheduler, queue, events, failover);
    await app.ready();
    const { entry } = await store.addEntry({ sourceId: 's1', mangaId: 'm1', title: 'Solo Leveling', backlog: 'ignore' });
    entryId = entry.id;
});

afterEach(() => {
    vi.unstubAllGlobals();
});

afterAll(async () => {
    scheduler.stop();
    queue.stop();
    await app.close();
    database.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('library alternatives: GET is read-only, POST may migrate aliases', () => {
    it('GET alternatives never queries AniList nor writes aliases', async () => {
        const fetchMock = vi.fn(async () =>
            jsonResponse({ data: { Page: { media: [anilistMedia('Solo Leveling', 'Na Honjaman Level Up', ['Other Name'])] } } })
        );
        vi.stubGlobal('fetch', fetchMock);
        store.setAliases(entryId, []);

        const response = await app.inject({ method: 'GET', url: `/api/library/${entryId}/alternatives` });
        expect(response.statusCode).toBe(200);
        expect(response.json().alternatives).toEqual([]);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(store.getEntry(entryId)?.aliases).toBeUndefined();
    });

    it('POST alternatives fetches AniList names, merges them and retries the crawl', async () => {
        vi.stubGlobal('fetch', async () =>
            jsonResponse({ data: { Page: { media: [anilistMedia('Solo Leveling', 'Na Honjaman Level Up', ['Other Name'])] } } })
        );
        store.setAliases(entryId, []);

        const response = await app.inject({ method: 'POST', url: `/api/library/${entryId}/alternatives` });
        expect(response.statusCode).toBe(200);
        const body = response.json();
        expect(body.alternatives.map((alternative: { sourceId: string }) => alternative.sourceId)).toEqual(['s2']);
        expect(body.autoAliases).toEqual(['Na Honjaman Level Up', 'Other Name']);
        expect(store.getEntry(entryId)?.aliases).toEqual(['Na Honjaman Level Up', 'Other Name']);
    });

    it('GET alternatives still reports the crawl result from already-stored aliases', async () => {
        store.setAliases(entryId, ['Other Name']);
        const response = await app.inject({ method: 'GET', url: `/api/library/${entryId}/alternatives` });
        expect(response.statusCode).toBe(200);
        expect(response.json().alternatives.map((alternative: { sourceId: string }) => alternative.sourceId)).toEqual(['s2']);
    });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database } from '../src/db.js';
import { DownloadQueue } from '../src/downloader/queue.js';
import { discoverySettings, readUiLanguage, registerSettingsRoutes } from '../src/routes/settings.js';
import { applyProxy } from '../src/util/proxy.js';
import { EventBus } from '../src/ws.js';

let tmpDir: string;
let database: Database;
let queue: DownloadQueue;
let app: FastifyInstance;

beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'haku-settings-'));
    database = new Database(tmpDir);
    queue = new DownloadQueue({
        db: database,
        registry: { get: async () => undefined, list: async () => [] } as never,
        events: new EventBus(),
        settings: {
            dataDirectory: path.join(tmpDir, 'downloads'),
            directoryLayout: 'source',
            chapterFormat: 'img',
            parallelSources: 1,
            concurrencyPerSource: 1,
            throttleMs: 0
        }
    });
    app = Fastify();
    registerSettingsRoutes(app, queue, database);
});

afterAll(async () => {
    await applyProxy({ enabled: false, url: '' });
    queue.stop();
    database.close();
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('discovery settings', () => {
    it('defaults to both tabs and persists independent changes', async () => {
        const get = async () => (await app.inject({ method: 'GET', url: '/api/settings' })).json();
        expect(await get()).toMatchObject({ showLatestChapters: true, showNewSeries: true });
        for (const [showLatestChapters, showNewSeries] of [
            [false, true],
            [false, false],
            [true, false],
            [true, true]
        ]) {
            const payload = { showLatestChapters, showNewSeries };
            expect((await app.inject({ method: 'PATCH', url: '/api/settings', payload })).statusCode).toBe(200);
            expect(await get()).toMatchObject(payload);
            const reopened = new Database(tmpDir);
            try {
                expect(discoverySettings(reopened)).toEqual(payload);
            } finally {
                reopened.close();
            }
        }
        expect((await app.inject({ method: 'PATCH', url: '/api/settings', payload: { showLatestChapters: 'off' } })).statusCode).toBe(400);
    });
});

describe('settings: ui language', () => {
    it('defaults to English when nothing is persisted', async () => {
        expect(readUiLanguage(database)).toBe('en');
        const response = await app.inject({ method: 'GET', url: '/api/settings' });
        expect(response.statusCode).toBe(200);
        expect(response.json().uiLanguage).toBe('en');
    });

    it('persists a valid language and serves it back', async () => {
        const response = await app.inject({ method: 'PATCH', url: '/api/settings', payload: { uiLanguage: 'fr' } });
        expect(response.statusCode).toBe(200);
        expect(response.json().uiLanguage).toBe('fr');
        expect(readUiLanguage(database)).toBe('fr');

        await app.inject({ method: 'PATCH', url: '/api/settings', payload: { uiLanguage: 'en' } });
        expect(readUiLanguage(database)).toBe('en');
    });

    it('rejects an unknown language', async () => {
        const response = await app.inject({ method: 'PATCH', url: '/api/settings', payload: { uiLanguage: 'de' } });
        expect(response.statusCode).toBe(400);
        expect(readUiLanguage(database)).toBe('en');
    });

    it('ignores corrupt persisted values (falls back to English)', async () => {
        database.kvSet('ui-language', 'klingon');
        expect(readUiLanguage(database)).toBe('en');
    });
});

describe('settings: global search selection', () => {
    it('saves a deduplicated list, rejects malformed entries and resets to all', async () => {
        const url = '/api/settings';
        const save = (globalSearchSourceIds: unknown) => app.inject({ method: 'PATCH', url, payload: { globalSearchSourceIds } });
        expect((await app.inject(url)).json().globalSearchSourceIds).toEqual([]);
        expect((await save(['a', ' b ', 'a'])).json().globalSearchSourceIds).toEqual(['a', 'b']);
        for (const invalid of ['a', null, [' '], [1], ['a'.repeat(257)]]) {
            expect((await save(invalid)).statusCode).toBe(400);
        }
        expect((await app.inject(url)).json().globalSearchSourceIds).toEqual(['a', 'b']);
        expect((await save([])).json().globalSearchSourceIds).toEqual([]);
    });
});

describe('settings: hide adult sources', () => {
    it('defaults to false and persists through PATCH', async () => {
        const before = await app.inject({ method: 'GET', url: '/api/settings' });
        expect(before.json().hideAdultSources).toBe(false);

        const on = await app.inject({ method: 'PATCH', url: '/api/settings', payload: { hideAdultSources: true } });
        expect(on.statusCode).toBe(200);
        expect(on.json().hideAdultSources).toBe(true);

        const off = await app.inject({ method: 'PATCH', url: '/api/settings', payload: { hideAdultSources: false } });
        expect(off.json().hideAdultSources).toBe(false);
    });

    it('rejects a non-boolean value', async () => {
        const response = await app.inject({ method: 'PATCH', url: '/api/settings', payload: { hideAdultSources: 'yes' } });
        expect(response.statusCode).toBe(400);
    });
});

describe('settings: bounds, proxy redaction and cache headers', () => {
    it('rejects out-of-range queue bounds with 400', async () => {
        for (const payload of [
            { parallelSources: 0 },
            { parallelSources: 17 },
            { concurrencyPerSource: 0 },
            { concurrencyPerSource: 33 },
            { throttleMs: -1 },
            { throttleMs: 60001 },
            { parallelSources: 1.5 }
        ]) {
            const response = await app.inject({ method: 'PATCH', url: '/api/settings', payload });
            expect(response.statusCode).toBe(400);
        }
        const ok = await app.inject({ method: 'PATCH', url: '/api/settings', payload: { parallelSources: 16, concurrencyPerSource: 32, throttleMs: 60000 } });
        expect(ok.statusCode).toBe(200);
    });

    it('redacts proxy credentials, exposes hasAuth and keeps the stored URL', async () => {
        const saved = await app.inject({
            method: 'PATCH',
            url: '/api/settings',
            payload: { proxy: { enabled: false, url: 'socks5h://bot:s3cret@127.0.0.1:1080' } }
        });
        expect(saved.statusCode).toBe(200);
        expect(saved.json().proxy.url).not.toContain('s3cret');
        expect(saved.json().proxy.hasAuth).toBe(true);

        const got = await app.inject({ method: 'GET', url: '/api/settings' });
        expect(got.json().proxy.url).not.toContain('bot');
        expect(got.json().proxy.hasAuth).toBe(true);

        const echoed = await app.inject({
            method: 'PATCH',
            url: '/api/settings',
            payload: { proxy: { enabled: false, url: saved.json().proxy.url } }
        });
        expect(echoed.statusCode).toBe(200);
        expect(database.kvGet('proxy')).toContain('s3cret');
        expect(got.headers['cache-control']).toBe('no-store');
        expect(saved.headers['cache-control']).toBe('no-store');
    });
});

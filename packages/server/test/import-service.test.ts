import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { JobRunner } from '../src/activity/jobs.js';
import { Database } from '../src/db.js';
import { ImportService, type SourceInfo } from '../src/import/service.js';
import { LibraryStore } from '../src/library/store.js';
import { EventBus } from '../src/ws.js';

const chapters = [{ id: 'c1', title: 'Ch. 1', url: 'https://example.test/c1', language: 'en' }];

const adapter = {
    id: 's1',
    label: 'Source One',
    kind: 'native' as const,
    tags: ['manga', 'english'],
    searchMangas: async () => [{ id: 'm1', title: 'Series A', url: 'https://example.test/m1' }],
    getChapters: async () => chapters,
    getPages: async () => [],
    checkHealth: async () => ({ ok: true, latencyMs: 1 })
};

const cleanups: Array<() => void> = [];

afterEach(() => {
    while (cleanups.length > 0) {
        cleanups.pop()?.();
    }
});

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
        if (Date.now() > deadline) {
            throw new Error('timeout waiting for the import state');
        }
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

function makeEnv() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haku-import-fix-'));
    const root = path.join(dir, 'library');
    fs.mkdirSync(path.join(root, 'Series A'), { recursive: true });
    fs.writeFileSync(path.join(root, 'Series A', 'Ch. 1.cbz'), 'x');
    const database = new Database(path.join(dir, 'data'));
    const settings = {
        dataDirectory: path.join(dir, 'downloads'),
        directoryLayout: 'source' as const,
        chapterFormat: 'cbz' as const,
        parallelSources: 1,
        concurrencyPerSource: 1,
        throttleMs: 0
    };
    const registry = {
        get: async (id: string) => (id === 's1' ? adapter : undefined),
        list: async () => [adapter]
    };
    const store = new LibraryStore({ db: database, registry: registry as never, queueSettings: settings });
    const events = new EventBus();
    const logs: Array<{ code?: string }> = [];
    events.setLogSink(event => {
        logs.push(event);
        return undefined;
    });
    let sources: SourceInfo[] = [{ id: 's1', label: 'Source One', tags: ['manga', 'english'], kind: 'native', health: 'ok' }];
    const importer = new ImportService({
        db: database,
        registry: registry as never,
        store,
        listSources: async () => sources,
        getPreferredLanguages: () => ['en'],
        events,
        jobs: new JobRunner()
    });
    cleanups.push(() => {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    return {
        root,
        database,
        store,
        logs,
        importer,
        setSources: (next: SourceInfo[]) => {
            sources = next;
        }
    };
}

describe('ImportService cancel/resume', () => {
    it('ignores cancel() on a finished job (no stale flag on the next run)', async () => {
        const env = makeEnv();
        const { jobId } = await env.importer.start(env.root, { autoConfirm: 'none' });
        await waitFor(() => env.importer.status().job?.status === 'ready');
        env.logs.length = 0;

        env.importer.cancel(jobId);
        await env.importer.resume(jobId);
        await waitFor(() => env.logs.some(log => log.code === 'import.finished' || log.code === 'import.cancelled'));
        await waitFor(() => env.importer.status().job?.status === 'ready');

        const codes = env.logs.map(log => log.code);
        expect(codes).not.toContain('import.cancelled');
        expect(codes).toContain('import.finished');
    });

    it('resume() syncs confirmed series with zero pending rows and no usable source left', async () => {
        const env = makeEnv();
        const { jobId } = await env.importer.start(env.root, { autoConfirm: 'none' });
        await waitFor(() => env.importer.status().job?.status === 'ready');
        const status = env.importer.status();
        const series = 'series' in status ? status.series[0] : undefined;
        expect(series).toBeDefined();
        env.importer.choose(jobId, series!.path, {
            sourceId: 's1',
            sourceLabel: 'Source One',
            mangaId: 'm1',
            mangaTitle: 'Series A'
        });
        env.setSources([]);
        env.logs.length = 0;

        await env.importer.resume(jobId);
        await waitFor(() => env.importer.status().job?.status === 'done');

        const done = env.importer.status();
        expect('counters' in done ? done.counters.synced : 0).toBe(1);
        expect(await env.store.listEntries()).toHaveLength(1);
        expect(env.logs.map(log => log.code)).toContain('import.syncing');
    });

    it('still fails matching when pending series exist but no source is usable', async () => {
        const env = makeEnv();
        env.setSources([]);
        await env.importer.start(env.root, { autoConfirm: 'none' });
        await waitFor(() => env.importer.status().job?.status === 'error');
        const failed = env.importer.status();
        expect('job' in failed ? failed.job?.error : undefined).toContain('Aucune source utilisable');
    });
});

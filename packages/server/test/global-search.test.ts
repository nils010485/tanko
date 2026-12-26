/**
 * GlobalSearchService: fan-out aggregation, per-source error isolation,
 * timeouts and the overall deadline (sources skipped, never dropped).
 */
import type { MangaInfo, SourceAdapter } from '@tanko/core';
import { describe, expect, it, vi } from 'vitest';
import { GlobalSearchService, type GlobalSearchTarget, selectSourceSearchResults } from '../src/sources/global-search.js';

it('selects the most relevant alias before limiting the results without bypassing the language filter', () => {
    const result = selectSourceSearchResults(
        [
            { id: '1', title: 'Moon' },
            { id: '2', title: 'The Night' },
            { id: '2', title: 'Blue Moon' },
            { id: '3', title: 'Blue Moon', languages: ['fr'] }
        ],
        ['en'],
        'books',
        1,
        'blue moon'
    );
    expect(result.total).toBe(2);
    expect(result.hiddenByLanguage).toBe(1);
    expect(result.mangas).toEqual([{ id: '2', title: 'Blue Moon', sourceId: 'books' }]);
});

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function fakeAdapter(id: string, search: (query: string) => Promise<MangaInfo[]>): SourceAdapter {
    return {
        id,
        label: `Source ${id}`,
        tags: [],
        kind: 'legacy',
        initialize: async () => undefined,
        searchMangas: search,
        getChapters: async () => [],
        getPages: async () => [],
        checkHealth: async () => ({ ok: true, latencyMs: 1 })
    };
}

function makeService(adapters: SourceAdapter[], targets: GlobalSearchTarget[], overrides?: Partial<ConstructorParameters<typeof GlobalSearchService>[0]>) {
    const byId = new Map(adapters.map(adapter => [adapter.id, adapter]));
    return new GlobalSearchService({
        listSources: async () => targets,
        getAdapter: async id => byId.get(id),
        ...overrides
    });
}

/** Poll until the job reports done (mirrors the dashboard polling). */
async function waitForDone(service: GlobalSearchService, jobId: number) {
    for (;;) {
        const status = service.get(jobId);
        if (status?.done) {
            return status;
        }
        await sleep(10);
    }
}

describe('GlobalSearchService', () => {
    it('intersects each new search with the current selection without restoring hidden or missing sources', async () => {
        let selection = ['a', 'hidden'];
        const service = makeService(
            [fakeAdapter('a', async () => []), fakeAdapter('b', async () => [])],
            [
                { id: 'a', label: 'A', kind: 'legacy' },
                { id: 'b', label: 'B', kind: 'native' }
            ],
            { getSourceIds: () => selection }
        );
        const run = async () => {
            const { jobId } = await service.start('test');
            return (await waitForDone(service, jobId)).results.map(result => result.sourceId).sort();
        };
        expect(await run()).toEqual(['a']);
        selection = ['hidden'];
        expect(await run()).toEqual([]);
        selection = [];
        expect(await run()).toEqual(['a', 'b']);
    });

    it('aggregates per-source results mapped to MangaDto', async () => {
        const service = makeService(
            [fakeAdapter('a', async () => [{ id: 'm1', title: 'One Piece' }]), fakeAdapter('b', async () => [])],
            [
                { id: 'a', label: 'Source a', kind: 'legacy' },
                { id: 'b', label: 'Source b', kind: 'native' }
            ]
        );
        const { jobId, targets } = await service.start('one');
        expect(targets).toBe(2);
        const status = await waitForDone(service, jobId);
        expect(status.done).toBe(true);
        expect(status.total).toBe(2);
        expect(status.results).toHaveLength(2);
        const a = status.results.find(result => result.sourceId === 'a');
        expect(a?.status).toBe('ok');
        expect(a?.mangas).toEqual([{ sourceId: 'a', id: 'm1', title: 'One Piece' }]);
        expect(status.results.find(result => result.sourceId === 'b')?.status).toBe('ok');
    });

    it('a failing source is reported as error without blocking the others', async () => {
        const service = makeService(
            [
                fakeAdapter('bad', async () => {
                    throw new Error('boom');
                }),
                fakeAdapter('good', async () => [{ id: 'm1', title: 'X' }])
            ],
            [
                { id: 'bad', label: 'Bad', kind: 'legacy' },
                { id: 'good', label: 'Good', kind: 'legacy' }
            ]
        );
        const { jobId } = await service.start('x');
        const status = await waitForDone(service, jobId);
        const bad = status.results.find(result => result.sourceId === 'bad');
        expect(bad?.status).toBe('error');
        expect(bad?.error).toContain('boom');
        expect(status.results.find(result => result.sourceId === 'good')?.status).toBe('ok');
    });

    it('a source slower than its timeout is reported as timeout', async () => {
        const service = makeService([fakeAdapter('slow', () => new Promise<MangaInfo[]>(() => undefined))], [{ id: 'slow', label: 'Slow', kind: 'legacy' }], {
            sourceTimeoutMs: 50
        });
        const { jobId } = await service.start('x');
        const status = await waitForDone(service, jobId);
        expect(status.results[0]?.status).toBe('timeout');
    });

    it('sources not reached before the overall deadline are skipped', async () => {
        const targets = ['s1', 's2', 's3', 's4'].map(id => ({ id, label: id, kind: 'legacy' as const }));
        const adapters = targets.map(target =>
            fakeAdapter(target.id, async () => {
                await sleep(80);
                return [];
            })
        );
        const service = makeService(adapters, targets, { concurrency: 1, overallDeadlineMs: 30 });
        const { jobId } = await service.start('x');
        const status = await waitForDone(service, jobId);
        expect(status.done).toBe(true);
        expect(status.results).toHaveLength(targets.length);
        // the first source consumed the whole deadline: the rest were skipped
        expect(status.results.filter(result => result.status === 'skipped').length).toBeGreaterThanOrEqual(2);
    });

    it('cancel() stops the fan-out and skips the remaining sources', async () => {
        const targets = ['s1', 's2', 's3', 's4'].map(id => ({ id, label: id, kind: 'legacy' as const }));
        const adapters = targets.map(target =>
            fakeAdapter(target.id, async () => {
                await sleep(80);
                return [];
            })
        );
        const service = makeService(adapters, targets, { concurrency: 1 });
        const { jobId } = await service.start('x');
        expect(service.cancel(jobId)).toBe(true);
        const status = await waitForDone(service, jobId);
        expect(status.done).toBe(true);
        expect(status.cancelled).toBe(true);
        expect(status.results.filter(result => result.status === 'skipped').length).toBeGreaterThanOrEqual(2);
    });

    it('get(jobId, since) returns only the delta, get(jobId) returns everything', async () => {
        const service = makeService(
            [
                fakeAdapter('a', async () => [{ id: 'm1', title: 'A1' }]),
                fakeAdapter('b', async () => [{ id: 'm2', title: 'B1' }]),
                fakeAdapter('c', async () => [])
            ],
            [
                { id: 'a', label: 'A', kind: 'legacy' },
                { id: 'b', label: 'B', kind: 'legacy' },
                { id: 'c', label: 'C', kind: 'legacy' }
            ]
        );
        const { jobId } = await service.start('x');
        const full = await waitForDone(service, jobId);
        expect(service.get(jobId)?.results).toHaveLength(full.completed);
        expect(service.get(jobId, 0)?.results).toHaveLength(full.completed);
        const all = service.get(jobId);
        const tail = service.get(jobId, 2);
        expect(tail?.results).toEqual(all?.results.slice(2));
        expect(tail?.results).toHaveLength(full.completed - 2);
        expect(tail?.completed).toBe(full.completed);
        expect(service.get(jobId, full.completed)?.results).toEqual([]);
        expect(service.get(jobId, full.completed + 10)?.results).toEqual([]);
    });

    it('cancel() on an unknown or finished job returns false', async () => {
        const service = makeService([fakeAdapter('a', async () => [])], [{ id: 'a', label: 'A', kind: 'legacy' }]);
        expect(service.cancel(999)).toBe(false);
        const { jobId } = await service.start('x');
        await waitForDone(service, jobId);
        expect(service.cancel(jobId)).toBe(false);
    });
});

describe('GlobalSearchService bounds', () => {
    it('rejects a query over 200 characters with a 400 error', async () => {
        const service = makeService([fakeAdapter('a', async () => [])], [{ id: 'a', label: 'A', kind: 'legacy' }]);
        await expect(service.start('x'.repeat(201))).rejects.toMatchObject({ statusCode: 400 });
        const accepted = await service.start('x'.repeat(200));
        await waitForDone(service, accepted.jobId);
    });

    it('caps concurrently running jobs at 2 and frees a slot when one finishes', async () => {
        const targets = [{ id: 'slow', label: 'Slow', kind: 'legacy' as const }];
        const service = makeService(
            [
                fakeAdapter('slow', async () => {
                    await sleep(80);
                    return [];
                })
            ],
            targets
        );
        const first = await service.start('a');
        const second = await service.start('b');
        await expect(service.start('c')).rejects.toMatchObject({ statusCode: 400 });
        await waitForDone(service, first.jobId);
        await waitForDone(service, second.jobId);
        const third = await service.start('c');
        const status = await waitForDone(service, third.jobId);
        expect(status.done).toBe(true);
    });

    it('purges finished jobs after the retention window', async () => {
        const service = makeService([fakeAdapter('a', async () => [])], [{ id: 'a', label: 'A', kind: 'legacy' }], { jobRetentionMs: 20 });
        const { jobId } = await service.start('x');
        await waitForDone(service, jobId);
        await vi.waitFor(() => expect(service.get(jobId)).toBeUndefined(), { timeout: 2000 });
    });

    it('logs a background job failure instead of leaving a rejected promise unhandled', async () => {
        const service = makeService([fakeAdapter('a', async () => [])], [{ id: 'a', label: 'A', kind: 'legacy' }]);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        (service as unknown as { _run: () => Promise<void> })._run = () => Promise.reject(new Error('boom'));
        const { jobId } = await service.start('x');
        await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('[global-search] job failed:', 'boom'));
        expect(service.get(jobId)?.done).toBe(true);
        warn.mockRestore();
    });
});

describe('GlobalSearchService language preference', () => {
    it('drops titles without a chapter in the preferred languages', async () => {
        const service = makeService(
            [
                fakeAdapter('dex', async () => [
                    { id: 'm1', title: 'EN title', languages: ['en', 'fr'] },
                    { id: 'm2', title: 'FR/PL only', languages: ['fr', 'pl'] },
                    { id: 'm3', title: 'unknown languages' }
                ])
            ],
            [{ id: 'dex', label: 'Dex', kind: 'native' }],
            { getPreferredLanguages: () => ['en'] }
        );
        const { jobId } = await service.start('x');
        const status = await waitForDone(service, jobId);
        const group = status.results[0];
        expect(group?.status).toBe('ok');
        expect(group?.mangas.map(manga => manga.id)).toEqual(['m1', 'm3']);
        expect(group?.outOfLanguages).toBeUndefined();
    });

    it('flags sources without any preferred language instead of hiding them', async () => {
        const service = makeService(
            [fakeAdapter('lelscan', async () => [{ id: 'm1', title: 'Titre FR' }])],
            [{ id: 'lelscan', label: 'LELSCAN-VF', kind: 'legacy', tags: ['french'] }],
            { getPreferredLanguages: () => ['en'] }
        );
        const { jobId } = await service.start('x');
        const status = await waitForDone(service, jobId);
        const group = status.results[0];
        expect(group?.status).toBe('ok');
        expect(group?.outOfLanguages).toBe(true);
        expect(group?.mangas).toHaveLength(1);
    });

    it('no preference disables both filtering and flagging', async () => {
        const service = makeService(
            [fakeAdapter('dex', async () => [{ id: 'm1', title: 'FR/PL only', languages: ['fr', 'pl'] }])],
            [{ id: 'dex', label: 'Dex', kind: 'native', tags: ['multi-lingual'] }],
            { getPreferredLanguages: () => [] }
        );
        const { jobId } = await service.start('x');
        const status = await waitForDone(service, jobId);
        expect(status.results[0]?.mangas).toHaveLength(1);
        expect(status.results[0]?.outOfLanguages).toBeUndefined();
    });
});

import type { DiscoveryMethods, DiscoveryOptions, SourceAdapter } from '@tanko/core';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerDiscoveryRoutes } from '../src/routes/discovery.js';

const item = { id: 'm', title: 'Title', date: '2025-01-02T03:04:05Z', languages: ['fr'] };
const result = { items: [item], hasMore: true };
const feed = '/api/discovery/latest';
const server = () => Fastify();
let app: ReturnType<typeof server>;

function source(id: string, discovery?: DiscoveryMethods, tags: string[] = []) {
    return { id, tags, discovery } as SourceAdapter;
}

function setup(sources: SourceAdapter[]) {
    app = server();
    const settings = { showLatestChapters: true, showNewSeries: true, selected: [] as string[], hidden: new Set<string>(), languages: ['fr'], hideAdult: true };
    const list = vi.fn(async () => sources);
    const data = new Map<string, unknown>();
    const set = vi.fn(async (key: string, value: unknown) => {
        data.set(key, value);
    });
    const cancel = registerDiscoveryRoutes(app, list, () => settings, {
        get: async <T>(key: string) => data.get(key) as T | undefined,
        set,
        delete: async key => {
            data.delete(key);
        },
        clear: async () => {
            const size = data.size;
            data.clear();
            return size;
        }
    });
    return { list, settings, set, cancel };
}

afterEach(async () => {
    vi.useRealTimers();
    await app.close();
});

describe('Discovery pages', () => {
    it('never queries feeds from options, rejects disabled feeds even with a warm cache', async () => {
        const latest = vi.fn(async () => result);
        const { list, settings } = setup([source('a', { latest })]);
        expect((await app.inject('/api/discovery/options')).json().sources).toEqual([{ id: 'a', feeds: ['latest'] }]);
        expect(latest).not.toHaveBeenCalled();
        expect((await app.inject(feed)).statusCode).toBe(200);
        settings.showLatestChapters = false;
        settings.showNewSeries = false;
        list.mockClear();
        expect((await app.inject(feed)).statusCode).toBe(404);
        expect((await app.inject('/api/discovery/newSeries')).statusCode).toBe(404);
        expect((await app.inject('/api/discovery/options')).json().sources).toEqual([]);
        expect(list).not.toHaveBeenCalled();
        expect(latest).toHaveBeenCalledOnce();
    });

    it('filters hidden, adult, incompatible, unselected and unsupported sources before fetching', async () => {
        const latest = vi.fn(async () => ({ items: [item, { ...item, languages: ['en'] }, { ...item, date: '2999-01-01' }], hasMore: false }));
        const { settings } = setup([
            source('a', { latest }),
            source('b', { latest }, ['adult']),
            source('c', { latest }),
            source('d', { latest }, ['english']),
            source('e', { latest }),
            source('f'),
            source('g', { newSeries: latest })
        ]);
        settings.selected = ['a', 'b', 'c', 'd', 'f', 'g'];
        settings.hidden.add('c');
        expect((await app.inject(feed)).json().items).toEqual([{ ...item, sourceId: 'a' }]);
        expect(latest).toHaveBeenCalledOnce();
    });

    it('shares requests and caches by page, language and feed for ten minutes', async () => {
        const latest = vi.fn(async (_options: DiscoveryOptions) => {
            await new Promise(resolve => setImmediate(resolve));
            return result;
        });
        const { settings, set } = setup([source('a', { latest, newSeries: latest })]);
        await Promise.all([app.inject(feed), app.inject(feed)]);
        await app.inject(feed);
        expect(latest).toHaveBeenCalledOnce();
        expect(set).toHaveBeenCalledWith(expect.any(String), result, 600);
        await app.inject(`${feed}?page=2`);
        expect(latest.mock.calls[1][0]).toMatchObject({ offset: 48, limit: 24, languages: ['fr'] });
        settings.languages = ['en'];
        await app.inject(feed);
        await app.inject('/api/discovery/newSeries');
        expect(latest).toHaveBeenCalledTimes(4);
        for (const page of ['-1', '1.5', '99999', 'a']) expect((await app.inject(`${feed}?page=${page}`)).statusCode).toBe(400);
        expect(latest).toHaveBeenCalledTimes(4);
    });

    it('bounds concurrency across requests and isolates failing sources', async () => {
        let active = 0,
            peak = 0;
        const latest = async () => {
            peak = Math.max(peak, ++active);
            await new Promise(resolve => setImmediate(resolve));
            active--;
            return result;
        };
        setup([
            ...Array.from({ length: 6 }, (_, i) => source(String(i), { latest })),
            source('broken', {
                latest: async () => {
                    throw new Error('offline');
                }
            })
        ]);
        const pages = await Promise.all([app.inject(feed), app.inject(`${feed}?page=1`)]);
        expect(peak).toBe(3);
        for (const response of pages) {
            expect(response.json().items).toHaveLength(6);
            expect(response.json().failed).toEqual(['broken']);
        }
    });

    it('cancels work on disable without storing the interrupted page', async () => {
        let started!: () => void;
        const ready = new Promise<void>(resolve => {
            started = resolve;
        });
        const { settings, cancel, set } = setup([
            source('a', {
                latest: async ({ signal }) => {
                    started();
                    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
                    return result;
                }
            })
        ]);
        const pending = app.inject(feed).then(response => response.statusCode);
        await ready;
        settings.showLatestChapters = false;
        cancel();
        expect(await pending).toBe(404);
        expect(set).not.toHaveBeenCalled();
    });

    it('times out a slow connector and retains the other results', async () => {
        let started!: () => void;
        const ready = new Promise<void>(resolve => {
            started = resolve;
        });
        setup([
            source('fast', { latest: async () => result }),
            source('slow', {
                latest: async ({ signal }) => {
                    started();
                    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
                    throw new Error('aborted');
                }
            })
        ]);
        await app.ready();
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const pending = app.inject(feed).then(response => response.json());
        await ready;
        await vi.advanceTimersByTimeAsync(12001);
        expect(await pending).toEqual({ items: [{ ...item, sourceId: 'fast' }], hasMore: true, failed: ['slow'] });
    });
});

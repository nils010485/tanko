import type { DiscoveryItem, SourceAdapter } from '@tanko/core';
import type { DiscoveryFeed, DiscoveryOptionsDto, DiscoveryPageDto, DiscoverySettings } from '@tanko/shared';
import type { FastifyInstance } from 'fastify';
import type { CacheStore } from '../cache/cache.js';
import { adultAllowed, mangaLanguagesAllowed, sourceUsable } from '../languages.js';
import { withTimeout } from '../util/timeout.js';

const PAGE_SIZE = 24;
const MAX_CONCURRENT = 3;
const CACHE_SECONDS = 600;
const FEEDS: DiscoveryFeed[] = ['latest', 'newSeries'];

interface Preferences extends DiscoverySettings {
    languages: string[];
    selected: string[];
    hidden: Set<string>;
    hideAdult: boolean;
}

interface SourcePage {
    items: DiscoveryItem[];
    hasMore: boolean;
}

function enabled(settings: DiscoverySettings, feed: DiscoveryFeed) {
    return feed === 'latest' ? settings.showLatestChapters : settings.showNewSeries;
}

export function registerDiscoveryRoutes(app: FastifyInstance, list: () => Promise<SourceAdapter[]>, preferences: () => Preferences, cache: CacheStore) {
    const pending = new Map<string, { feed: DiscoveryFeed; controller: AbortController; page: Promise<SourcePage> }>();
    const running = new Set<Promise<void>>();

    async function compatible(prefs: Preferences) {
        const selected = new Set(prefs.selected);
        return (await list()).filter(
            source =>
                source.discovery &&
                (!selected.size || selected.has(source.id)) &&
                !prefs.hidden.has(source.id) &&
                adultAllowed(source.tags, prefs.hideAdult) &&
                sourceUsable(source.tags, prefs.languages)
        );
    }

    async function load(source: SourceAdapter, feed: DiscoveryFeed, page: number, languages: string[]) {
        const method = source.discovery?.[feed];
        if (!method) throw new Error('Unsupported feed');
        const key = `src:discovery:${feed}:${source.id}:${languages.join(',')}:${page}`;
        const cached = await cache.get<SourcePage>(key);
        if (cached) return cached;
        const previous = pending.get(key);
        if (previous) return previous.page;
        const controller = new AbortController();
        const run = async (timeout: AbortSignal) => {
            const signal = AbortSignal.any([controller.signal, timeout]);
            while (running.size >= MAX_CONCURRENT) {
                await Promise.race(running);
                signal.throwIfAborted();
            }
            if (!enabled(preferences(), feed)) throw new Error('Disabled feed');
            const task = method({ languages, offset: page * PAGE_SIZE, limit: PAGE_SIZE, signal });
            const slot = task.then(
                () => undefined,
                () => undefined
            );
            running.add(slot);
            void slot.then(() => running.delete(slot));
            const result = await task;
            signal.throwIfAborted();
            await cache.set(key, result, CACHE_SECONDS);
            return result;
        };
        const result = withTimeout(run, 12000, 'Discovery').finally(() => {
            if (pending.get(key)?.controller === controller) pending.delete(key);
        });
        pending.set(key, { feed, controller, page: result });
        return result;
    }

    app.get('/api/discovery/options', async (_, reply): Promise<DiscoveryOptionsDto> => {
        reply.header('Cache-Control', 'no-store');
        const prefs = preferences();
        const { showLatestChapters, showNewSeries, languages } = prefs;
        const sources = showLatestChapters || showNewSeries ? await compatible(prefs) : [];
        return {
            showLatestChapters,
            showNewSeries,
            languages,
            sources: sources.map(source => ({
                id: source.id,
                feeds: FEEDS.filter(feed => source.discovery?.[feed] && enabled(prefs, feed))
            }))
        };
    });

    app.get<{ Params: { feed: DiscoveryFeed }; Querystring: { page?: string } }>('/api/discovery/:feed', async (request, reply) => {
        reply.header('Cache-Control', 'no-store');
        const { feed } = request.params;
        const prefs = preferences();
        if (!FEEDS.includes(feed) || !enabled(prefs, feed)) return reply.code(404).send({ error: 'Unavailable feed' });
        const page = Number(request.query.page ?? 0);
        if (!Number.isInteger(page) || page < 0 || (page + 1) * PAGE_SIZE > 10000) return reply.code(400).send({ error: 'Invalid page' });
        const languages = [...prefs.languages].sort();
        const sources = (await compatible(prefs)).filter(source => source.discovery?.[feed]);
        const results = await Promise.allSettled(sources.map(source => load(source, feed, page, languages)));
        if (!enabled(preferences(), feed)) return reply.code(404).send({ error: 'Disabled feed' });
        const response: DiscoveryPageDto = { items: [], failed: [], hasMore: false };
        results.forEach((result, index) => {
            const sourceId = sources[index].id;
            if (result.status === 'rejected') {
                response.failed.push(sourceId);
                return;
            }
            response.hasMore ||= result.value.hasMore && (page + 2) * PAGE_SIZE <= 10000;
            for (const item of result.value.items.slice(0, PAGE_SIZE)) {
                if (mangaLanguagesAllowed(item.languages, languages) && Date.parse(item.date) <= Date.now()) {
                    response.items.push({ ...item, sourceId });
                }
            }
        });
        response.items.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
        return response;
    });

    return () => {
        const prefs = preferences();
        for (const [key, job] of pending) {
            if (enabled(prefs, job.feed)) continue;
            pending.delete(key);
            job.controller.abort();
        }
    };
}

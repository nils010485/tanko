/**
 * Caching decorator around a SourceAdapter:
 *  - legacy sources: the full manga list is cached (24h) and searches are
 *    filtered locally - catalog-scanning connectors (e.g. 11toon) go from
 *    minutes to instant after the first fetch
 *  - native sources: search results are cached shortly (10 min) so repeated
 *    global searches don't re-hit the site's search endpoint
 *  - all sources: chapter lists are cached (30 min)
 * Pages are never cached (image URLs are often short-lived).
 */
import { createHash } from 'node:crypto';
import type { ChapterInfo, ChapterOptions, HealthResult, MangaInfo, PageList, SourceAdapter } from '@tanko/core';
import type { CacheStore } from './cache.js';

const MANGA_LIST_TTL_SECONDS = 24 * 3600;
const CHAPTERS_TTL_SECONDS = 30 * 60;
const SEARCH_TTL_SECONDS = 10 * 60;

function canonicalLanguageKey(languages?: string[]): string {
    if (!languages?.length) {
        return 'all';
    }
    return [...new Set(languages)].sort().join(',');
}

const lowerTitlesCache = new WeakMap<MangaInfo[], string[]>();
function lowerTitlesOf(list: MangaInfo[]): string[] {
    let cached = lowerTitlesCache.get(list);
    if (!cached) {
        cached = list.map(manga => manga.title.toLowerCase());
        lowerTitlesCache.set(list, cached);
    }
    return cached;
}

export class CachedSourceAdapter implements SourceAdapter {
    private readonly inflight = new Map<string, Promise<unknown>>();

    constructor(
        private readonly inner: SourceAdapter,
        private readonly cache: CacheStore
    ) {}

    private _singleflight<T>(key: string, loader: () => Promise<T>): Promise<T> {
        const existing = this.inflight.get(key) as Promise<T> | undefined;
        if (existing) {
            return existing;
        }
        const pending = loader().finally(() => {
            if (this.inflight.get(key) === pending) {
                this.inflight.delete(key);
            }
        });
        this.inflight.set(key, pending);
        return pending;
    }

    get discovery() {
        return this.inner.discovery;
    }

    get id(): string {
        return this.inner.id;
    }

    get label(): string {
        return this.inner.label;
    }

    get tags(): string[] {
        return this.inner.tags;
    }

    get kind(): 'legacy' | 'native' {
        return this.inner.kind;
    }

    get url(): string | undefined {
        return this.inner.url;
    }

    initialize(): Promise<void> {
        return this.inner.initialize?.() ?? Promise.resolve();
    }

    async searchMangas(query: string, options?: ChapterOptions): Promise<MangaInfo[]> {
        const needle = query.trim().toLowerCase();
        // native sources use the site's own (fast) search endpoint: no list
        // cache, but results are cached shortly so global search re-runs hit
        // the cache instead of the endpoint (rate limits)
        if (this.inner.kind === 'native') {
            const langKey = canonicalLanguageKey(options?.languages);
            const key = `src:search:${this.id}:${langKey}:${createHash('sha1').update(needle).digest('hex')}`;
            const cached = await this.cache.get<MangaInfo[]>(key);
            if (cached) {
                return cached;
            }
            return this._singleflight(key, async () => {
                const again = await this.cache.get<MangaInfo[]>(key);
                if (again) {
                    return again;
                }
                const results = await this.inner.searchMangas(query, options);
                if (results.length > 0) {
                    await this.cache.set(key, results, SEARCH_TTL_SECONDS);
                }
                return results;
            });
        }
        const key = `src:mangas:${this.id}`;
        let list = await this.cache.get<MangaInfo[]>(key);
        if (!list) {
            list = await this._singleflight(key, async () => {
                const again = await this.cache.get<MangaInfo[]>(key);
                if (again) {
                    return again;
                }
                const fetched = await this.inner.searchMangas('');
                if (fetched.length > 0) {
                    await this.cache.set(key, fetched, MANGA_LIST_TTL_SECONDS);
                }
                return fetched;
            });
        }
        if (!needle) {
            return list;
        }
        const titles = lowerTitlesOf(list);
        const matches: MangaInfo[] = [];
        for (let i = 0; i < list.length; i++) {
            if (titles[i].includes(needle)) {
                matches.push(list[i]);
            }
        }
        return matches;
    }

    async getChapters(manga: MangaInfo, options?: ChapterOptions): Promise<ChapterInfo[]> {
        // language filtering changes the fetch, so it belongs to the cache key
        const langKey = canonicalLanguageKey(options?.languages);
        const key = `src:chapters:${this.id}:${manga.id}:${langKey}`;
        const cached = await this.cache.get<ChapterInfo[]>(key);
        if (cached) {
            return cached;
        }
        return this._singleflight(key, async () => {
            const again = await this.cache.get<ChapterInfo[]>(key);
            if (again) {
                return again;
            }
            const chapters = await this.inner.getChapters(manga, options);
            if (chapters.length > 0) {
                await this.cache.set(key, chapters, CHAPTERS_TTL_SECONDS);
            }
            return chapters;
        });
    }

    getPages(manga: MangaInfo, chapter: ChapterInfo): Promise<PageList> {
        return this.inner.getPages(manga, chapter);
    }

    checkHealth(): Promise<HealthResult> {
        return this.inner.checkHealth();
    }

    get unwrapped(): SourceAdapter {
        return this.inner;
    }
}

/** Reach the concrete adapter behind the caching decorator: the image
 *  transports need the real type (instanceof LegacySourceAdapter) and the
 *  optional fetchPageImage that the decorator does not forward. */
export function unwrapSource(source: SourceAdapter): SourceAdapter {
    return source instanceof CachedSourceAdapter ? source.unwrapped : source;
}

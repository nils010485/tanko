import { type DiscoveryItemDto, type MangaDto, normalizeTitle } from '@tanko/shared';
import { groupTitles, mangaKey, type SearchResult } from './search-results.js';

export interface DiscoveryFilters {
    title: string;
    source: string;
    language: string;
    hideFollowed: boolean;
    include: string[];
    exclude: string[];
}

export const emptyFilters: DiscoveryFilters = { title: '', source: '', language: '', hideFollowed: false, include: [], exclude: [] };

export function feedEntries(items: DiscoveryItemDto[], labels: Map<string, string>) {
    const ordered = [...items].sort((a, b) => Date.parse(b.date) - Date.parse(a.date) || mangaKey(a).localeCompare(mangaKey(b)));
    return groupTitles(ordered, labels);
}

function genreLabels(entry: SearchResult) {
    const labels = new Map<string, string>();
    for (const manga of entry.instances) {
        for (const name of manga.genres ?? []) {
            const label = name.trim().replace(/\s+/gu, ' ');
            if (label) labels.set(label.toLowerCase(), label);
        }
    }
    if (!labels.size) labels.set('', '');
    return labels;
}

function languageKey(language: string) {
    return language.toLowerCase().split('-')[0];
}

function sourceLabels(entry: SearchResult) {
    const labels = new Map<string, string>();
    for (const { sourceId } of entry.instances) {
        if (labels.has(sourceId)) continue;
        const label = labels.size === 0 ? entry.sourceLabel : entry.alsoOn[labels.size - 1];
        labels.set(sourceId, label ?? sourceId);
    }
    return labels;
}

export function filterChoices(entries: SearchResult[]) {
    const genres = new Map<string, { label: string; count: number }>();
    const languages = new Set<string>();
    const sources = new Map<string, string>();
    for (const entry of entries) {
        for (const [id, label] of sourceLabels(entry)) sources.set(id, label);
        for (const manga of entry.instances) {
            for (const language of manga.languages ?? []) languages.add(languageKey(language));
        }
        for (const [key, label] of genreLabels(entry)) {
            const item = genres.get(key);
            if (item) item.count++;
            else genres.set(key, { label, count: 1 });
        }
    }
    return {
        genres: [...genres].sort(([a], [b]) => (!a ? 1 : !b ? -1 : a.localeCompare(b))),
        languages: [...languages].sort(),
        sources: [...sources].map(([value, label]) => ({ value, label }))
    };
}

export function filterEntries<T extends MangaDto>(entries: SearchResult<T>[], filters: DiscoveryFilters, added: Map<string, number>) {
    const needle = normalizeTitle(filters.title);
    return entries.flatMap(entry => {
        if (filters.hideFollowed && entry.instances.some(m => added.has(mangaKey(m)))) return [];
        if (needle && !entry.instances.some(m => normalizeTitle(m.title).includes(needle))) return [];
        if (filters.include.length || filters.exclude.length) {
            const genres = genreLabels(entry);
            if (filters.exclude.some(key => genres.has(key)) || (filters.include.length && !filters.include.some(key => genres.has(key)))) return [];
        }
        if (entry.instances.length === 1 && !filters.source && !filters.language) return [entry];
        const variants = new Map<string, T>();
        for (const m of entry.instances) {
            if (filters.source && filters.source !== m.sourceId) continue;
            if (filters.language && !m.languages?.some(lang => languageKey(lang) === filters.language)) continue;
            const key = mangaKey(m);
            if (!variants.has(key)) variants.set(key, m);
        }
        const instances = [...variants.values()];
        if (!instances.length) return [];
        const labels = sourceLabels(entry);
        const [sourceLabel, ...alsoOn] = instances.map(m => labels.get(m.sourceId) ?? m.sourceId);
        return [{ ...entry, manga: instances[0], instances, sourceLabel, alsoOn }];
    });
}

import { type GlobalSearchSourceResultDto, type MangaDto, normalizeTitle, titleScorer } from '@tanko/shared';

export type SearchSort = 'rel' | 'title' | 'sources';

export interface SearchResult<T extends MangaDto = MangaDto> {
    key: string;
    manga: T;
    instances: T[];
    sourceLabel: string;
    alsoOn: string[];
}

const alphabet = new Intl.Collator('en', { numeric: true });

function compareKeys(a: string, b: string) {
    return alphabet.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

export const mangaKey = (manga: MangaDto) => `${manga.sourceId}:${manga.id}`;

export function groupTitles<T extends MangaDto>(items: T[], labels: Map<string, string>): SearchResult<T>[] {
    const titles = new Map<string, Map<string, string>>();
    const ambiguous = new Set<string>();
    const keyed = items.map(manga => {
        const name = normalizeTitle(manga.title) || manga.title;
        const bySource = titles.get(name) ?? new Map<string, string>();
        if (bySource.has(manga.sourceId) && bySource.get(manga.sourceId) !== manga.id) ambiguous.add(name);
        bySource.set(manga.sourceId, manga.id);
        titles.set(name, bySource);
        return { name, manga };
    });
    const merged = new Map<string, SearchResult<T>>();
    for (const { name, manga } of keyed) {
        const key = ambiguous.has(name) ? `id:${mangaKey(manga)}` : `title:${name}`;
        const entry = merged.get(key);
        const label = labels.get(manga.sourceId) ?? manga.sourceId;
        if (!entry) {
            merged.set(key, { key, manga, instances: [manga], sourceLabel: label, alsoOn: [] });
        } else {
            if (label !== entry.sourceLabel && !entry.alsoOn.includes(label)) entry.alsoOn.push(label);
            entry.instances.push(manga);
        }
    }
    return [...merged.values()];
}

export function mergeTitles(groups: GlobalSearchSourceResultDto[]): SearchResult[] {
    const sources = groups
        .filter(group => group.status === 'ok' && !group.outOfLanguages)
        .sort((a, b) => Number(b.kind === 'native') - Number(a.kind === 'native') || compareKeys(a.sourceId, b.sourceId));
    const unique = new Map<string, MangaDto>();
    for (const { mangas } of sources) {
        for (const manga of mangas) unique.set(mangaKey(manga), manga);
    }
    return groupTitles([...unique.values()], new Map(sources.map(source => [source.sourceId, source.sourceLabel])));
}

export function rankTitles(results: SearchResult[], query: string, sort: SearchSort) {
    const scoreTitle = titleScorer(query);
    return results
        .map(entry => {
            const title = normalizeTitle(entry.manga.title);
            const score = scoreTitle(title);
            return { entry, title, score, other: sort === 'rel' && score < 2 };
        })
        .sort((a, b) => {
            if (sort === 'rel') {
                const relevance = b.score - a.score || a.title.length - b.title.length;
                if (relevance) return relevance;
            }
            if (sort !== 'title') {
                const bySources = b.entry.alsoOn.length - a.entry.alsoOn.length;
                if (bySources) return bySources;
            }
            return compareKeys(a.title, b.title) || compareKeys(a.entry.key, b.entry.key);
        });
}

import { type GlobalSearchSourceResultDto, type MangaDto, normalizeTitle, titleScorer } from '@tanko/shared';

export type SearchSort = 'rel' | 'title' | 'sources';

export interface SearchResult {
    key: string;
    manga: MangaDto;
    instances: MangaDto[];
    sourceLabel: string;
    alsoOn: string[];
}

const alphabet = new Intl.Collator('en', { numeric: true });

function compareKeys(a: string, b: string) {
    return alphabet.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

export function mergeTitles(groups: GlobalSearchSourceResultDto[]): SearchResult[] {
    const byTitle = new Map<string, SearchResult>();
    const sources = groups
        .filter(group => group.status === 'ok' && !group.outOfLanguages)
        .sort((a, b) => Number(b.kind === 'native') - Number(a.kind === 'native') || compareKeys(a.sourceId, b.sourceId));
    for (const { sourceLabel, mangas } of sources) {
        for (const manga of mangas) {
            const key = normalizeTitle(manga.title) || manga.title;
            const entry = byTitle.get(key);
            if (!entry) {
                byTitle.set(key, { key, manga, instances: [manga], sourceLabel, alsoOn: [] });
                continue;
            }
            if (entry.instances.some(item => item.sourceId === manga.sourceId && item.id === manga.id)) continue;
            if (!entry.instances.some(item => item.sourceId === manga.sourceId)) entry.alsoOn.push(sourceLabel);
            entry.instances.push(manga);
        }
    }
    return [...byTitle.values()];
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

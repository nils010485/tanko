import type { ChapterInfo, SourceAdapter } from '@tanko/core';
import type { LibraryChapterDto, LibraryEntryDto, SourceAlternativeDto } from '@tanko/shared';
import { parseChapterNumber } from '../import/scanner.js';
import { normalizeTitle } from '../import/similarity.js';

export interface ListedAlternative {
    target: SourceAlternativeDto;
    adapter: SourceAdapter;
    chapters: ChapterInfo[];
}

function edition(title: string): string {
    return [...title.matchAll(/\b(season|saison|s|part|partie|volume|vol|tome|v)\s*(\d+|[ivxlcdm]+)\b/g)]
        .map(([, marker, number]) => marker[0] + number)
        .join(' ');
}

function exactTitle(entry: LibraryEntryDto, title: string): boolean {
    const candidate = normalizeTitle(title);
    const original = normalizeTitle(entry.title);
    if (!candidate || edition(candidate) !== edition(original)) {
        return false;
    }
    return candidate === original || !!entry.aliases?.some(alias => normalizeTitle(alias) === candidate);
}

export function rankAlternatives(entry: LibraryEntryDto, current: LibraryChapterDto[], alternatives: ListedAlternative[]) {
    const known = new Set<number>();
    const failed = new Set<number>();
    const remote = current.filter(chapter => !chapter.localOnly);
    for (const chapter of remote) {
        const number = parseChapterNumber(chapter.title);
        if (number !== null) {
            known.add(number);
            if (chapter.status === 'failed' || chapter.retryPlanned) {
                failed.add(number);
            }
        }
    }

    return alternatives
        .map(alternative => {
            const { target, chapters } = alternative;
            const numbered = new Map<number, ChapterInfo>();
            let latest = -1;
            for (const chapter of chapters) {
                const number = parseChapterNumber(chapter.title);
                if (number !== null) {
                    numbered.set(number, chapter);
                    latest = Math.max(latest, number);
                }
            }
            let covered = 0;
            for (const number of known) {
                if (numbered.has(number)) {
                    covered++;
                }
            }
            const recovered = [...failed].filter(number => numbered.has(number));
            const exact = exactTitle(entry, target.mangaTitle);
            const complete = covered === remote.length && numbered.size === chapters.length;
            const probe = numbered.get(recovered[0] ?? latest) ?? chapters[0];
            return { ...alternative, exact, complete, covered, recovered: recovered.length, distinct: numbered.size, probe };
        })
        .sort(
            (a, b) =>
                Number(b.exact && b.complete) - Number(a.exact && a.complete) ||
                b.recovered - a.recovered ||
                b.covered - a.covered ||
                Number(b.exact) - Number(a.exact) ||
                (b.target.score ?? 0) - (a.target.score ?? 0) ||
                b.distinct - a.distinct
        );
}

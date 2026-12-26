import type { GlobalSearchSourceResultDto } from '@tanko/shared';
import { describe, expect, it } from 'vitest';
import { mergeTitles, rankTitles } from '../src/lib/search-results.js';

function source(sourceId: string, ...titles: string[]): GlobalSearchSourceResultDto {
    return {
        sourceId,
        sourceLabel: sourceId,
        kind: sourceId === 'native' ? 'native' : 'legacy',
        status: 'ok',
        mangas: titles.map((title, i) => ({ title, sourceId, id: String(i) }))
    };
}

describe('Discover results', () => {
    it('puts complete titles ahead of other results even when a native source responds first', () => {
        const groups = [source('native', 'Blue', 'Unrelated', 'Blue Moon: After', 'New Blue Moon'), source('archive', 'Blue-Moon', 'Moon of Blue')];
        const ordered = rankTitles(mergeTitles(groups), 'blue moon', 'rel');
        expect(ordered.map(item => item.entry.manga.title)).toEqual(['Blue-Moon', 'Blue Moon: After', 'New Blue Moon', 'Moon of Blue', 'Blue', 'Unrelated']);
        expect(ordered.filter(item => item.other).map(item => item.title)).toEqual(['blue', 'unrelated']);
        expect(rankTitles(mergeTitles(groups.reverse()), 'blue moon', 'rel')).toEqual(ordered);
    });
    it('merges case, accents and separators, preserving the editions and a stable primary source', () => {
        const groups = [source('archive', 'Étoile   Rouge', 'Étoile Rouge 2', 'Étoile Rouge 20'), source('native', 'etoile-rouge')];
        const entries = mergeTitles(groups);
        expect(entries).toHaveLength(3);
        expect(entries).toEqual(mergeTitles(groups.reverse()));
        expect(entries[0].instances.map(m => m.sourceId)).toEqual(['native', 'archive']);
        const ranked = rankTitles(entries, 'étoile rouge 2', 'rel');
        expect(ranked.filter(item => !item.other).map(item => item.title)).toEqual(['etoile rouge 2']);
    });
    it('preserves non-Latin characters, including Japanese voicing marks and numbered sequels', () => {
        const entries = mergeTitles([source('a', '竜 ２', '猫 2', 'か', 'が', '東京物語', '東京')]);
        expect(entries).toHaveLength(6);
        expect(
            rankTitles(entries, '東京', 'rel')
                .filter(item => !item.other)
                .map(item => item.title)
        ).toEqual(['東京', '東京物語']);
    });
    it('does not promote a word hidden inside another word', () => {
        const entries = mergeTitles([source('a', 'Earth', 'Art', 'The Art Book', 'Artist')]);
        expect(rankTitles(entries, 'art', 'rel').map(item => item.title)).toEqual(['art', 'the art book', 'artist', 'earth']);
    });
    it('retains explicit alphabetical and source sorts and skips excluded groups', () => {
        const a = source('one', 'Zed', 'Another');
        const entries = mergeTitles([
            a,
            a,
            source('two', 'Zed'),
            { ...source('three', 'Hidden'), outOfLanguages: true },
            { ...source('four', 'Failed'), status: 'timeout' }
        ]);
        expect(rankTitles(entries, 'zed', 'title').map(item => item.title)).toEqual(['another', 'zed']);
        const ranked = rankTitles(entries, 'another', 'sources');
        expect(ranked[0].title).toBe('zed');
        expect(ranked[0].entry.instances).toHaveLength(2);
        expect(ranked.some(item => item.other)).toBe(false);
    });
});

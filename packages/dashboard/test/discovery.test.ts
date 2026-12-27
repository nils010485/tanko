import { describe, expect, it } from 'vitest';
import { emptyFilters, feedEntries, filterChoices, filterEntries } from '../src/lib/discovery.js';

const first = { id: '1', sourceId: 'a', title: 'Étoile', date: '2025-03-01', languages: ['fr'], genres: ['Space  Opera', 'Drama'] };
const second = { ...first, date: '2025-03-02', languages: ['en'], genres: ['space opera'] };
const other = { ...first, id: '2', title: 'Other', genres: undefined };
const entries = feedEntries([first, other, second, second], new Map());

describe('Discovery filters', () => {
    it('uses the latest eligible release, including a different language from a previous page', () => {
        expect(entries).toHaveLength(2);
        expect(entries[0].manga).toEqual(second);
        const result = filterEntries(entries, { ...emptyFilters, title: 'etoile', language: 'fr' }, new Map());
        expect(result).toHaveLength(1);
        expect(result[0].instances).toEqual([first]);
    });
    it('counts unique works, handles missing metadata and excludes matching genres', () => {
        expect(filterChoices(entries).genres.map(([name, item]) => [name, item.count])).toEqual([
            ['drama', 1],
            ['space opera', 1],
            ['', 1]
        ]);
        expect(filterEntries(entries, { ...emptyFilters, include: ['space opera'], exclude: ['drama'] }, new Map())).toHaveLength(0);
        expect(filterEntries(entries, { ...emptyFilters, include: [''] }, new Map())[0].manga).toEqual(other);
    });
    it('preserves homonyms and hides followed alternatives', () => {
        expect(feedEntries([first, { ...first, id: '3' }], new Map())).toHaveLength(2);
        const both = feedEntries([first, { ...first, sourceId: 'b' }], new Map());
        expect(both).toHaveLength(1);
        expect(filterEntries(both, { ...emptyFilters, hideFollowed: true }, new Map([['b:1', 1]]))).toHaveLength(0);
    });
});

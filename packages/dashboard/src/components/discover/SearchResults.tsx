import type { MangaDto } from '@tanko/shared';
import { Fragment, useMemo, useState } from 'react';
import { useI18n } from '../../i18n/index.js';
import { emptyFilters, filterEntries } from '../../lib/discovery.js';
import { rankTitles, type SearchResult, type SearchSort } from '../../lib/search-results.js';
import { EmptyState } from '../ui.js';
import { FilterBar } from './FilterBar.js';
import { MangaResultCard } from './MangaResultCard.js';

export function SearchResults({
    query,
    results,
    added,
    addingKey,
    onChapters,
    onFollow,
    onCompare
}: {
    query: string;
    results: SearchResult[];
    added: Map<string, number>;
    addingKey: string | null;
    onChapters(manga: MangaDto, instances: MangaDto[]): void;
    onFollow(manga: MangaDto): void;
    onCompare?(instances: MangaDto[]): void;
}) {
    const { t } = useI18n();
    const [sort, setSort] = useState<SearchSort>('rel');
    const [filters, setFilters] = useState(emptyFilters);
    const ordered = useMemo(() => rankTitles(filterEntries(results, filters, added), query, sort), [results, filters, added, query, sort]);
    return (
        <div className="space-y-3">
            <FilterBar entries={results} value={filters} onChange={setFilters} />
            {!ordered.length && <EmptyState title={t('discover.noMatch')} />}
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold tabular-nums">{t('discover.mergedCount', { n: ordered.length })}</h3>
                {ordered.length > 1 && (
                    <select
                        aria-label={t('library.sortLabel')}
                        className="max-w-full rounded-lg border border-line bg-surface px-2 py-1.5 text-xs text-muted"
                        value={sort}
                        onChange={event => setSort(event.target.value as SearchSort)}
                    >
                        <option value="rel">{t('discover.sortRelevance')}</option>
                        <option value="title">{t('discover.sortTitle')}</option>
                        {onCompare && <option value="sources">{t('discover.sortSources')}</option>}
                    </select>
                )}
            </div>
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {ordered.map(({ entry, other }, index) => {
                    const { key, manga, instances, sourceLabel, alsoOn } = entry;
                    const keys = instances.map(item => `${item.sourceId}:${item.id}`);
                    return (
                        <Fragment key={key}>
                            {other && !ordered[index - 1]?.other && (
                                <h3 className="col-span-full mt-2 border-t border-line pt-4 text-sm font-medium text-muted">{t('discover.otherResults')}</h3>
                            )}
                            <MangaResultCard
                                manga={manga}
                                sourceLabel={sourceLabel}
                                alsoOn={alsoOn}
                                sourceCount={1 + alsoOn.length}
                                isAdded={keys.some(id => added.has(id))}
                                isAdding={addingKey !== null && keys.includes(addingKey)}
                                followDisabled={addingKey !== null}
                                onChapters={item => onChapters(item, instances)}
                                onFollow={onFollow}
                                onCompare={onCompare ? () => onCompare(instances) : undefined}
                            />
                        </Fragment>
                    );
                })}
            </div>
        </div>
    );
}

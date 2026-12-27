import type { DiscoveryFeed, DiscoveryItemDto, MangaDto, SourceDto } from '@tanko/shared';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../../i18n/index.js';
import { api, apiErrorText } from '../../lib/api.js';
import { emptyFilters, feedEntries, filterEntries } from '../../lib/discovery.js';
import { gridClassName } from '../../lib/library-filters.js';
import type { SearchResult } from '../../lib/search-results.js';
import { IconGrid, IconList, IconRefresh } from '../icons.js';
import { Button, EmptyState, IconButton, Spinner } from '../ui.js';
import { FeedCard } from './FeedCard.js';
import { FilterBar } from './FilterBar.js';

interface FeedProps {
    feed: DiscoveryFeed;
    active: boolean;
    sources: SourceDto[];
    added: Map<string, number>;
    addingKey: string | null;
    onChapters(manga: MangaDto, instances: MangaDto[]): void;
    onCompare(instances: MangaDto[]): void;
    onFollow(manga: MangaDto): void;
    onSearch(title: string): void;
}

type Entry = SearchResult<DiscoveryItemDto>;

function dateGroups(entries: Entry[], locale: string) {
    const groups = new Map<string, Entry[]>();
    const fmt = new Intl.DateTimeFormat(locale, { dateStyle: 'long' });
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    const todayLabel = fmt.format(new Date());
    const yesterdayLabel = fmt.format(yesterday);
    for (const entry of entries) {
        const date = fmt.format(new Date(entry.manga.date));
        const day = date === todayLabel ? 'today' : date === yesterdayLabel ? 'yesterday' : date;
        const group = groups.get(day) ?? [];
        group.push(entry);
        groups.set(day, group);
    }
    return [...groups];
}

export function FeedPanel(props: FeedProps) {
    const { feed, active, added, sources, onSearch } = props;
    const { t, language } = useI18n();
    const [items, setItems] = useState<DiscoveryItemDto[]>([]);
    const [filters, setFilters] = useState(emptyFilters);
    const [list, setList] = useState(false);
    const clock = useMemo(() => new Intl.DateTimeFormat(language, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }), [language]);
    const scroll = useRef(0);
    useLayoutEffect(() => {
        if (!active) return;
        window.scrollTo(0, scroll.current);
        const remember = () => {
            scroll.current = window.scrollY;
        };
        window.addEventListener('scroll', remember, { passive: true });
        return () => window.removeEventListener('scroll', remember);
    }, [active]);
    const [page, setPage] = useState(0);
    const [request, setRequest] = useState<number | null>(0);
    const [hasMore, setHasMore] = useState(false);
    const [failed, setFailed] = useState<string[]>([]);
    const [error, setError] = useState('');
    const [limit, setLimit] = useState(24);
    const labels = useMemo(() => new Map(sources.map(s => [s.id, s.label])), [sources]);
    const entries = useMemo(() => feedEntries(items, labels), [items, labels]);
    const results = useMemo(() => {
        const matches = filterEntries(entries, filters, added);
        if (filters.source || filters.language) matches.sort((a, b) => Date.parse(b.manga.date) - Date.parse(a.manga.date));
        return matches;
    }, [entries, filters, added]);
    const days = useMemo(() => dateGroups(results.slice(0, limit), language), [results, limit, language]);
    const loading = request !== null;
    useEffect(() => {
        if (!active || request === null) return;
        const controller = new AbortController();
        setError('');
        void api
            .discoveryPage(feed, request, controller.signal)
            .then(result => {
                if (controller.signal.aborted) return;
                setFailed(result.failed);
                if (!result.items.length && result.failed.length && !result.hasMore) return;
                setItems(current => (request === 0 ? result.items : [...current, ...result.items]));
                setPage(request);
                setHasMore(result.hasMore);
                setLimit(current => (request === 0 ? 24 : current + 24));
            })
            .catch((cause: unknown) => {
                if (!controller.signal.aborted) setError(apiErrorText(cause, t));
            })
            .finally(() => {
                if (!controller.signal.aborted) setRequest(null);
            });
        return () => controller.abort();
    }, [active, feed, request, t]);
    if (!active) return null;
    return (
        <div className="space-y-5">
            <FilterBar entries={entries} value={filters} onChange={setFilters}>
                <div className="flex h-10 items-center gap-0.5 rounded-[10px] border border-line bg-surface p-1">
                    {([false, true] as const).map(row => {
                        const title = t(row ? 'library.viewList' : 'library.viewGrid');
                        return (
                            <button
                                type="button"
                                key={title}
                                aria-label={title}
                                title={title}
                                aria-pressed={row === list}
                                onClick={() => setList(row)}
                                className="grid size-8 place-items-center rounded-md text-muted hover:text-fg aria-pressed:bg-accent/10 aria-pressed:text-accent-soft"
                            >
                                {row ? <IconList size={16} /> : <IconGrid size={15} />}
                            </button>
                        );
                    })}
                </div>
                <IconButton title={t('discover.refreshFeed')} disabled={loading} onClick={() => setRequest(0)}>
                    <IconRefresh size={15} />
                </IconButton>
            </FilterBar>
            {(error || failed.length > 0) && (
                <div role="status" className="flex flex-wrap items-center justify-between gap-2 text-sm text-amber-300">
                    {error || t('discover.failedFeeds', { sources: failed.map(id => labels.get(id) ?? id).join(', ') })}
                    <Button small variant="ghost" disabled={loading} onClick={() => setRequest(0)}>
                        {t('setup.retry')}
                    </Button>
                </div>
            )}
            {days.map(([day, group]) => (
                <section key={day} className="space-y-3">
                    <h3 className="flex items-center gap-2 font-display text-lg font-semibold tracking-tight">
                        {feed === 'newSeries' && `${t('discover.addedSeries')} · `}
                        {day === 'today' || day === 'yesterday' ? t(`discover.${day}`) : day}
                        <span className="rounded-md bg-white/5 px-1.5 py-0.5 font-sans text-[11px] text-muted">{group.length}</span>
                    </h3>
                    <div className={list ? 'grid gap-3 md:grid-cols-2' : gridClassName('grid')}>
                        {group.map(entry => (
                            <FeedCard
                                key={entry.key}
                                entry={entry}
                                latest={feed === 'latest'}
                                list={list}
                                added={added}
                                addingKey={props.addingKey}
                                time={clock.format(new Date(entry.manga.date))}
                                onChapters={props.onChapters}
                                onCompare={props.onCompare}
                                onFollow={props.onFollow}
                            />
                        ))}
                    </div>
                </section>
            ))}
            {!results.length && !loading && !error && !failed.length && (
                <EmptyState title={t('discover.noMatch')} hint={t('discover.filtersHint')}>
                    {filters.title.trim() && (
                        <Button
                            variant="ghost"
                            className="max-w-full [&>span]:whitespace-normal [&>span]:wrap-anywhere"
                            onClick={() => onSearch(filters.title.trim())}
                        >
                            {t('discover.searchAll', { title: filters.title.trim() })}
                        </Button>
                    )}
                </EmptyState>
            )}
            {loading ? (
                <div role="status" className="flex items-center justify-center gap-2 py-4 text-sm text-muted">
                    <Spinner />
                    {t('common.loading')}
                </div>
            ) : (
                (hasMore || results.length > limit) && (
                    <div className="flex justify-center">
                        <Button variant="ghost" onClick={() => (results.length > limit ? setLimit(limit + 24) : setRequest(page + 1))}>
                            {t('discover.loadMore')}
                        </Button>
                    </div>
                )
            )}
        </div>
    );
}

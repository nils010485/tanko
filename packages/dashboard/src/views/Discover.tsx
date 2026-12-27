/**
 * Discover view: searchable source picker with health statuses, broken-source
 * hiding, manga search and follow (monitor-only or with the whole backlog).
 */

import type { ChapterDto, DiscoveryFeed, DiscoveryOptionsDto, GlobalSearchStatusDto, MangaDto, SourceDto } from '@tanko/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DuplicateTarget } from '../components/discover/DuplicateDialog.js';
import { FeedPanel } from '../components/discover/FeedPanel.js';
import {
    ChaptersModal,
    CompareDialog,
    DuplicateDialog,
    FollowDialog,
    GlobalResults,
    SearchBox,
    SearchResults,
    SourcePicker
} from '../components/discover/index.js';
import { IconAlert, IconEyeOff, IconGitHub, IconRefresh, IconSearch, IconSliders, IconX } from '../components/icons.js';
import { PagePreview } from '../components/PagePreview.js';
import { useToast } from '../components/toast.js';
import { Button, Card, EmptyState, ErrorDetail, Spinner } from '../components/ui.js';
import { useI18n } from '../i18n/index.js';
import { api, apiErrorText, RequestError } from '../lib/api.js';
import { useOnSourcesVersion, useUnmounted } from '../lib/hooks.js';
import { hideBrokenSources, recheckAllSources, sourceRank } from '../lib/sources.js';
import { safeStorage } from '../lib/storage.js';

/** Canonical URL of a search result, when the connector exposes one (some use
 *  the manga id itself as a link). */
function mangaUrlOf(manga: MangaDto): string | undefined {
    return manga.url || (typeof manga.id === 'string' && manga.id.startsWith('http') ? manga.id : undefined);
}

/** Remembered "last used source" for the next visit (see the initial pick below). */
const LAST_SOURCE_KEY = 'tanko.discover.sourceId';
/** Recent committed searches, shown as suggestions under the query input. */
const HISTORY_KEY = 'tanko.discover.history';

function rememberSource(id: string) {
    try {
        localStorage.setItem(LAST_SOURCE_KEY, id);
    } catch {
        // storage unavailable (private mode & co): the pick stays session-only
    }
}

function loadHistory(): string[] {
    try {
        const raw: unknown = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '[]');
        return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string').slice(0, 10) : [];
    } catch {
        return [];
    }
}

function recordHistory(query: string): string[] {
    const next = [query, ...loadHistory().filter(item => item !== query)].slice(0, 10);
    try {
        localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
    } catch {
        // private mode & co: keep the session list only
    }
    return next;
}

function decodeHashQuery(raw: string): string {
    try {
        return decodeURIComponent(raw);
    } catch {
        return '';
    }
}

function ErrorCard({ error, onDismiss }: { error: string; onDismiss: () => void }) {
    return (
        <Card className="flex items-start gap-3 border-red-500/40 bg-red-500/5 p-3 text-sm text-red-300">
            <IconAlert size={16} className="mt-0.5 flex-none text-red-400" />
            <ErrorDetail error={error} className="min-w-0 flex-1" />
            <button type="button" onClick={onDismiss} className="ml-auto text-red-400/70 hover:text-red-300">
                <IconX size={14} />
            </button>
        </Card>
    );
}

/** Keep the query in the hash so a search is shareable (#/discover?q=…) without polluting the history. */
const syncSearchUrl = (query: string) => {
    window.history.replaceState(null, '', query ? `#/discover?q=${encodeURIComponent(query)}` : '#/discover');
};

export default function Discover({
    onAddedToLibrary,
    onOpenSeries,
    sourcesVersion
}: {
    onAddedToLibrary: () => void;
    onOpenSeries?: (id: number) => void;
    sourcesVersion: number;
}) {
    const [sources, setSources] = useState<SourceDto[]>([]);
    const [options, setOptions] = useState<DiscoveryOptionsDto | null>(null);
    const [tab, setTab] = useState<'searchTab' | DiscoveryFeed>('searchTab');
    const feeds: DiscoveryFeed[] = [];
    if (options?.showLatestChapters) feeds.push('latest');
    if (options?.showNewSeries) feeds.push('newSeries');
    const [showHidden, setShowHidden] = useState(false);
    const [comboOpen, setComboOpen] = useState(false);
    const [sourceQuery, setSourceQuery] = useState('');
    const [sourceId, setSourceId] = useState('');
    const [scope, setScope] = useState<'source' | 'global'>('source');
    const [rechecking, setRechecking] = useState(false);
    const [hidingBroken, setHidingBroken] = useState(false);

    const [query, setQuery] = useState('');
    const [results, setResults] = useState<{ query: string; mangas: MangaDto[] } | null>(null);
    /** Truncation signals of the last single-source search (display cap, language drops). */
    const [resultMeta, setResultMeta] = useState<{ total: number; hiddenByLanguage: number } | null>(null);
    const [searching, setSearching] = useState(false);
    const [searchError, setSearchError] = useState('');
    const [globalStatus, setGlobalStatus] = useState<GlobalSearchStatusDto | null>(null);
    const [globalSearching, setGlobalSearching] = useState(false);
    const [globalError, setGlobalError] = useState('');
    // lifted (not inside GlobalResults): the component unmounts between searches and must keep its open/collapsed state
    const [showMisses, setShowMisses] = useState(false);
    /** Generation counter for global searches: a run only touches the state while its generation is current (stop, replace, unmount bump it). */
    const globalSeq = useRef(0);
    /** Id of the running global-search job (null = none), cancelled on stop/replace/unmount. */
    const globalJobId = useRef<number | null>(null);
    /** Ignore single-source responses that resolve after a newer search replaced them. */
    const searchSeq = useRef(0);
    /** Aborts the in-flight single-source fetch (stop button, replace, unmount). */
    const searchAbort = useRef<AbortController | null>(null);
    const [history, setHistory] = useState<string[]>(loadHistory);

    const searchInputRef = useRef<HTMLInputElement>(null);

    const [selected, setSelected] = useState<MangaDto | null>(null);
    const [selectedInstances, setSelectedInstances] = useState<MangaDto[]>([]);
    const [chapters, setChapters] = useState<ChapterDto[] | null>(null);
    const [chaptersError, setChaptersError] = useState('');
    const [preview, setPreview] = useState<string[] | null>(null);
    const [previewTitle, setPreviewTitle] = useState('');
    const [previewLoading, setPreviewLoading] = useState(false);
    const [previewError, setPreviewError] = useState('');
    const [addingKey, setAddingKey] = useState<string | null>(null);
    const [added, setAdded] = useState<Map<string, number>>(new Map());
    const [followTarget, setFollowTarget] = useState<MangaDto | null>(null);
    const [followCount, setFollowCount] = useState<number | null>(null);
    const [duplicate, setDuplicate] = useState<DuplicateTarget | null>(null);
    const [duplicateBusy, setDuplicateBusy] = useState(false);
    const [compare, setCompare] = useState<MangaDto[] | null>(null);
    const comboRef = useRef<HTMLDivElement>(null);
    const toast = useToast();
    const { t } = useI18n();
    const unmounted = useUnmounted();
    /** Ignore page responses that resolve after the preview was closed or replaced. */
    const previewSeq = useRef(0);
    const chaptersSeq = useRef(0);
    const closePreview = () => {
        previewSeq.current++;
        setPreview(null);
        setPreviewLoading(false);
    };

    // Ctrl+K / Cmd+K focuses the search input from anywhere in the view
    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
                event.preventDefault();
                setTab('searchTab');
                requestAnimationFrame(() => searchInputRef.current?.focus());
            }
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, []);

    const optionsRequest = useRef<AbortController | null>(null);
    const refreshOptions = useCallback(async () => {
        optionsRequest.current?.abort();
        const controller = new AbortController();
        optionsRequest.current = controller;
        try {
            const next = await api.discoveryOptions(controller.signal);
            if (controller.signal.aborted) return;
            setOptions(next);
            setTab(current => ((current === 'latest' && !next.showLatestChapters) || (current === 'newSeries' && !next.showNewSeries) ? 'searchTab' : current));
        } catch (error) {
            if (!controller.signal.aborted) toast.error((error as Error).message);
        }
    }, [toast]);
    useEffect(() => {
        void refreshOptions();
        return () => optionsRequest.current?.abort();
    }, [refreshOptions]);
    useOnSourcesVersion(sourcesVersion, refreshOptions);

    const refreshSources = useCallback(async () => {
        const list = await api.sources();
        setSources(list);
        return list;
    }, []);

    // biome-ignore lint/correctness/useExhaustiveDependencies: mount-only deep-link run; runSearch would retrigger it
    useEffect(() => {
        let active = true;
        refreshSources()
            .then(list => {
                if (!active) return;
                const visible = list.filter(source => !source.hidden);
                const lastUsed = safeStorage.get(LAST_SOURCE_KEY);
                const preferred =
                    visible.find(source => source.id === lastUsed) ||
                    visible.find(source => source.kind === 'native') ||
                    visible.find(source => source.health === 'ok') ||
                    visible[0];
                // deep-link #/discover?q=…: prefill and run once a source is picked
                const hashQuery = /[?&]q=([^&]*)/.exec(window.location.hash);
                const urlQuery = hashQuery ? decodeHashQuery(hashQuery[1] ?? '').trim() : '';
                if (urlQuery) {
                    setQuery(urlQuery);
                    setHistory(recordHistory(urlQuery));
                }
                if (preferred) {
                    setSourceId(preferred.id);
                    if (urlQuery) {
                        void runSearch(urlQuery, preferred.id);
                    }
                }
            })
            .catch((error: unknown) => {
                if (active) toast.error((error as Error).message);
            });
        return () => {
            active = false;
        };
    }, [refreshSources, toast]);

    // pre-mark series already in the library: cards show "In library" right away
    // instead of the user discovering it through a 409 on follow
    useEffect(() => {
        void api
            .discoveryLinks()
            .then(links => {
                setAdded(current => {
                    const next = new Map(current);
                    for (const entry of links) next.set(`${entry.sourceId}:${entry.mangaId}`, entry.entryId);
                    return next;
                });
            })
            .catch((error: unknown) => toast.error((error as Error).message));
    }, [toast]);

    useOnSourcesVersion(sourcesVersion, refreshSources);
    useEffect(() => {
        if (!comboOpen) return;
        const onClick = (event: MouseEvent) => {
            if (comboRef.current && !comboRef.current.contains(event.target as Node)) {
                setComboOpen(false);
            }
        };
        document.addEventListener('mousedown', onClick);
        return () => document.removeEventListener('mousedown', onClick);
    }, [comboOpen]);

    // stop the global-search polling loop and the server-side fan-out on unmount
    // biome-ignore lint/correctness/useExhaustiveDependencies: unmount-only cleanup; the helpers read refs
    useEffect(() => {
        return () => {
            ++globalSeq.current;
            if (globalJobId.current !== null) {
                cancelGlobalJob();
            }
            searchAbort.current?.abort();
            if (incrementalTimer.current !== null) {
                clearTimeout(incrementalTimer.current);
            }
        };
    }, []);
    const matchingSources = useMemo(() => {
        const base = showHidden ? sources : sources.filter(source => !source.hidden);
        const needle = sourceQuery.trim().toLowerCase();
        const filtered = needle ? base.filter(source => source.label.toLowerCase().includes(needle) || source.id.toLowerCase().includes(needle)) : base;
        return [...filtered].sort((a, b) => sourceRank(a) - sourceRank(b) || a.label.localeCompare(b.label));
    }, [sources, sourceQuery, showHidden]);
    const visibleSources = useMemo(() => matchingSources.slice(0, 40), [matchingSources]);

    const currentSource = useMemo(() => sources.find(source => source.id === sourceId), [sources, sourceId]);
    const { hiddenCount, brokenCount } = useMemo(() => {
        let hidden = 0;
        let broken = 0;
        for (const source of sources) {
            if (source.hidden) hidden++;
            else if (source.health === 'error') broken++;
        }
        return { hiddenCount: hidden, brokenCount: broken };
    }, [sources]);

    const hideBroken = async () => {
        setHidingBroken(true);
        try {
            await hideBrokenSources({ refreshSources, onError: message => toast.error(message) });
        } finally {
            setHidingBroken(false);
        }
    };
    const recheckAll = async () => {
        setRechecking(true);
        try {
            await recheckAllSources({ refreshSources, cancelled: () => unmounted.current, onError: message => toast.error(message) });
        } finally {
            setRechecking(false);
        }
    };

    /** Cancel the server-side global-search job, if one is running. */
    const cancelGlobalJob = () => {
        const jobId = globalJobId.current;
        if (jobId !== null) {
            globalJobId.current = null;
            void api.cancelGlobalSearch(jobId).catch(() => undefined);
        }
    };

    const runSearch = async (explicitQuery?: string, explicitSourceId?: string) => {
        const searched = (explicitQuery ?? query).trim();
        const searchedSource = explicitSourceId ?? sourceId;
        if (!searchedSource || !searched) return;
        ++globalSeq.current; // a single-source search replaces the global one
        cancelGlobalJob();
        setGlobalSearching(false);
        setGlobalStatus(null);
        setGlobalError('');
        searchAbort.current?.abort();
        const controller = new AbortController();
        searchAbort.current = controller;
        const seq = ++searchSeq.current;
        setSearching(true);
        setSearchError('');
        setResults(null);
        setResultMeta(null);
        setSelected(null);
        setChapters(null);
        setCompare(null);
        try {
            const { mangas, total, hiddenByLanguage } = await api.search(searchedSource, searched, controller.signal);
            if (seq !== searchSeq.current) return; // a newer search replaced this one
            setResults({ query: searched, mangas });
            setResultMeta({ total, hiddenByLanguage });
        } catch (error) {
            if (seq !== searchSeq.current) return; // aborted or replaced: not an error to show
            setSearchError(apiErrorText(error, t));
        } finally {
            if (seq === searchSeq.current) {
                setSearching(false);
            }
        }
    };

    // global (all visible sources) search: start then poll; sources answer as
    // their cache/endpoint allows and groups render progressively
    const runGlobalSearch = async (explicitQuery?: string) => {
        const searched = (explicitQuery ?? query).trim();
        if (!searched) return;
        const run = ++globalSeq.current;
        cancelGlobalJob();
        searchAbort.current?.abort(); // the global search replaces an in-flight single-source one
        ++searchSeq.current; // …which must not reset the state when its fetch aborts
        setSearching(false);
        setGlobalSearching(true);
        setGlobalError('');
        setGlobalStatus(null);
        setSearchError('');
        setResults(null);
        setResultMeta(null);
        setSelected(null);
        setChapters(null);
        setCompare(null);
        try {
            const { jobId, targets } = await api.searchAll(searched);
            if (run !== globalSeq.current) {
                void api.cancelGlobalSearch(jobId).catch(() => undefined);
                return;
            }
            globalJobId.current = jobId;
            setGlobalStatus({ jobId, query: searched, total: targets, completed: 0, done: false, results: [] });
            let pollFailures = 0;
            let since = 0;
            for (;;) {
                await new Promise(resolve => setTimeout(resolve, 1200));
                if (run !== globalSeq.current) {
                    return;
                }
                let status: GlobalSearchStatusDto | null = null;
                try {
                    status = await api.globalSearch(jobId, since);
                    if (run !== globalSeq.current) {
                        return;
                    }
                    pollFailures = 0;
                } catch (error) {
                    if (run !== globalSeq.current) {
                        return;
                    }
                    // 404 = the server purged the job (restart): keep what we have
                    if (error instanceof RequestError && error.status === 404) {
                        return;
                    }
                    // network hiccup: tolerate a few, then stop and surface it
                    if (++pollFailures >= 3) {
                        setGlobalError(apiErrorText(error, t));
                        return;
                    }
                }
                if (status) {
                    // results are append-only: the poll only carries the delta
                    since += status.results.length;
                    setGlobalStatus(prev => (prev ? { ...status, results: [...prev.results, ...status.results] } : status));
                    if (status.done) {
                        return;
                    }
                }
            }
        } catch (error) {
            if (run === globalSeq.current) {
                setGlobalError(apiErrorText(error, t));
            }
        } finally {
            if (run === globalSeq.current) {
                globalJobId.current = null;
                setGlobalSearching(false);
            }
        }
    };

    const stopGlobalSearch = () => {
        ++globalSeq.current; // the polling loop stops on the next tick without touching the state
        cancelGlobalJob(); // really stop the server-side fan-out, not just the polling
        setGlobalSearching(false);
        // no further poll will run: flag the visible snapshot ourselves
        setGlobalStatus(current => (current ? { ...current, cancelled: true } : current));
    };

    const stopSourceSearch = () => {
        ++searchSeq.current; // the aborted runSearch must not touch the state anymore
        searchAbort.current?.abort();
        searchAbort.current = null;
        setSearching(false);
    };

    // the stop button is shown while either search runs: stop what actually runs,
    // not what the scope toggle currently points at
    const stopSearch = () => {
        if (searching) {
            stopSourceSearch();
        }
        if (globalSearching) {
            stopGlobalSearch();
        }
    };

    const runScopedSearch = scope === 'global' ? runGlobalSearch : runSearch;

    /** Pending debounced incremental search (see onQueryInput). */
    const incrementalTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const cancelIncremental = () => {
        if (incrementalTimer.current !== null) {
            clearTimeout(incrementalTimer.current);
            incrementalTimer.current = null;
        }
    };
    const resetSearch = () => {
        cancelIncremental();
        stopSearch();
        setResults(null);
        setResultMeta(null);
        setGlobalStatus(null);
        setGlobalError('');
        setSearchError('');
    };

    // incremental search: typing in "this source" scope auto-searches after a
    // short debounce (explicitQuery keeps the freshest value, not the stale
    // state closure); the global fan-out stays explicit (Enter only)
    const onQueryInput = (value: string) => {
        setQuery(value);
        const trimmed = value.trim();
        if (!trimmed) {
            resetSearch();
            syncSearchUrl('');
            return;
        }
        cancelIncremental();
        if (scope === 'source' && sourceId && trimmed.length >= 2) {
            incrementalTimer.current = setTimeout(() => {
                incrementalTimer.current = null;
                void runSearch(value);
            }, 400);
        }
    };
    const submitSearch = (value: string) => {
        setQuery(value);
        cancelIncremental();
        setHistory(recordHistory(value));
        syncSearchUrl(value);
        void runScopedSearch(value);
    };

    const suggestions = useMemo(() => {
        const needle = query.trim().toLowerCase();
        const list = needle ? history.filter(item => item.toLowerCase().includes(needle) && item.toLowerCase() !== needle) : history;
        return list.slice(0, 6);
    }, [history, query]);

    const sourceResults = useMemo(
        () =>
            results?.mangas.map(manga => ({
                key: `${manga.sourceId}:${manga.id}`,
                manga,
                instances: [manga],
                sourceLabel: currentSource?.label ?? manga.sourceId,
                alsoOn: []
            })) ?? [],
        [results, currentSource]
    );

    // honesty note above the results grid: display cap + preferred-language drops
    const truncationNote = useMemo(() => {
        const total = resultMeta?.total ?? 0;
        const hidden = resultMeta?.hiddenByLanguage ?? 0;
        if (sourceResults.length === 0 || (total <= sourceResults.length && hidden <= 0)) {
            return null;
        }
        return (
            <p className="mb-3 text-xs text-faint">
                {total > sourceResults.length ? t('discover.resultsTruncated', { shown: sourceResults.length, total }) : null}
                {total > sourceResults.length && hidden > 0 ? ', ' : null}
                {hidden > 0 ? t('discover.resultsHiddenByLanguage', { n: hidden }) : null}
            </p>
        );
    }, [sourceResults, resultMeta, t]);

    const openChapters = async (manga: MangaDto, instances: MangaDto[] = [manga]) => {
        const seq = ++chaptersSeq.current;
        setSelected(manga);
        setSelectedInstances(instances);
        setChapters(null);
        setChaptersError('');
        try {
            const list = await api.chapters(manga.sourceId, manga.id, manga.title);
            if (seq === chaptersSeq.current) setChapters(list);
        } catch (error) {
            if (seq !== chaptersSeq.current) return;
            setChapters([]);
            setChaptersError(apiErrorText(error, t));
        }
    };

    const openPreview = async (chapter: ChapterDto) => {
        if (!selected) {
            return;
        }
        const seq = ++previewSeq.current;
        setPreviewTitle(chapter.title);
        setPreview(null);
        setPreviewError('');
        setPreviewLoading(true);
        try {
            const result = await api.pages(selected.sourceId, selected.id, chapter.id, selected.title, chapter.title);
            if (previewSeq.current !== seq) return; // closed or replaced meanwhile
            setPreview(result.pages || []);
        } catch (error) {
            if (previewSeq.current !== seq) return;
            setPreview([]);
            setPreviewError((error as Error).message);
        } finally {
            if (previewSeq.current === seq) {
                setPreviewLoading(false);
            }
        }
    };

    /** Open the follow dialog; the chapter count (when known) sizes the "grab" option.
     *  The ref guards against a slow count resolving after the user switched targets. */
    const followCountFor = useRef<string | null>(null);
    const openFollowChoice = (manga: MangaDto) => {
        const key = `${manga.sourceId}:${manga.id}`;
        followCountFor.current = key;
        setFollowTarget(manga);
        if (selected && `${selected.sourceId}:${selected.id}` === key && chapters) {
            setFollowCount(chapters.length);
            return;
        }
        setFollowCount(null);
        api.chapters(manga.sourceId, manga.id, manga.title)
            .then(list => {
                if (followCountFor.current === key) {
                    setFollowCount(list.length);
                }
            })
            .catch(() => {
                if (followCountFor.current === key) {
                    setFollowCount(null);
                }
            });
    };

    const followManga = async (manga: MangaDto, backlog: 'ignore' | 'grab', force = false) => {
        const key = `${manga.sourceId}:${manga.id}`;
        setAddingKey(key);
        try {
            const result = await api.addToLibrary({
                sourceId: manga.sourceId,
                mangaId: manga.id,
                title: manga.title,
                url: mangaUrlOf(manga),
                thumbnail: manga.thumbnail,
                autoDownload: true,
                backlog,
                force
            });
            setAdded(current => new Map(current).set(key, result.entry.id));
            toast.success(
                backlog === 'grab'
                    ? t('discover.addedGrabbing', { title: manga.title, n: result.queued ?? 0 })
                    : t('discover.addedMonitoring', { title: manga.title })
            );
            onAddedToLibrary();
            setFollowTarget(null);
        } catch (error) {
            if (error instanceof RequestError && error.status === 409 && error.body?.existingEntry) {
                // duplicate guard: offer link-as-alternative vs separate entry
                setDuplicate({ manga, backlog, existing: error.body.existingEntry });
                setFollowTarget(null);
            } else {
                toast.error((error as Error).message);
            }
        } finally {
            setAddingKey(null);
        }
    };

    /** Link the duplicate provenance to the tracked entry instead of creating
     *  a second one: one work, one entry - the failover prefers the link. */
    const linkDuplicate = async () => {
        if (duplicate === null) {
            return;
        }
        const { manga, existing } = duplicate;
        setDuplicateBusy(true);
        try {
            await api.linkSource(existing.id, { sourceId: manga.sourceId, mangaId: manga.id, title: manga.title, url: mangaUrlOf(manga) });
            setAdded(current => new Map(current).set(`${manga.sourceId}:${manga.id}`, existing.id));
            const sourceLabel = sources.find(candidate => candidate.id === manga.sourceId)?.label ?? manga.sourceId;
            toast.success(t('discover.duplicateLinked', { title: existing.title, source: sourceLabel }));
            setDuplicate(null);
        } catch (error) {
            toast.error((error as Error).message);
        } finally {
            setDuplicateBusy(false);
        }
    };

    /** Force a separate entry: genuinely different works sharing a title. */
    const forceDuplicate = async () => {
        if (duplicate === null) {
            return;
        }
        const { manga, backlog } = duplicate;
        setDuplicateBusy(true);
        try {
            await followManga(manga, backlog, true);
            setDuplicate(null);
        } finally {
            setDuplicateBusy(false);
        }
    };

    /** Queue chapters ad-hoc (single or batch) with feedback; a tracked series
     *  gets its chapter statuses updated server-side. */
    const enqueueChapters = async (manga: MangaDto, list: ChapterDto[]) => {
        try {
            const result = await api.enqueue({
                sourceId: manga.sourceId,
                mangaId: manga.id,
                mangaTitle: manga.title,
                chapters: list.map(chapter => ({ id: chapter.id, title: chapter.title }))
            });
            toast.success(t('discover.chaptersQueued', { n: result.added + result.retried }));
        } catch (error) {
            toast.error((error as Error).message);
        }
    };

    return (
        <div className="space-y-6">
            <div className="flex items-center justify-between gap-2">
                <h2 className="font-display text-[26px] font-bold leading-tight sm:text-3xl">{t('discover.title')}</h2>
                <details
                    className="relative"
                    onBlur={event => {
                        if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
                    }}
                    onKeyDown={event => {
                        if (event.key === 'Escape') {
                            event.currentTarget.open = false;
                            event.currentTarget.querySelector('summary')?.focus();
                        }
                    }}
                >
                    <summary className="flex list-none items-center gap-2 rounded-lg px-2 py-2 text-[13px] text-muted hover:bg-surface hover:text-fg">
                        <IconSliders size={15} />
                        {t('nav.sources')}
                    </summary>
                    <div className="absolute right-0 z-30 mt-2 grid w-64 gap-2 rounded-xl border border-line bg-card p-3 shadow-xl animate-menu-in">
                        <a
                            href="https://github.com/nils010485/tanko"
                            target="_blank"
                            rel="noreferrer"
                            title={t('discover.githubHint')}
                            className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs text-faint transition-colors hover:bg-surface hover:text-fg"
                        >
                            <IconGitHub size={14} /> v{__APP_VERSION__}
                        </a>
                        <Button variant="ghost" small onClick={hideBroken} loading={hidingBroken} title={t('discover.hideBrokenHint')}>
                            <IconEyeOff size={14} /> {t('discover.hideBroken')} {brokenCount > 0 && `(${brokenCount})`}
                        </Button>
                        <Button variant="ghost" small onClick={recheckAll} loading={rechecking} title={t('discover.recheckAllHint')}>
                            <IconRefresh size={14} /> {t('discover.recheckAll')}
                        </Button>
                    </div>
                </details>
            </div>
            {feeds.length > 0 && (
                <div className="border-b border-line">
                    <nav aria-label={t('discover.title')} className="-mb-px flex justify-between gap-1 sm:justify-start">
                        {(['searchTab', ...feeds] as const).map(id => (
                            <button
                                type="button"
                                key={id}
                                aria-current={tab === id ? 'page' : undefined}
                                className={`min-h-11 border-b-2 py-2.5 text-xs font-medium transition-colors sm:px-4 sm:text-sm ${tab === id ? 'border-accent text-accent-soft' : 'border-transparent text-muted hover:border-faint hover:text-fg'}`}
                                onClick={() => {
                                    if (tab === id) return;
                                    cancelIncremental();
                                    stopSearch();
                                    setComboOpen(false);
                                    setTab(id);
                                }}
                            >
                                {t(`discover.${id}`)}
                            </button>
                        ))}
                    </nav>
                </div>
            )}
            {feeds.map(feed => {
                const ids = options?.sources.filter(source => source.feeds.includes(feed)).map(source => source.id) ?? [];
                if (!ids.length) return tab === feed ? <EmptyState key={feed} title={t('discover.noFeed')} hint={t('discover.noFeedHint')} /> : null;
                return (
                    <FeedPanel
                        key={JSON.stringify([feed, ids, options?.languages])}
                        feed={feed}
                        active={tab === feed}
                        sources={sources}
                        added={added}
                        addingKey={addingKey}
                        onChapters={openChapters}
                        onFollow={openFollowChoice}
                        onCompare={setCompare}
                        onSearch={title => {
                            setTab('searchTab');
                            setScope('global');
                            setQuery(title);
                            setHistory(recordHistory(title));
                            syncSearchUrl(title);
                            void runGlobalSearch(title);
                        }}
                    />
                );
            })}
            {tab === 'searchTab' && (
                <>
                    <div className="space-y-3">
                        <SearchBox
                            query={query}
                            onChange={onQueryInput}
                            onSearch={submitSearch}
                            onStop={() => {
                                cancelIncremental();
                                stopSearch();
                            }}
                            running={searching || globalSearching}
                            disabled={scope === 'source' && !sourceId}
                            suggestions={suggestions}
                            inputRef={searchInputRef}
                        />
                        <div className="flex flex-wrap items-center gap-3">
                            <div className="flex h-10 items-center rounded-[10px] border border-line bg-surface p-1 max-sm:w-full">
                                {(['global', 'source'] as const).map(mode => (
                                    <button
                                        key={mode}
                                        type="button"
                                        aria-pressed={scope === mode}
                                        className="h-full flex-1 whitespace-nowrap rounded-md px-3 text-[13px] text-muted hover:text-fg aria-pressed:bg-accent/10 aria-pressed:font-medium aria-pressed:text-accent-soft"
                                        onClick={() => {
                                            if (scope === mode) return;
                                            resetSearch();
                                            setComboOpen(false);
                                            setScope(mode);
                                        }}
                                    >
                                        {t(mode === 'global' ? 'discover.scopeGlobalShort' : 'discover.scopeSource')}
                                    </button>
                                ))}
                            </div>
                            {scope === 'source' && (
                                <SourcePicker
                                    sources={sources}
                                    visibleSources={visibleSources}
                                    moreCount={matchingSources.length - visibleSources.length}
                                    currentSource={currentSource}
                                    sourceId={sourceId}
                                    sourceQuery={sourceQuery}
                                    comboOpen={comboOpen}
                                    showHidden={showHidden}
                                    hiddenCount={hiddenCount}
                                    onToggle={() => {
                                        setComboOpen(open => !open);
                                        setSourceQuery('');
                                    }}
                                    onQuery={setSourceQuery}
                                    comboRef={comboRef}
                                    onPick={source => {
                                        cancelIncremental();
                                        setSourceId(source.id);
                                        rememberSource(source.id);
                                        setComboOpen(false);
                                        comboRef.current?.querySelector('button')?.focus();
                                        if (source.id !== sourceId) {
                                            resetSearch();
                                            if (query.trim()) void runSearch(query, source.id);
                                        }
                                    }}
                                    onToggleShowHidden={() => setShowHidden(value => !value)}
                                />
                            )}
                        </div>
                    </div>
                    {(searching || (globalSearching && !globalStatus)) && (
                        <div role="status" className="flex items-center gap-2 text-sm text-muted">
                            <Spinner />
                            {t('common.loading')}
                        </div>
                    )}
                    {searchError && <ErrorCard error={searchError} onDismiss={() => setSearchError('')} />}
                    {results === null && !globalStatus && !searching && !globalSearching && !searchError && !globalError && (
                        <EmptyState title={t('discover.startTitle')} hint={t('discover.startHint')} icon={<IconSearch size={28} />} />
                    )}

                    {results && sourceResults.length === 0 && <EmptyState title={t('discover.noResults')} hint={t('discover.noResultsHint')} />}
                    {results && sourceResults.length > 0 && (
                        <>
                            {truncationNote}
                            <SearchResults
                                query={results.query}
                                results={sourceResults}
                                added={added}
                                addingKey={addingKey}
                                onChapters={openChapters}
                                onFollow={openFollowChoice}
                            />
                        </>
                    )}

                    {globalError && <ErrorCard error={globalError} onDismiss={() => setGlobalError('')} />}

                    {globalStatus && (
                        <GlobalResults
                            globalStatus={globalStatus}
                            globalSearching={globalSearching}
                            added={added}
                            addingKey={addingKey}
                            showMisses={showMisses}
                            onToggleMisses={() => setShowMisses(open => !open)}
                            onChapters={openChapters}
                            onFollow={openFollowChoice}
                            onCompare={setCompare}
                        />
                    )}
                </>
            )}
            {selected && (
                <ChaptersModal
                    selected={selected}
                    instances={selectedInstances}
                    sources={sources}
                    chapters={chapters}
                    chaptersError={chaptersError}
                    added={added}
                    addingKey={addingKey}
                    onOpenSeries={id => onOpenSeries?.(id)}
                    onClose={() => {
                        chaptersSeq.current++;
                        setSelected(null);
                    }}
                    onFollow={openFollowChoice}
                    onChaptersOf={manga => void openChapters(manga, selectedInstances)}
                    onPreview={openPreview}
                    onEnqueue={enqueueChapters}
                />
            )}
            <PagePreview
                open={previewLoading || preview !== null}
                title={previewTitle}
                pages={preview}
                loading={previewLoading}
                error={previewError}
                sourceId={selected ? selected.sourceId : sourceId}
                onClose={closePreview}
            />
            {followTarget !== null && (
                <FollowDialog
                    followTarget={followTarget}
                    followCount={followCount}
                    addingKey={addingKey}
                    onFollow={followManga}
                    onClose={() => setFollowTarget(null)}
                />
            )}
            {duplicate !== null && (
                <DuplicateDialog
                    target={duplicate}
                    busy={duplicateBusy}
                    onLink={() => void linkDuplicate()}
                    onForce={() => void forceDuplicate()}
                    onClose={() => setDuplicate(null)}
                />
            )}
            {compare !== null && (
                <CompareDialog
                    instances={compare}
                    sources={sources}
                    added={added}
                    addingKey={addingKey}
                    onClose={() => setCompare(null)}
                    onFollow={openFollowChoice}
                    onChapters={(manga, instances) => {
                        setCompare(null);
                        void openChapters(manga, instances);
                    }}
                />
            )}
        </div>
    );
}

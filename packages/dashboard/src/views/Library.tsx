/**
 * Library view (Sonarr-like): tracked series with follow toggle, new-chapter
 * badges, on-demand check / download-new / remove, bulk selection, migration
 * review and hidden-series management.
 * Async actions live in `useLibraryActions`, the toolbar in `LibraryToolbar`
 * and the loading placeholders in `LibrarySkeleton`; this view owns the
 * selection / filter / display state and composes everything.
 */
import type { LibraryEntryDto } from '@tanko/shared';
import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '../components/confirm.js';
import { IconArrowLeftRight, IconCheck, IconDownload, IconEyeOff, IconImport, IconLibrary, IconRefresh, IconSearch } from '../components/icons.js';
import { BulkActionBar } from '../components/library/BulkActionBar.js';
import type { EntryCardHandlers, EntryCardState } from '../components/library/EntryCard.js';
import { EntryGridCard, EntryListRow } from '../components/library/EntryCard.js';
import { BulkRemoveDialog, RemoveEntryDialog } from '../components/library/EntryDialogs.js';
import { LibrarySkeleton } from '../components/library/LibrarySkeleton.js';
import { LibraryToolbar } from '../components/library/LibraryToolbar.js';
import { useLibraryActions } from '../components/library/useLibraryActions.js';
import { MigrationBanner } from '../components/MigrationBanner.js';
import { MigrationModal } from '../components/MigrationModal.js';
import { Badge, Button, EmptyState, ErrorBanner } from '../components/ui.js';
import { useI18n } from '../i18n/index.js';
import { useLongPress } from '../lib/hooks.js';
import {
    type DisplayPrefs,
    FILTER_IDS,
    FILTER_PREDS,
    type FilterId,
    gridClassName,
    loadPrefs,
    loadView,
    PREFS_KEY,
    SORTERS,
    type SortKey,
    VIEW_KEY,
    type ViewMode
} from '../lib/library-filters.js';
import { safeStorage } from '../lib/storage.js';

export default function Library({
    library,
    loaded,
    libraryError,
    refreshLibrary,
    focusFilter,
    onFocusFilterDone,
    onOpenSeries,
    onNavigateTab
}: {
    library: LibraryEntryDto[];
    loaded: boolean;
    libraryError: string;
    refreshLibrary: () => Promise<void>;
    focusFilter?: string | null;
    onFocusFilterDone?: () => void;
    onOpenSeries?: (id: number) => void;
    onNavigateTab?: (tab: 'discover' | 'import') => void;
}) {
    const [filter, setFilter] = useState('');
    const deferredFilter = useDeferredValue(filter);
    const [showHidden, setShowHidden] = useState(false);
    const [migrationOpen, setMigrationOpen] = useState(false);
    const [migrationBannerHidden, setMigrationBannerHidden] = useState(false);
    const [selecting, setSelecting] = useState(false);
    const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
    const [sort, setSort] = useState<SortKey>('recent');
    const [view, setView] = useState<ViewMode>(loadView);
    const [activeFilters, setActiveFilters] = useState<Set<FilterId>>(new Set());
    const [prefs, setPrefs] = useState<DisplayPrefs>(loadPrefs);
    const [menuFor, setMenuFor] = useState<number | null>(null);
    /** True when this mount started from the loading state: the first grid reveal gets the staggered entrance. */
    const [stagger] = useState(!loaded);
    const menuRef = useRef<HTMLDivElement>(null);
    const { t, language } = useI18n();
    const [now, setNow] = useState(Date.now);
    useEffect(() => {
        if (!prefs.date) return;
        const timer = window.setInterval(() => setNow(Date.now()), 60000);
        return () => window.clearInterval(timer);
    }, [prefs.date]);
    const relative = useMemo(() => new Intl.RelativeTimeFormat(language, { style: 'short', numeric: 'auto' }), [language]);
    const elapsed = (iso: string) => {
        const minutes = Math.max(0, Math.floor((now - Date.parse(iso)) / 60000));
        if (minutes < 1) return relative.format(0, 'second');
        if (minutes < 60) return relative.format(-minutes, 'minute');
        if (minutes < 1440) return relative.format(-Math.floor(minutes / 60), 'hour');
        return relative.format(-Math.floor(minutes / 1440), 'day');
    };

    const toggleSelect = (id: number) =>
        setSelectedIds(current => {
            const next = new Set(current);
            if (next.has(id)) {
                next.delete(id);
            } else {
                next.add(id);
            }
            return next;
        });

    const exitSelection = () => {
        setSelecting(false);
        setSelectedIds(new Set());
    };

    const {
        busy,
        expanded,
        chapters,
        source,
        hiddenList,
        pendingRemove,
        setPendingRemove,
        pendingDisk,
        cancelPendingDisk,
        diskPath,
        pendingBulkRemove,
        setPendingBulkRemove,
        pendingRescan,
        setPendingRescan,
        bulkBusy,
        rematchAllBusy,
        rescanBusy,
        dlAllBusy,
        checkEntry,
        downloadNew,
        downloadAllNew,
        runBulk,
        hideEntry,
        askRemoveFromDisk,
        confirmRemoveFromDisk,
        rematchAllFailed,
        rescan,
        confirmRescan,
        restoreEntry,
        toggleFollow,
        togglePaused,
        rematch,
        confirmMigration,
        undoMigration,
        rollbackChapter,
        downloadChapter,
        openChapters
    } = useLibraryActions({ library, refreshLibrary, showHidden, selectedIds, exitSelection });

    useLayoutEffect(() => {
        if (menuFor === null) return;
        const trigger = menuRef.current;
        const panel = trigger?.querySelector('div');
        if (!trigger || !panel) return;
        const position = () => {
            const rect = trigger.getBoundingClientRect();
            panel.style.right = `${Math.min(0, rect.right - panel.offsetWidth - 12)}px`;
            const above = rect.top >= panel.offsetHeight + 8 || rect.bottom + panel.offsetHeight > window.innerHeight;
            panel.style.bottom = above ? '100%' : 'auto';
            panel.style.top = above ? 'auto' : '100%';
        };
        position();
        window.addEventListener('resize', position);
        return () => window.removeEventListener('resize', position);
    }, [menuFor]);

    // close a card's overflow menu on click-outside or Escape
    useEffect(() => {
        if (menuFor === null) return;
        const onClick = (event: MouseEvent) => {
            if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
                setMenuFor(null);
            }
        };
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                menuRef.current?.querySelector('button')?.focus();
                setMenuFor(null);
            }
        };
        document.addEventListener('mousedown', onClick);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onClick);
            document.removeEventListener('keydown', onKey);
        };
    }, [menuFor]);

    useEffect(() => {
        safeStorage.set(VIEW_KEY, view);
    }, [view]);
    useEffect(() => {
        safeStorage.set(PREFS_KEY, JSON.stringify(prefs));
    }, [prefs]);

    // long-press on a card or row enters selection mode and toggles that entry
    const longPress = useLongPress(!selecting, id => {
        setSelecting(true);
        toggleSelect(id);
    });

    const filtered = useMemo(() => {
        const active = FILTER_IDS.filter(id => activeFilters.has(id));
        const needle = deferredFilter.toLowerCase();
        return source
            .filter(entry => !needle || entry.title.toLowerCase().includes(needle) || (entry.aliases ?? []).some(alias => alias.toLowerCase().includes(needle)))
            .filter(entry => active.length === 0 || active.some(id => FILTER_PREDS[id](entry)))
            .sort(SORTERS[sort]);
    }, [source, deferredFilter, activeFilters, sort]);

    const failingCount = useMemo(() => {
        let count = 0;
        for (const entry of source) {
            if ((entry.checkFailures ?? 0) > 0) count++;
        }
        return count;
    }, [source]);

    const { pendingMigrations, totalNew } = useMemo(() => {
        const migrations: LibraryEntryDto[] = [];
        let fresh = 0;
        for (const entry of library) {
            if (entry.migrationSuggestion) migrations.push(entry);
            fresh += entry.newCount;
        }
        return { pendingMigrations: migrations, totalNew: fresh };
    }, [library]);

    // bulk actions only process the selection that is visible in the current list (visible vs hidden)
    const selectedInView = useMemo(
        () => (selecting ? source.reduce((count, entry) => count + (selectedIds.has(entry.id) ? 1 : 0), 0) : 0),
        [selecting, source, selectedIds]
    );
    const allInViewSelected = useMemo(
        () => selecting && filtered.length > 0 && filtered.every(entry => selectedIds.has(entry.id)),
        [selecting, filtered, selectedIds]
    );
    const toggleSelectAll = () =>
        setSelectedIds(current => {
            const next = new Set(current);
            for (const entry of filtered) {
                if (allInViewSelected) {
                    next.delete(entry.id);
                } else {
                    next.add(entry.id);
                }
            }
            return next;
        });

    const toggleFilter = (id: FilterId) =>
        setActiveFilters(current => {
            const next = new Set(current);
            if (next.has(id)) {
                next.delete(id);
            } else {
                next.add(id);
            }
            return next;
        });

    const updatePref = (key: keyof DisplayPrefs, value: boolean) => setPrefs(current => ({ ...current, [key]: value }));

    // clicking the sidebar "new" badge focuses the library on new chapters (consumed once)
    useEffect(() => {
        if (focusFilter !== 'new') return;
        setActiveFilters(new Set<FilterId>(['new']));
        onFocusFilterDone?.();
    }, [focusFilter, onFocusFilterDone]);

    const cardState: EntryCardState = { elapsed, busy, expandedId: expanded, chapters, selecting, selectedIds, showHidden, view, prefs, menuFor };
    const cardHandlers: EntryCardHandlers = {
        onCheck: checkEntry,
        onDownloadNew: downloadNew,
        onToggleChapters: openChapters,
        onRematch: rematch,
        onTogglePaused: togglePaused,
        onUndoMigration: undoMigration,
        onRestore: restoreEntry,
        onRemove: setPendingRemove,
        onToggleFollow: toggleFollow,
        onConfirmMigration: confirmMigration,
        onOpenSeries: id => onOpenSeries?.(id),
        onDownloadChapter: downloadChapter,
        onRollbackChapter: rollbackChapter,
        onToggleSelect: toggleSelect,
        onMenuFor: setMenuFor
    };

    return (
        <div className={`space-y-4 sm:space-y-6 ${prefs.actions ? '' : 'library-actions-hover'}`}>
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                    <h2 className="flex flex-wrap items-center gap-2 font-display text-[26px] leading-tight sm:text-3xl font-bold tracking-tight">
                        {t('library.title')}
                        {showHidden && <Badge tone="purple">{t('library.hiddenSeries')}</Badge>}
                    </h2>
                    <p className="mt-1 text-[13px] text-muted">
                        {library.length === 1 ? t('library.oneSeries') : t('library.seriesCount', { n: library.length })}
                        {totalNew > 0 && (
                            <>
                                {' · '}
                                <span className="font-medium text-accent-soft">
                                    {totalNew === 1 ? t('library.oneNewChapter') : t('library.newChaptersCount', { n: totalNew })}
                                </span>
                            </>
                        )}
                    </p>
                </div>
                <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto [&>button]:min-h-9 [&>button]:text-[13px] [&_svg]:size-4">
                    {failingCount > 0 && (
                        <Button small variant="ghost" onClick={rematchAllFailed} loading={rematchAllBusy} title={t('library.rematchFailedHint')}>
                            <IconSearch size={13} /> {t('library.rematchFailed', { n: failingCount })}
                        </Button>
                    )}
                    {pendingMigrations.length > 0 && migrationBannerHidden && (
                        <Button small variant="ghost" onClick={() => setMigrationOpen(true)} title={t('library.migrationProcessHint')}>
                            <IconArrowLeftRight size={13} /> {t('library.migrationProcess', { n: pendingMigrations.length })}
                        </Button>
                    )}
                    <Button small title={t('library.hidden')} variant={showHidden ? 'primary' : 'ghost'} onClick={() => setShowHidden(current => !current)}>
                        <IconEyeOff size={13} /> <span className="max-sm:sr-only">{t('library.hidden')}</span>
                        {hiddenList.length > 0 ? hiddenList.length : ''}
                    </Button>
                    {view === 'list' && (
                        <Button
                            small
                            variant={selecting ? 'primary' : 'ghost'}
                            onClick={() => (selecting ? exitSelection() : setSelecting(true))}
                            title={t('library.selectionHint')}
                        >
                            <IconCheck size={13} /> {t('library.selection')}
                        </Button>
                    )}
                    <Button small variant="ghost" onClick={rescan} loading={rescanBusy} title={t('library.rescanHint')}>
                        <IconRefresh size={13} /> <span className="max-sm:sr-only">{t('library.rescan')}</span>
                    </Button>
                    <Button
                        small
                        className="max-sm:grow"
                        onClick={downloadAllNew}
                        loading={dlAllBusy}
                        disabled={totalNew === 0}
                        title={t('library.downloadAllNewHint')}
                    >
                        <IconDownload size={13} /> {t('library.downloadAllNew')}
                        {totalNew > 0 && (
                            <span key={totalNew} className="animate-pop rounded-md bg-canvas/20 px-1.5 text-xs font-bold text-canvas">
                                {totalNew}
                            </span>
                        )}
                    </Button>
                </div>
            </div>

            {pendingMigrations.length > 0 && !migrationBannerHidden && (
                <MigrationBanner count={pendingMigrations.length} onReview={() => setMigrationOpen(true)} onLater={() => setMigrationBannerHidden(true)} />
            )}

            <LibraryToolbar
                filter={filter}
                onFilterChange={setFilter}
                sort={sort}
                onSortChange={setSort}
                view={view}
                onViewChange={setView}
                prefs={prefs}
                onPrefChange={updatePref}
                activeFilters={activeFilters}
                onToggleFilter={toggleFilter}
                onClearFilters={() => setActiveFilters(new Set())}
                countsSource={source}
            />

            {selecting && (
                <BulkActionBar
                    selectedInView={selectedInView}
                    allInViewSelected={allInViewSelected}
                    canSelectAll={filtered.length > 0}
                    showHidden={showHidden}
                    bulkBusy={bulkBusy}
                    onToggleSelectAll={toggleSelectAll}
                    onRunBulk={runBulk}
                    onRemoveSelected={() => setPendingBulkRemove(true)}
                    onExit={exitSelection}
                />
            )}

            {libraryError && <ErrorBanner message={libraryError} onRetry={refreshLibrary} />}

            {!loaded && !libraryError && <LibrarySkeleton view={view} />}

            {loaded && !libraryError && filtered.length === 0 && source.length === 0 && !showHidden && (
                <EmptyState title={t('library.noSeries')} hint={t('library.noSeriesHint')} icon={<IconLibrary size={28} />}>
                    <div className="flex flex-wrap items-center justify-center gap-2">
                        <Button small onClick={() => onNavigateTab?.('discover')}>
                            <IconSearch size={13} /> {t('library.emptyDiscoverCta')}
                        </Button>
                        <Button small variant="ghost" onClick={() => onNavigateTab?.('import')}>
                            <IconImport size={13} /> {t('library.emptyImportCta')}
                        </Button>
                    </div>
                </EmptyState>
            )}
            {loaded && !libraryError && filtered.length === 0 && source.length === 0 && showHidden && (
                <EmptyState title={t('library.noHidden')} hint={t('library.noHiddenHint')} icon={<IconEyeOff size={28} />} />
            )}
            {loaded && !libraryError && filtered.length === 0 && source.length > 0 && (
                <EmptyState title={t('library.noMatch')} icon={<IconSearch size={28} />} />
            )}

            {loaded && filtered.length > 0 && view === 'list' && (
                <div className="space-y-2">
                    {filtered.map(entry => (
                        <EntryListRow key={entry.id} entry={entry} state={cardState} handlers={cardHandlers} menuRef={menuRef} longPress={longPress} />
                    ))}
                </div>
            )}
            {loaded && filtered.length > 0 && view !== 'list' && (
                <div className={gridClassName(view)}>
                    {filtered.map((entry, index) => (
                        <EntryGridCard
                            key={entry.id}
                            entry={entry}
                            state={cardState}
                            handlers={cardHandlers}
                            menuRef={menuRef}
                            longPress={longPress}
                            riseDelay={stagger ? Math.min(index, 6) * 12 : undefined}
                        />
                    ))}
                </div>
            )}

            {pendingRemove !== null && (
                <RemoveEntryDialog entry={pendingRemove} onHide={hideEntry} onAskRemoveFromDisk={askRemoveFromDisk} onClose={() => setPendingRemove(null)} />
            )}

            {pendingBulkRemove && selecting && (
                <BulkRemoveDialog
                    count={selectedInView}
                    onDelete={disk => {
                        setPendingBulkRemove(false);
                        void runBulk('delete', disk);
                    }}
                    onClose={() => setPendingBulkRemove(false)}
                />
            )}

            <ConfirmDialog
                open={pendingDisk !== null}
                title={t('library.deleteTitle', { title: pendingDisk?.title ?? '' })}
                body={
                    diskPath ? (
                        <>
                            {t('library.deleteBodyPath')}
                            <code className="mt-1 block break-all rounded bg-canvas px-2 py-1 text-xs text-fg">{diskPath}</code>
                        </>
                    ) : (
                        t('library.deleteBodyGeneric')
                    )
                }
                confirmLabel={t('library.deleteEverything')}
                onConfirm={confirmRemoveFromDisk}
                onCancel={cancelPendingDisk}
            />
            <ConfirmDialog
                open={pendingRescan !== null}
                title={t('library.rescanTitle', { n: pendingRescan?.length ?? 0 })}
                body={
                    <ul className="max-h-60 space-y-1 overflow-y-auto text-sm">
                        {(pendingRescan ?? []).map(entry => (
                            <li key={entry.id} className="flex items-baseline justify-between gap-3">
                                <span className="truncate font-medium">{entry.title}</span>
                                <code className="truncate text-xs text-faint" title={entry.directory ?? undefined}>
                                    {entry.directory}
                                </code>
                            </li>
                        ))}
                    </ul>
                }
                confirmLabel={t('library.rescanConfirm')}
                onConfirm={confirmRescan}
                onCancel={() => setPendingRescan(null)}
            />
            <MigrationModal open={migrationOpen} entries={pendingMigrations} onClose={() => setMigrationOpen(false)} onChanged={refreshLibrary} />
        </div>
    );
}

/**
 * Library entry cards: the grid card and the list row, with their shared
 * pieces (status badges, stat line, action menus, migration banner,
 * chapters panel). All state stays in the Library view - the cards receive
 * it through `state` / `handlers`.
 */
import type { LibraryChapterDto, LibraryEntryDto } from '@tanko/shared';
import type React from 'react';
import { useState } from 'react';
import { useI18n } from '../../i18n/index.js';
import { chapterDownloadable } from '../../lib/chapters.js';
import type { DisplayPrefs, ViewMode } from '../../lib/library-filters.js';
import { progressOf, progressTone } from '../../lib/library-filters.js';
import { ChapterStatusBadge } from '../ChapterList.js';
import { Cover } from '../Cover.js';
import {
    IconBookmark,
    IconBookmarkFilled,
    IconCheck,
    IconDots,
    IconDownload,
    IconList,
    IconPause,
    IconPlay,
    IconRefresh,
    IconSearch,
    IconTrash,
    IconUndo,
    IconX
} from '../icons.js';
import { Badge, Button, IconButton, ProgressBar, Spinner, Toggle } from '../ui.js';

/** Interactions the cards trigger (implemented by the Library view). */
export interface EntryCardHandlers {
    onCheck(entry: LibraryEntryDto): void;
    onDownloadNew(entry: LibraryEntryDto): void;
    onToggleChapters(entry: LibraryEntryDto): void;
    onRematch(entry: LibraryEntryDto): void;
    onTogglePaused(entry: LibraryEntryDto): void;
    onUndoMigration(entry: LibraryEntryDto): void;
    onRestore(entry: LibraryEntryDto): void;
    onRemove(entry: LibraryEntryDto): void;
    onToggleFollow(entry: LibraryEntryDto, value: boolean): void;
    onConfirmMigration(entry: LibraryEntryDto, apply: boolean): void;
    onOpenSeries(id: number): void;
    onDownloadChapter(entry: LibraryEntryDto, chapter: LibraryChapterDto): void;
    onRollbackChapter(entry: LibraryEntryDto, chapter: LibraryChapterDto): void;
    onToggleSelect(id: number): void;
    onMenuFor(id: number | null): void;
}

/** Render state the cards read (owned by the Library view). */
export interface EntryCardState {
    elapsed(iso: string): string;
    busy: Record<string, boolean>;
    expandedId: number | null;
    chapters: LibraryChapterDto[] | null;
    selecting: boolean;
    selectedIds: Set<number>;
    showHidden: boolean;
    view: ViewMode;
    prefs: DisplayPrefs;
    menuFor: number | null;
}

interface EntryCardProps {
    entry: LibraryEntryDto;
    state: EntryCardState;
    handlers: EntryCardHandlers;
    menuRef: React.Ref<HTMLDivElement>;
    /** Long-press handlers spread on the card (selection mode entry point). */
    longPress(id: number): React.HTMLAttributes<HTMLElement>;
    /** Stagger delay (ms) for the entrance animation; only the Library grid sets it, on first reveal. */
    riseDelay?: number;
}

function statusBadges(entry: LibraryEntryDto, t: ReturnType<typeof useI18n>['t']) {
    return (
        <>
            {entry.newCount > 0 && (
                <span key={entry.newCount} className="animate-pop rounded-md bg-accent px-1.5 py-0.5 text-[11px] font-bold text-canvas shadow-lg">
                    +{entry.newCount}
                </span>
            )}
            {(entry.checkFailures ?? 0) > 0 && (
                <span className="rounded-md bg-red-500 px-1.5 py-0.5 text-[11px] font-bold text-white shadow-lg">
                    {t('library.failuresShort', { n: entry.checkFailures ?? 0 })}
                </span>
            )}
        </>
    );
}

function statLine(
    entry: LibraryEntryDto,
    { prefs, elapsed }: EntryCardState,
    t: ReturnType<typeof useI18n>['t'],
    formatDate: ReturnType<typeof useI18n>['formatDate']
) {
    return (
        <>
            {entry.chapterCount > 0 ? (
                <span>{t('library.chaptersRatio', { downloaded: entry.downloadedCount, total: entry.chapterCount })}</span>
            ) : (
                <span className="text-red-400">{t('library.noSourceBadge')}</span>
            )}
            {prefs.missing && (entry.missingCount ?? 0) > 0 && (
                <span className="text-accent-soft">{t('library.missingCount', { n: entry.missingCount ?? 0 })}</span>
            )}
            {prefs.date && entry.lastCheckedAt && (
                <time
                    className="font-normal text-muted text-[11px]"
                    dateTime={entry.lastCheckedAt}
                    title={t('library.seen', { date: formatDate(entry.lastCheckedAt) })}
                >
                    {elapsed(entry.lastCheckedAt)}
                </time>
            )}
        </>
    );
}

/** Primary actions stay inline on the card; rare ones move to the overflow menu. */
function primaryActions(entry: LibraryEntryDto, state: EntryCardState, handlers: EntryCardHandlers, t: ReturnType<typeof useI18n>['t'], withChapters = true) {
    return (
        <>
            <IconButton title={t('library.check')} onClick={() => handlers.onCheck(entry)} loading={state.busy[`check-${entry.id}`]}>
                <IconRefresh size={14} />
            </IconButton>
            <IconButton
                title={t('library.downloadNew')}
                onClick={() => handlers.onDownloadNew(entry)}
                disabled={entry.newCount === 0 && (entry.failedCount ?? 0) === 0}
                loading={state.busy[`dl-${entry.id}`]}
            >
                <IconDownload size={14} />
            </IconButton>
            {withChapters && (
                <IconButton title={state.expandedId === entry.id ? t('library.hide') : t('discover.chapters')} onClick={() => handlers.onToggleChapters(entry)}>
                    <IconList size={14} />
                </IconButton>
            )}
        </>
    );
}

/** Labeled dropdown for secondary actions (rematch, undo migration, remove/restore). */
function actionMenu(
    entry: LibraryEntryDto,
    state: EntryCardState,
    handlers: EntryCardHandlers,
    menuRef: EntryCardProps['menuRef'],
    t: ReturnType<typeof useI18n>['t'],
    withChapters = false
) {
    const item = (icon: React.ReactNode, label: string, onClick: () => void, danger = false, loading = false) => (
        <button
            type="button"
            disabled={loading}
            onClick={() => {
                handlers.onMenuFor(null);
                onClick();
            }}
            className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-[13px] transition-colors disabled:opacity-50 ${
                danger ? 'text-red-400 hover:bg-red-500/10' : 'text-fg hover:bg-card'
            }`}
        >
            <span className="flex-none">{loading ? <Spinner size={13} /> : icon}</span>
            {label}
        </button>
    );
    return (
        <div className="relative" ref={state.menuFor === entry.id ? menuRef : undefined}>
            <IconButton title={t('library.moreActions')} onClick={() => handlers.onMenuFor(state.menuFor === entry.id ? null : entry.id)}>
                <IconDots size={14} />
            </IconButton>
            {state.menuFor === entry.id && (
                <div className="absolute bottom-9 right-0 z-30 w-48 origin-bottom-right animate-menu-in rounded-xl border border-line bg-card p-1.5 shadow-xl shadow-black/60">
                    {withChapters &&
                        item(<IconList size={14} />, state.expandedId === entry.id ? t('library.hide') : t('discover.chapters'), () =>
                            handlers.onToggleChapters(entry)
                        )}
                    {item(<IconSearch size={14} />, t('library.rematch'), () => handlers.onRematch(entry), false, state.busy[`rematch-${entry.id}`])}
                    {item(
                        entry.paused ? <IconPlay size={14} /> : <IconPause size={14} />,
                        entry.paused ? t('library.resumeFollow') : t('library.pauseFollow'),
                        () => handlers.onTogglePaused(entry)
                    )}
                    {entry.canRollbackMigration && item(<IconUndo size={14} />, t('library.rollbackMigrationHint'), () => handlers.onUndoMigration(entry))}
                    <div className="my-1 border-t border-line" />
                    {state.showHidden
                        ? item(<IconRefresh size={14} />, t('library.reestablish'), () => handlers.onRestore(entry))
                        : item(<IconTrash size={14} />, t('library.remove'), () => handlers.onRemove(entry), true)}
                </div>
            )}
        </div>
    );
}

/** List rows have room: everything stays inline. */
function secondaryActions(entry: LibraryEntryDto, state: EntryCardState, handlers: EntryCardHandlers, t: ReturnType<typeof useI18n>['t']) {
    return (
        <>
            <IconButton title={t('library.rematchHint')} onClick={() => handlers.onRematch(entry)} loading={state.busy[`rematch-${entry.id}`]}>
                <IconSearch size={14} />
            </IconButton>
            <IconButton title={entry.paused ? t('library.resumeFollow') : t('library.pauseFollow')} onClick={() => handlers.onTogglePaused(entry)}>
                {entry.paused ? <IconPlay size={14} /> : <IconPause size={14} />}
            </IconButton>
            {entry.canRollbackMigration && (
                <IconButton title={t('library.rollbackMigrationHint')} onClick={() => handlers.onUndoMigration(entry)}>
                    <IconUndo size={14} />
                </IconButton>
            )}
            {state.showHidden ? (
                <IconButton title={t('library.reestablish')} onClick={() => handlers.onRestore(entry)}>
                    <IconRefresh size={14} />
                </IconButton>
            ) : (
                <IconButton title={t('library.remove')} variant="danger" onClick={() => handlers.onRemove(entry)}>
                    <IconTrash size={14} />
                </IconButton>
            )}
        </>
    );
}

export function migrationBanner(
    entry: LibraryEntryDto,
    onConfirm: (accept: boolean) => void,
    t: ReturnType<typeof useI18n>['t'],
    detail?: React.ReactNode,
    className = ''
) {
    return (
        entry.migrationSuggestion && (
            <div className={`flex animate-fade-in flex-wrap items-center gap-2 rounded-xl border border-accent/30 bg-accent/5 px-3 py-2 text-xs ${className}`}>
                <span className="text-fg">
                    {t('library.migrationSuggested')} <b>{entry.migrationSuggestion.mangaTitle}</b> ({entry.migrationSuggestion.sourceLabel},{' '}
                    {Math.round((entry.migrationSuggestion.score ?? 0) * 100)}%)
                    {detail}
                </span>
                <Button small onClick={() => onConfirm(true)}>
                    {t('library.migrate')}
                </Button>
                <Button small variant="ghost" title={t('common.cancel')} onClick={() => onConfirm(false)}>
                    <IconX size={12} />
                </Button>
            </div>
        )
    );
}

const INLINE_CHAPTERS_BATCH = 100;

function InlineChaptersPanel({
    entry,
    chapters,
    handlers,
    className = ''
}: {
    entry: LibraryEntryDto;
    chapters: LibraryChapterDto[] | null;
    handlers: EntryCardHandlers;
    className?: string;
}) {
    const { t } = useI18n();
    const [limit, setLimit] = useState(INLINE_CHAPTERS_BATCH);
    const shown = chapters ? chapters.slice(0, limit) : null;
    const remaining = chapters ? Math.max(0, chapters.length - limit) : 0;
    return (
        <div className={`max-h-56 animate-fade-in space-y-1 overflow-y-auto rounded-xl bg-canvas/60 p-2 ${className}`}>
            {shown === null && (
                <div className="p-2 text-sm text-faint">
                    <Spinner />
                </div>
            )}
            {shown?.map(chapter => (
                <div key={chapter.id} className="flex items-center justify-between gap-2 px-2 py-1 text-sm">
                    <span className="truncate text-fg" title={chapter.path || ''}>
                        {chapter.title}
                    </span>
                    <span className="flex items-center gap-1.5">
                        {chapterDownloadable(chapter.status) && (
                            <button
                                type="button"
                                title={chapter.status === 'failed' ? t('library.retryChapterHint') : t('library.downloadChapterHint')}
                                onClick={() => handlers.onDownloadChapter(entry, chapter)}
                                className="text-faint transition-colors hover:text-accent-soft"
                            >
                                <IconDownload size={13} />
                            </button>
                        )}
                        {(chapter.historyCount ?? 0) > 0 && (
                            <button
                                type="button"
                                title={t('library.restoreFileHint')}
                                onClick={() => handlers.onRollbackChapter(entry, chapter)}
                                className="text-faint transition-colors hover:text-accent-soft"
                            >
                                <IconUndo size={13} />
                            </button>
                        )}
                        <ChapterStatusBadge chapter={chapter} />
                    </span>
                </div>
            ))}
            {remaining > 0 && (
                <button
                    type="button"
                    onClick={() => setLimit(current => current + INLINE_CHAPTERS_BATCH)}
                    className="w-full rounded-lg py-1.5 text-center text-xs text-muted transition-colors hover:bg-card hover:text-fg"
                >
                    +{remaining}
                </button>
            )}
        </div>
    );
}

function chaptersPanel(entry: LibraryEntryDto, state: EntryCardState, handlers: EntryCardHandlers, className = '') {
    return state.expandedId === entry.id ? (
        <InlineChaptersPanel key={entry.id} entry={entry} chapters={state.chapters} handlers={handlers} className={className} />
    ) : null;
}

/** Top-right cover button: selection toggle while selecting, follow toggle otherwise. */
function coverCornerButton(entry: LibraryEntryDto, state: EntryCardState, handlers: EntryCardHandlers, t: ReturnType<typeof useI18n>['t']) {
    const active = state.selecting ? state.selectedIds.has(entry.id) : entry.autoDownload;
    const onClick = state.selecting ? () => handlers.onToggleSelect(entry.id) : () => handlers.onToggleFollow(entry, !entry.autoDownload);
    const title = state.selecting ? entry.title : t(entry.autoDownload ? 'library.following' : 'library.manualDl');
    let icon: React.ReactNode;
    if (state.selecting) {
        icon = state.selectedIds.has(entry.id) ? <IconCheck size={13} /> : <IconBookmark size={13} />;
    } else {
        icon = entry.autoDownload ? <IconBookmarkFilled size={13} /> : <IconBookmark size={13} />;
    }
    return (
        <button
            type="button"
            title={title}
            aria-label={title}
            onClick={onClick}
            aria-pressed={active}
            disabled={!state.selecting && state.busy[`follow-${entry.id}`]}
            className={`tap-target absolute right-2 top-2 grid size-8 place-items-center rounded-lg border border-white/15 bg-canvas/80 transition motion-safe:active:scale-90 disabled:opacity-70 ${
                active ? 'text-accent-soft' : 'text-muted hover:text-fg'
            }`}
        >
            <span key={String(active)} className="animate-pop">
                {icon}
            </span>
        </button>
    );
}

export function EntryGridCard({ entry, state, handlers, menuRef, longPress, riseDelay }: EntryCardProps) {
    const { t, formatDate } = useI18n();
    const compact = state.view === 'grid-compact';
    const progress = progressOf(entry);
    const tone = progressTone(entry);
    const entrance = riseDelay === undefined ? '' : 'animate-rise';
    return (
        <article
            {...longPress(entry.id)}
            style={riseDelay === undefined ? undefined : { animationDelay: `${riseDelay}ms` }}
            className={`library-card relative min-w-0 rounded-[13px] border bg-[#1e1b19] hover:border-faint ${state.menuFor === entry.id ? 'z-20' : ''} ${entrance} ${
                state.selecting && state.selectedIds.has(entry.id) ? 'border-accent/60 ring-1 ring-accent/40' : 'border-line'
            }`}
        >
            <div className="relative aspect-[2/3] overflow-hidden rounded-t-xl">
                <Cover
                    title={entry.title}
                    thumbnail={entry.thumbnail}
                    sourceId={entry.sourceId}
                    coverUrl={entry.coverUrl}
                    className="absolute inset-0 h-full w-full"
                />
                <button
                    type="button"
                    title={entry.title}
                    aria-label={entry.title}
                    onClick={() => (state.selecting ? handlers.onToggleSelect(entry.id) : handlers.onOpenSeries(entry.id))}
                    className="cover-trigger absolute inset-0"
                />
                <div className="pointer-events-none absolute left-2 top-2 flex flex-col items-start gap-1">
                    {statusBadges(entry, t)}
                    {entry.paused && <span className="rounded-md bg-canvas/90 px-1.5 py-1 text-[10px] font-medium">{t('library.paused')}</span>}
                </div>
                {coverCornerButton(entry, state, handlers, t)}
                <div
                    className={`pointer-events-none absolute inset-x-0 bottom-0 bg-linear-to-t from-[#110f0d] via-black/70 to-transparent ${compact ? 'px-2 pt-8 pb-1.5' : 'px-2.5 pt-16 pb-2.5 sm:px-3.5'}`}
                >
                    <div
                        className={`line-clamp-2 font-display font-bold leading-tight text-white break-words ${compact ? 'text-[13px]' : 'text-base sm:text-[17px]'}`}
                    >
                        {entry.title}
                    </div>
                    {state.prefs.source && (
                        <div
                            title={entry.sourceLabel || undefined}
                            className={`mt-1 truncate ${compact ? 'text-[10px]' : 'text-[11px] sm:text-xs'} ${entry.sourceLabel ? 'text-[#d2cac3]' : 'text-red-300'}`}
                        >
                            {entry.sourceLabel || t('library.noSourceBadge')}
                        </div>
                    )}
                </div>
            </div>
            <div className={compact ? 'px-1.5 pt-2 pb-1' : 'px-2.5 pt-2.5 pb-1 sm:px-3.5'}>
                <div
                    className={`flex flex-wrap items-center justify-between gap-x-1 gap-y-0.5 font-medium tabular-nums ${compact ? 'text-[10px]' : 'text-[11px] sm:text-xs'}`}
                >
                    {statLine(entry, state, t, formatDate)}
                </div>
                {state.prefs.progress && (
                    <div className="mt-2">
                        <ProgressBar value={progress} tone={tone} />
                    </div>
                )}
                <div className={`mt-1.5 flex items-center justify-between ${compact ? '-mx-1' : '-mx-1.5'}`}>
                    <div className="card-actions flex flex-1 justify-between">{primaryActions(entry, state, handlers, t, !compact)}</div>
                    {actionMenu(entry, state, handlers, menuRef, t, compact)}
                </div>
                {migrationBanner(entry, accept => handlers.onConfirmMigration(entry, accept), t)}
                {chaptersPanel(entry, state, handlers)}
            </div>
        </article>
    );
}

export function EntryListRow({ entry, state, handlers, longPress }: EntryCardProps) {
    const { t, formatDate } = useI18n();
    return (
        <article
            {...longPress(entry.id)}
            className={`rounded-2xl border bg-surface p-2.5 transition-colors hover:border-faint ${
                state.selecting && state.selectedIds.has(entry.id) ? 'border-accent/60 ring-1 ring-accent/40' : 'border-line'
            }`}
        >
            <div className="flex flex-wrap items-center gap-3">
                {state.selecting && (
                    <input
                        type="checkbox"
                        checked={state.selectedIds.has(entry.id)}
                        onChange={() => handlers.onToggleSelect(entry.id)}
                        aria-label={entry.title}
                        className="flex-none accent-accent"
                    />
                )}
                <button
                    type="button"
                    title={entry.title}
                    aria-label={entry.title}
                    onClick={() => (state.selecting ? handlers.onToggleSelect(entry.id) : handlers.onOpenSeries(entry.id))}
                    tabIndex={-1}
                    className="flex-none"
                >
                    <Cover
                        title={entry.title}
                        thumbnail={entry.thumbnail}
                        sourceId={entry.sourceId}
                        coverUrl={entry.coverUrl}
                        className="h-16 w-11 rounded-lg"
                    />
                </button>
                <div className="min-w-32 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                        <button
                            type="button"
                            className="truncate font-display text-sm font-semibold tracking-tight transition-colors hover:text-accent-soft"
                            title={entry.title}
                            onClick={() => (state.selecting ? handlers.onToggleSelect(entry.id) : handlers.onOpenSeries(entry.id))}
                        >
                            {entry.title}
                        </button>
                        {statusBadges(entry, t)}
                        {entry.paused && <Badge>{t('library.paused')}</Badge>}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-muted">
                        {state.prefs.source && (
                            <>
                                {entry.sourceLabel ? (
                                    <span className="font-medium uppercase tracking-wide text-faint">{entry.sourceLabel}</span>
                                ) : (
                                    <span className="text-red-400">{t('library.noSourceBadge')}</span>
                                )}
                                <span className="text-faint">·</span>
                            </>
                        )}
                        {statLine(entry, state, t, formatDate)}
                    </div>
                </div>
                {state.prefs.progress && (
                    <div className="hidden w-32 flex-none sm:block">
                        <div className="mb-1 text-right text-[11px] text-muted">{Math.round(progressOf(entry))}%</div>
                        <ProgressBar value={progressOf(entry)} tone={progressTone(entry)} />
                    </div>
                )}
                <Toggle
                    checked={entry.autoDownload}
                    onChange={value => handlers.onToggleFollow(entry, value)}
                    label={entry.autoDownload ? t('library.following') : t('library.manualDl')}
                />
                <div className="card-actions flex flex-wrap items-center gap-1">
                    {primaryActions(entry, state, handlers, t)}
                    {secondaryActions(entry, state, handlers, t)}
                </div>
            </div>
            {migrationBanner(entry, accept => handlers.onConfirmMigration(entry, accept), t, undefined, 'mt-2')}
            {chaptersPanel(entry, state, handlers, 'mt-2')}
        </article>
    );
}

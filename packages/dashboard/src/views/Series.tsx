/**
 * Series view (Sonarr-style): one page per tracked series - status, follow
 * toggle, check / download actions and the full chapter list with per-chapter
 * download, retry, preview and restore. Reached via #/library/:id.
 */
import type { LibraryAlternativeDto, LibraryChapterDto, LibraryEntryDto, SourceAlternativeDto, SourceAlternativesResponseDto } from '@tanko/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChapterList, ChapterStatusBadge } from '../components/ChapterList.js';
import { Cover } from '../components/Cover.js';
import { ConfirmDialog } from '../components/confirm.js';
import {
    IconArrowLeft,
    IconArrowLeftRight,
    IconClock,
    IconDownload,
    IconEye,
    IconGlobe,
    IconLibrary,
    IconPause,
    IconPlay,
    IconRefresh,
    IconSearch,
    IconUndo
} from '../components/icons.js';
import { migrationBanner } from '../components/library/EntryCard.js';

import { PagePreview } from '../components/PagePreview.js';
import { SourcePickerDialog } from '../components/series/SourcePickerDialog.js';
import { useToast } from '../components/toast.js';
import { Badge, Button, Card, EmptyState, ErrorBanner, IconButton, Input, SectionTitle, Spinner, Toggle } from '../components/ui.js';
import { useI18n } from '../i18n/index.js';
import { api } from '../lib/api.js';
import { chapterDownloadable, enqueueEntryChapters, toQueueChapters } from '../lib/chapters.js';
import { createEntryActions } from '../lib/entry-actions.js';
import { useEscapeKey } from '../lib/hooks.js';
import { safeStorage } from '../lib/storage.js';

interface PreviewState {
    title: string;
    pages: string[] | null;
    loading: boolean;
    error: string;
}

/** Entries with at most this many chapters get the "starved source" badge
 *  (mirrors INCOMPLETE_SOURCE_CHAPTERS on the server). */
const INCOMPLETE_BADGE_CHAPTERS = 10;

/** Chapter-list order, persisted across sessions ('asc' keeps the source order). */
const CHAPTERS_SORT_KEY = 'tanko.series.chaptersSort';
type ChapterSort = 'asc' | 'desc';
const readChapterSort = (): ChapterSort => (safeStorage.get(CHAPTERS_SORT_KEY) === 'desc' ? 'desc' : 'asc');

interface RecoveryBannerProps {
    /** Failed chapters whose fast retry ladder still runs. */
    retrying: number;
    /** Failed chapters handed to the weekly revalidation tier. */
    exhausted: number;
}

/** Failed-chapter recovery banner: blue "still working" while the fast retry
 *  ladder runs, a calmer neutral notice once the weekly revalidation tier
 *  took over (the orange tone stays reserved for actionable banners). */
function RecoveryBanner({ retrying, exhausted }: RecoveryBannerProps) {
    const { t } = useI18n();
    if (retrying > 0) {
        return (
            <div className="flex items-start gap-2 rounded-lg border border-sky-500/30 bg-sky-500/5 px-3 py-2 text-xs">
                <IconRefresh size={14} className="mt-0.5 flex-none text-sky-400" />
                <div>
                    <div className="font-semibold text-sky-400">{t('series.recoveryActiveTitle')}</div>
                    <div className="text-muted">{t('series.recoveryActiveBody', { n: retrying + exhausted })}</div>
                </div>
            </div>
        );
    }
    return (
        <div className="flex items-start gap-2 rounded-lg border border-line bg-white/5 px-3 py-2 text-xs">
            <IconClock size={14} className="mt-0.5 flex-none text-faint" />
            <div>
                <div className="font-semibold text-fg">{t('series.recoveryScheduledTitle')}</div>
                <div className="text-muted">{t('series.recoveryScheduledBody', { n: exhausted })}</div>
            </div>
        </div>
    );
}
export default function Series({
    entryId,
    library,
    libraryLoaded,
    libraryError,
    onBack,
    refreshLibrary
}: {
    entryId: number;
    library: LibraryEntryDto[];
    libraryLoaded: boolean;
    libraryError: string;
    onBack: () => void;
    refreshLibrary: () => Promise<void>;
}) {
    const entry = library.find(item => item.id === entryId);
    const [chapters, setChapters] = useState<LibraryChapterDto[] | null>(null);
    const [chapterQuery, setChapterQuery] = useState('');
    const [chapterSort, setChapterSort] = useState<ChapterSort>(readChapterSort);

    const [busy, setBusy] = useState<Record<string, boolean>>({});
    const [preview, setPreview] = useState<PreviewState | null>(null);
    const [selectedChapters, setSelectedChapters] = useState<Set<string>>(new Set());
    const [missingDialog, setMissingDialog] = useState(false);
    const toast = useToast();
    /** Source picker dialog: alternatives with chapter counts. */
    const [picker, setPicker] = useState<{ open: boolean; loading: boolean; error: string; data: SourceAlternativesResponseDto | null }>({
        open: false,
        loading: false,
        error: '',
        data: null
    });
    const [linked, setLinked] = useState<LibraryAlternativeDto[] | null>(null);
    const [unlinking, setUnlinking] = useState<number | null>(null);
    /** sourceId of the alternative being migrated to (row-level loading). */
    const [migratingTo, setMigratingTo] = useState<string | null>(null);
    /** Alias-editor input in the source picker. */
    const [aliasInput, setAliasInput] = useState('');
    const { t, formatDate } = useI18n();
    /** Ignore responses that resolve after a newer fetch started (series switch, poll, refresh). */
    const requestSeq = useRef(0);
    /** Ignore picker responses that resolve after it was closed or the series changed. */
    const pickerSeq = useRef(0);
    /** Ignore page responses that resolve after the preview was closed or replaced. */
    const previewSeq = useRef(0);
    const closePreview = () => {
        previewSeq.current++;
        setPreview(null);
    };

    useEffect(() => {
        safeStorage.set(CHAPTERS_SORT_KEY, chapterSort);
    }, [chapterSort]);

    // filtered + reordered view of the chapter list (search box + sort toggle)
    const visibleChapters = useMemo(() => {
        const list = chapters ?? [];
        const needle = chapterQuery.trim().toLowerCase();
        const filtered = needle === '' ? list : list.filter(chapter => chapter.title.toLowerCase().includes(needle));
        return chapterSort === 'asc' ? filtered : [...filtered].reverse();
    }, [chapters, chapterQuery, chapterSort]);
    const loadChapters = useCallback(async () => {
        const seq = ++requestSeq.current;
        try {
            const list = await api.entryChapters(entryId);
            if (requestSeq.current === seq) {
                setChapters(list);
            }
        } catch (error) {
            // keep the panel usable but make the failure visible: an empty
            // series and a failed fetch must not look the same
            toast.error((error as Error).message);
            if (requestSeq.current === seq) {
                setChapters([]);
            }
        }
    }, [entryId, toast]);

    useEffect(() => {
        setChapters(null);
        setChapterQuery('');
        setSelectedChapters(new Set());
        previewSeq.current++;
        setPreview(null);
        setBusy({});
        pickerSeq.current++;
        setPicker({ open: false, loading: false, error: '', data: null });
        setLinked(null);
        setMissingDialog(false);
        void loadChapters();
        return () => {
            requestSeq.current++;
            pickerSeq.current++;
            previewSeq.current++;
        };
    }, [loadChapters]);

    const { jobsActive, failedRetrying, missingOnly, failedCount, failedExhausted, pendingCount } = useMemo(() => {
        let active = false;
        let retrying = 0;
        let missing = 0;
        let failed = 0;
        let exhausted = 0;
        let fresh = 0;
        for (const chapter of chapters ?? []) {
            if (chapter.status === 'queued' || chapter.status === 'downloading') {
                active = true;
            } else if (chapter.status === 'missing') {
                missing++;
            } else if (chapter.status === 'new') {
                fresh++;
            } else if (chapter.status === 'failed') {
                failed++;
                if (chapter.retryExhausted) {
                    exhausted++;
                } else if (chapter.retryPlanned) {
                    retrying++;
                }
            }
        }
        return {
            jobsActive: active,
            failedRetrying: retrying,
            missingOnly: missing,
            failedCount: failed,
            failedExhausted: exhausted,
            pendingCount: fresh + missing + failed
        };
    }, [chapters]);

    // poll while a chapter is in flight (4 s), or a failed one still has
    // fast-ladder retries pending (30 s - a requeue can only land at a
    // backoff slot); a paused entry freezes retries, so no polling either
    const hasFailedRetrying = failedRetrying > 0;
    const retriesFrozen = entry?.paused ?? false;
    useEffect(() => {
        if (!jobsActive && (retriesFrozen || !hasFailedRetrying)) return;
        const timer = setInterval(
            () => {
                if (document.visibilityState !== 'hidden') {
                    void loadChapters();
                }
            },
            jobsActive ? 4000 : 30000
        );
        return () => clearInterval(timer);
    }, [jobsActive, retriesFrozen, hasFailedRetrying, loadChapters]);

    useEscapeKey(closePreview, preview !== null);
    useEscapeKey(() => {
        pickerSeq.current++;
        setPicker(current => ({ ...current, open: false }));
    }, picker.open);

    const setBusyFlag = (key: string, value: boolean) => setBusy(current => ({ ...current, [key]: value }));

    const entryTarget = () => ({ id: entryId, title: entry?.title ?? '' });
    const actions = createEntryActions({
        t,
        toast,
        refreshLibrary,
        setBusy: setBusyFlag,
        reloadChapters: () => loadChapters(),
        notifyDownloadNew: queued => toast.success(t('series.chaptersQueued', { n: queued }))
    });

    const checkNow = () => actions.checkEntry(entryTarget(), 'check');

    const downloadNewChapters = () => actions.downloadNew(entryTarget(), 'dlNew');

    /** Sonarr-style single action: grab everything not on disk yet ('new' +
     *  'missing' + 'failed'). Chapters that predate the follow ('missing')
     *  ask first - the confirm dialog is the monitor-only guard a 500-chapter
     *  backlog needs. */
    const downloadMissing = async () => {
        if (!entry) return;
        if (missingOnly === 0) {
            await downloadNewChapters();
            return;
        }
        setMissingDialog(true);
    };

    /** Everything not on disk: 'new' + 'missing' + 'failed' via the ad-hoc
     *  enqueue endpoint (the scheduler's fresh-only semantics stay untouched). */
    const downloadEverything = async () => {
        if (!entry) return;
        const pending = (chapters ?? []).filter(chapter => chapter.status === 'new' || chapter.status === 'missing' || chapter.status === 'failed');
        if (toQueueChapters(pending).length === 0) return;
        setBusyFlag('dlMissing', true);
        try {
            const result = await enqueueEntryChapters(entry, pending);
            toast.success(t('series.chaptersQueued', { n: result.added + result.retried }));
            await refreshLibrary();
            await loadChapters();
        } catch (error) {
            toast.error((error as Error).message);
        } finally {
            setBusyFlag('dlMissing', false);
        }
    };

    const rematch = () => actions.rematch(entryTarget(), 'rematch');

    const loadLinked = async (seq?: number) => {
        try {
            const list = await api.linkedSources(entryId);
            if (seq === undefined || pickerSeq.current === seq) {
                setLinked(list);
            }
        } catch {
            if (seq === undefined || pickerSeq.current === seq) {
                setLinked([]);
            }
        }
    };

    /** Open the manual source picker: same series on the other sources, with
     *  chapter counts so a starved current source is obvious. */
    const openPicker = async () => {
        const seq = ++pickerSeq.current;
        setPicker({ open: true, loading: true, error: '', data: null });
        setLinked(null);
        void loadLinked(seq);
        try {
            const data = await api.entryAlternatives(entryId);
            if (pickerSeq.current !== seq) {
                return;
            }
            setPicker({ open: true, loading: false, error: '', data });
            if (data.autoAliases) {
                await refreshLibrary();
            }
        } catch (error) {
            if (pickerSeq.current !== seq) {
                return;
            }
            setPicker({ open: true, loading: false, error: (error as Error).message, data: null });
        }
    };

    const unlink = async (alternativeId: number) => {
        setUnlinking(alternativeId);
        try {
            await api.unlinkSource(entryId, alternativeId);
            await loadLinked();
        } catch (error) {
            toast.error((error as Error).message);
        } finally {
            setUnlinking(null);
        }
    };
    const closePicker = () => {
        pickerSeq.current++;
        setPicker(current => ({ ...current, open: false }));
    };

    /** Save the alias list, refresh the entry, then re-run the source search -
     *  editing a name only ever aims at finding more sources. */
    const saveAliases = async (aliases: string[]) => {
        try {
            await api.updateAliases(entryId, aliases);
            await refreshLibrary();
            await openPicker();
        } catch (error) {
            toast.error((error as Error).message);
        }
    };

    const addAlias = async () => {
        const alias = aliasInput.trim();
        if (!entry || alias === '') {
            return;
        }
        setAliasInput('');
        await saveAliases([...(entry.aliases ?? []), alias]);
    };

    /** Merge AniList's official + alternative titles into the aliases. */
    const fetchAliasesFromAniList = async () => {
        setBusyFlag('aliasFetch', true);
        try {
            const result = await api.fetchAliases(entryId);
            await refreshLibrary();
            toast.info(result.fetched.length > 0 ? t('series.aliasFetched', { n: result.fetched.length }) : t('series.aliasFetchEmpty'));
            await openPicker();
        } catch (error) {
            toast.error((error as Error).message);
        } finally {
            setBusyFlag('aliasFetch', false);
        }
    };

    const migrateTo = async (target: SourceAlternativeDto) => {
        if (migratingTo !== null) return;
        setMigratingTo(`${target.sourceId}:${target.mangaId}`);
        try {
            const result = await api.migrateToSource(entryId, target);
            toast.success(t('library.migratedKept', { title: entry?.title ?? '', kept: result.kept, total: result.total }));
            closePicker();
            await refreshLibrary();
            await loadChapters();
        } catch (error) {
            toast.error((error as Error).message);
        } finally {
            setMigratingTo(null);
        }
    };

    /** Apply or dismiss the pending migration suggestion (banner). */
    const confirmMigration = async (apply: boolean) => {
        if (await actions.confirmMigration(entryTarget(), apply)) {
            await loadChapters();
        }
    };

    const undoMigration = async () => {
        if (await actions.undoMigration(entryTarget())) {
            await loadChapters();
        }
    };
    const toggleFollow = (value: boolean) => actions.toggleFollow(entryTarget(), value);

    const togglePaused = async () => {
        if (await actions.togglePaused({ ...entryTarget(), paused: entry?.paused ?? false })) {
            await loadChapters(); // unpausing unfreezes retries: re-read the tiers instead of waiting for a poll tick
        }
    };

    const downloadChapter = async (chapter: LibraryChapterDto) => {
        if (!entry) return;
        await actions.downloadChapter(entry, chapter);
    };

    /** Queue every selected chapter (checkbox / shift-range selection). */
    const downloadSelected = async () => {
        if (!entry) return;
        const picked = (chapters ?? []).filter(chapter => selectedChapters.has(String(chapter.id)));
        if (picked.length === 0) return;
        try {
            const result = await enqueueEntryChapters(entry, picked);
            toast.success(t('series.chaptersQueued', { n: result.added + result.retried }));
            setSelectedChapters(new Set());
            await loadChapters();
        } catch (error) {
            toast.error((error as Error).message);
        }
    };

    const rollbackChapter = (chapter: LibraryChapterDto) => actions.rollbackChapter(entryTarget(), chapter);

    const openPreview = async (chapter: LibraryChapterDto) => {
        if (!entry) return;
        const seq = ++previewSeq.current;
        setPreview({ title: chapter.title, pages: null, loading: true, error: '' });
        try {
            const result = await api.pages(entry.sourceId, entry.mangaId, chapter.chapterId, entry.title, chapter.title);
            if (previewSeq.current !== seq) return; // closed or replaced meanwhile
            setPreview({ title: chapter.title, pages: result.pages || [], loading: false, error: '' });
        } catch (error) {
            if (previewSeq.current !== seq) return;
            setPreview({ title: chapter.title, pages: [], loading: false, error: (error as Error).message });
        }
    };

    if (!entry) {
        return (
            <div className="space-y-6">
                <div>
                    <Button small variant="ghost" onClick={onBack}>
                        <IconArrowLeft size={14} /> {t('series.back')}
                    </Button>
                </div>
                {libraryError ? (
                    <ErrorBanner message={libraryError} onRetry={refreshLibrary} />
                ) : libraryLoaded ? (
                    <EmptyState title={t('series.notFound')} hint={t('series.notFoundHint')} icon={<IconLibrary size={28} />} />
                ) : (
                    <Card className="flex items-center gap-2 p-4 text-sm text-faint">
                        <Spinner /> {t('common.loading')}
                    </Card>
                )}
            </div>
        );
    }

    const chapterNode = (chapter: LibraryChapterDto) => (
        <span className="flex flex-none items-center gap-1.5">
            {!chapter.localOnly && (
                <IconButton title={t('discover.previewHint')} onClick={() => openPreview(chapter)}>
                    <IconEye size={14} />
                </IconButton>
            )}
            {chapterDownloadable(chapter.status) && !chapter.localOnly && (
                <IconButton
                    title={chapter.status === 'failed' ? t('library.retryChapterHint') : t('library.downloadChapterHint')}
                    onClick={() => downloadChapter(chapter)}
                >
                    <IconDownload size={13} />
                </IconButton>
            )}
            {(chapter.historyCount ?? 0) > 0 && (
                <IconButton title={t('library.restoreFileHint')} onClick={() => rollbackChapter(chapter)}>
                    <span className="text-sm">⟲</span>
                </IconButton>
            )}
            {chapter.localOnly && (
                <span title={t('library.localOnlyChapterHint')}>
                    <Badge tone="blue">{t('library.localOnlyChapter')}</Badge>
                </span>
            )}
            <ChapterStatusBadge chapter={chapter} />
        </span>
    );

    return (
        <div className="space-y-6">
            <div>
                <Button small variant="ghost" onClick={onBack}>
                    <IconArrowLeft size={14} /> {t('series.back')}
                </Button>
            </div>

            <Card className="flex flex-col gap-4 p-4 sm:flex-row">
                <Cover
                    title={entry.title}
                    thumbnail={entry.thumbnail}
                    sourceId={entry.sourceId}
                    coverUrl={entry.coverUrl}
                    className="h-40 w-28 flex-none rounded-lg"
                />
                <div className="min-w-0 flex-1 space-y-3">
                    <div className="flex flex-wrap items-center gap-2">
                        <h2 className="text-lg font-semibold" title={entry.title}>
                            {entry.title}
                        </h2>
                        {entry.newCount > 0 && <Badge tone="orange">+{entry.newCount}</Badge>}
                        {entry.sourceLabel ? <Badge>{entry.sourceLabel}</Badge> : <Badge tone="red">{t('library.noSourceBadge')}</Badge>}
                        {entry.chapterCount > 0 && entry.chapterCount <= INCOMPLETE_BADGE_CHAPTERS && (
                            <button type="button" onClick={openPicker} title={t('series.changeSourceHint')}>
                                <Badge tone="orange">{t('series.incompleteBadge', { n: entry.chapterCount })}</Badge>
                            </button>
                        )}
                        {entry.paused && <Badge>{t('library.paused')}</Badge>}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
                        {entry.chapterCount > 0 && <span>{t('library.chaptersRatio', { downloaded: entry.downloadedCount, total: entry.chapterCount })}</span>}
                        {missingOnly > 0 && <span className="text-accent-soft">{t('library.missingCount', { n: missingOnly })}</span>}
                        {entry.lastCheckedAt && <span className="text-faint">{t('library.seen', { date: formatDate(entry.lastCheckedAt) })}</span>}
                        {entry.lastChapterAt && <span className="text-faint">{t('library.lastChapterAt', { date: formatDate(entry.lastChapterAt) })}</span>}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                        <Toggle
                            checked={entry.autoDownload}
                            onChange={toggleFollow}
                            label={entry.autoDownload ? t('library.following') : t('library.manualDl')}
                        />
                        <Button small onClick={checkNow} loading={busy.check}>
                            <IconRefresh size={13} /> {t('library.check')}
                        </Button>
                        <Button
                            small
                            onClick={downloadMissing}
                            disabled={pendingCount === 0}
                            loading={busy.dlMissing}
                            title={t('series.downloadMissingHint', { n: pendingCount })}
                        >
                            <IconDownload size={13} /> {t('series.downloadMissing')}
                            {pendingCount > 0 ? ` (${pendingCount})` : ''}
                        </Button>
                        <Button small variant="ghost" onClick={togglePaused} title={entry.paused ? t('library.resumeFollow') : t('library.pauseFollow')}>
                            {entry.paused ? <IconPlay size={13} /> : <IconPause size={13} />}
                            {entry.paused ? t('library.resumeFollow') : t('library.pauseFollow')}
                        </Button>
                        <span className="mx-1 hidden h-5 w-px bg-line sm:block" />
                        <Button small variant="ghost" onClick={rematch} loading={busy.rematch} title={t('library.rematchHint')}>
                            <IconSearch size={13} /> {t('library.rematch')}
                        </Button>
                        <Button small variant="ghost" onClick={openPicker} title={t('series.changeSourceHint')}>
                            <IconGlobe size={13} /> {t('series.changeSource')}
                        </Button>
                        {entry.canRollbackMigration && (
                            <Button small variant="ghost" onClick={undoMigration} title={t('library.rollbackMigrationHint')}>
                                <IconUndo size={13} /> {t('library.rollbackMigration')}
                            </Button>
                        )}
                    </div>
                </div>
            </Card>
            {/* a paused entry freezes retries - the banner must not promise anything */}
            {failedCount > 0 && !entry.paused && <RecoveryBanner retrying={failedRetrying} exhausted={failedExhausted} />}

            {migrationBanner(
                entry,
                confirmMigration,
                t,
                (entry.migrationSuggestion?.chapterCount ?? 0) > 0 ? (
                    <span className="text-emerald-400"> · {t('library.chaptersCount', { n: entry.migrationSuggestion?.chapterCount ?? 0 })}</span>
                ) : undefined
            )}
            <SectionTitle
                right={
                    selectedChapters.size > 0 && (
                        <Button small onClick={downloadSelected}>
                            <IconDownload size={13} /> {t('series.downloadSelection', { n: selectedChapters.size })}
                        </Button>
                    )
                }
            >
                {t('series.chaptersTitle')}
            </SectionTitle>
            {chapters !== null && chapters.length > 0 && (
                <div className="mb-3 flex flex-wrap items-center gap-2">
                    <Input value={chapterQuery} onChange={setChapterQuery} placeholder={t('series.filterPlaceholder')} className="w-44" />
                    <Button small variant="ghost" onClick={() => setChapterSort(current => (current === 'asc' ? 'desc' : 'asc'))} title={t('series.sortHint')}>
                        <IconArrowLeftRight size={13} />
                        {chapterSort === 'asc' ? t('series.sortNewestFirst') : t('series.sortOldestFirst')}
                    </Button>
                </div>
            )}
            {chapters === null ? (
                <Card className="flex items-center gap-2 p-4 text-sm text-faint">
                    <Spinner /> {t('common.loading')}
                </Card>
            ) : chapters.length === 0 ? (
                <EmptyState title={t('discover.noChapter')} />
            ) : visibleChapters.length === 0 ? (
                <div className="rounded-xl border border-dashed border-line px-6 py-8 text-center text-sm text-faint">{t('series.filterNoMatch')}</div>
            ) : (
                <ChapterList
                    items={visibleChapters.map(chapter => ({ key: String(chapter.id), title: chapter.title, renderNode: () => chapterNode(chapter) }))}
                    selection={{ selected: selectedChapters, onChange: setSelectedChapters }}
                    resetKey={entryId}
                />
            )}

            <PagePreview
                open={preview !== null}
                title={preview?.title ?? ''}
                pages={preview?.pages ?? null}
                loading={preview?.loading ?? false}
                error={preview?.error ?? ''}
                sourceId={entry.sourceId}
                onClose={closePreview}
            />

            {picker.open && (
                <SourcePickerDialog
                    entry={entry}
                    picker={picker}
                    linked={linked}
                    migratingTo={migratingTo}
                    unlinking={unlinking}
                    aliasInput={aliasInput}
                    onAliasInput={setAliasInput}
                    aliasFetchBusy={busy.aliasFetch}
                    onClose={closePicker}
                    onMigrate={target => void migrateTo(target)}
                    onUnlink={alternativeId => void unlink(alternativeId)}
                    onSaveAliases={aliases => void saveAliases(aliases)}
                    onAddAlias={() => void addAlias()}
                    onFetchAliases={() => void fetchAliasesFromAniList()}
                />
            )}
            <ConfirmDialog
                open={missingDialog}
                title={t('series.downloadMissingTitle')}
                body={t('series.downloadMissingBody', { n: missingOnly })}
                danger={false}
                confirmLabel={t('series.downloadAllLabel', { n: missingOnly })}
                secondaryLabel={t('series.downloadNewOnly')}
                onConfirm={() => {
                    setMissingDialog(false);
                    void downloadEverything();
                }}
                onSecondary={() => {
                    setMissingDialog(false);
                    void downloadNewChapters();
                }}
                onCancel={() => setMissingDialog(false)}
            />
        </div>
    );
}

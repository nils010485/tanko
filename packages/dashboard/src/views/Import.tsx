/**
 * Import view: drives the server-side import job (scan -> match -> confirm ->
 * sync). All state lives server-side (SQLite) so the view can be closed and
 * reopened at any time - it simply polls the current job.
 */

import type { SourceDto } from '@tanko/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { IconAlert, IconCheck, IconFolder, IconImport, IconPlay, IconRefresh, IconX } from '../components/icons.js';
import { Badge, Button, Card, EmptyState, Input, ProgressBar, SectionTitle, Toggle } from '../components/ui.js';
import { type TFunction, useI18n } from '../i18n/index.js';
import { api, type ImportJobSeries, type ImportJobStatus, type ImportScanResult } from '../lib/api.js';

const ACTIVE_STATUSES = new Set(['scanning', 'matching', 'syncing']);

function normalizeServerPath(input: string): string {
    const segments: string[] = [];
    for (const segment of input.replace(/\/+/g, '/').split('/')) {
        if (!segment || segment === '.') {
            continue;
        }
        if (segment === '..') {
            segments.pop();
        } else {
            segments.push(segment);
        }
    }
    return `/${segments.join('/')}`;
}
export default function Import({ onImported }: { onImported: () => void }) {
    const { t } = useI18n();
    const [folderPath, setFolderPath] = useState('');
    const [storagePath, setStoragePath] = useState('');
    const [autoConfirm, setAutoConfirm] = useState<'auto' | 'none'>('none');
    const [autoDownload, setAutoDownload] = useState(false);
    const [state, setState] = useState<ImportJobStatus | null>(null);
    const [error, setError] = useState('');
    const [busy, setBusy] = useState<string | null>(null);
    const [scan, setScan] = useState<ImportScanResult | null>(null);
    /** Source ids the matching phase is restricted to (empty = every usable source). */
    const [sourceFilter, setSourceFilter] = useState<Set<string>>(new Set());
    const [sources, setSources] = useState<SourceDto[]>([]);
    const [sourceSearch, setSourceSearch] = useState('');
    const [showAdvanced, setShowAdvanced] = useState(false);
    const [concurrency, setConcurrency] = useState('');
    const aliveRef = useRef(true);
    const prevJobStatusRef = useRef<string | null>(null);

    useEffect(() => {
        aliveRef.current = true;
        return () => {
            aliveRef.current = false;
        };
    }, []);

    const refresh = useCallback(async () => {
        try {
            const next = await api.importJobStatus();
            if (aliveRef.current) {
                setState(next);
            }
        } catch {
            /* keep the last known state */
        }
    }, []);

    useEffect(() => {
        void refresh();
    }, [refresh]);

    const jobStatus = state?.job?.status ?? null;
    useEffect(() => {
        if (!jobStatus || !ACTIVE_STATUSES.has(jobStatus)) {
            return undefined;
        }
        let cancelled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const schedule = () => {
            timer = setTimeout(async () => {
                if (cancelled) return;
                if (document.visibilityState !== 'hidden') {
                    await refresh();
                }
                if (!cancelled) {
                    schedule();
                }
            }, 2000);
        };
        schedule();
        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [jobStatus, refresh]);

    useEffect(() => {
        if (prevJobStatusRef.current === 'syncing' && jobStatus === 'done') {
            onImported();
        }
        prevJobStatusRef.current = jobStatus;
    }, [jobStatus, onImported]);

    useEffect(() => {
        let alive = true;
        api.sources()
            .then(list => {
                if (alive) setSources(list);
            })
            .catch(() => undefined); // the filter simply stays empty (all sources)
        return () => {
            alive = false;
        };
    }, []);
    useEffect(() => {
        let alive = true;
        void (async () => {
            try {
                const data = await api.settings();
                if (!alive) return;
                setStoragePath(data.queue.dataDirectory);
                setFolderPath(prev => prev || data.queue.dataDirectory);
            } catch {
                /* the warning simply stays hidden */
            }
        })();
        return () => {
            alive = false;
        };
    }, []);

    const visibleSources = useMemo(() => {
        const needle = sourceSearch.trim().toLowerCase();
        const filtered = needle ? sources.filter(source => source.label.toLowerCase().includes(needle) || source.id.toLowerCase().includes(needle)) : sources;
        return { items: filtered.slice(0, 80), total: filtered.length };
    }, [sources, sourceSearch]);

    const job = state?.job || null;
    const counters = state?.counters;
    const series = state?.series || [];
    const active = job ? ACTIVE_STATUSES.has(job.status) : false;
    const confirmedCount = counters?.confirmed || 0;

    const run =
        (action: () => Promise<unknown>, tag = 'action') =>
        async () => {
            setBusy(tag);
            setError('');
            try {
                await action();
                await refresh();
            } catch (cause) {
                setError((cause as Error).message);
            } finally {
                setBusy(null);
            }
        };

    const start = run(async () => {
        const parsedConcurrency = Number.parseInt(concurrency, 10);
        const clampedConcurrency = Number.isInteger(parsedConcurrency) && parsedConcurrency >= 1 ? Math.min(16, parsedConcurrency) : undefined;
        await api.importJobStart({
            path: folderPath.trim(),
            autoConfirm,
            autoDownload,
            concurrency: clampedConcurrency,
            sourceIds: sourceFilter.size > 0 ? [...sourceFilter] : undefined
        });
        // the server adopts a differing folder as the storage folder - resync
        const data = await api.settings();
        if (aliveRef.current) {
            setStoragePath(data.queue.dataDirectory);
        }
    }, 'start');

    /** Folder preview: same scanner the job will run, without any mutation. */
    const preview = run(async () => {
        setScan(await api.importScan(folderPath.trim()));
    }, 'preview');
    // every job action is a no-op when there is no job (buttons are hidden then)
    const runJobAction = (action: (jobId: number) => Promise<unknown>) =>
        run(async () => {
            if (job) {
                await action(job.id);
            }
        });
    const resume = runJobAction(id => api.importJobResume(id));
    const cancel = runJobAction(id => api.importJobCancel(id));
    const confirmAuto = runJobAction(id => api.importJobConfirm(id, 'auto'));
    const confirmAll = runJobAction(id => api.importJobConfirm(id, 'all'));
    const sync = runJobAction(async id => {
        await api.importJobSync(id);
    });

    const choose = (item: ImportJobSeries, candidateKey: string) =>
        run(async () => {
            if (!job) {
                return;
            }
            const candidate = item.candidates.find(entry => `${entry.sourceId}:${entry.mangaId}` === candidateKey);
            if (candidate) {
                await api.importJobChoose(job.id, { path: item.path, ...candidate });
            }
        })();

    const phaseLabel: Record<string, Parameters<TFunction>[0]> = {
        scanning: 'import.phaseScanning',
        matching: 'import.phaseMatching',
        ready: 'import.phaseReady',
        syncing: 'import.phaseSyncing',
        done: 'import.phaseDone',
        error: 'import.phaseError'
    };

    const typedPath = folderPath.trim();
    const adoptsStorage =
        typedPath !== '' && storagePath !== '' && (!typedPath.startsWith('/') || normalizeServerPath(typedPath) !== normalizeServerPath(storagePath));
    return (
        <div className="space-y-4">
            <SectionTitle>{t('import.title')}</SectionTitle>
            <p className="-mt-3 mb-4 text-sm text-faint">{t('import.intro')}</p>

            <Card className="space-y-4 p-4">
                <div>
                    <label htmlFor="import-folder" className="mb-1.5 flex items-center gap-1.5 text-sm font-medium text-fg">
                        <IconFolder size={14} className="text-faint" />
                        {t('import.folderLabel')}
                    </label>
                    <Input id="import-folder" value={folderPath} onChange={setFolderPath} placeholder="/biblio" />
                    <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                        <span className="text-faint">{t('import.folderHint')}</span>
                        {job?.root && job.root !== folderPath.trim() && (
                            <button
                                type="button"
                                className="min-w-0 truncate text-accent-soft transition-colors hover:underline"
                                onClick={() => setFolderPath(job.root)}
                            >
                                {t('import.reuseRoot', { path: job.root })}
                            </button>
                        )}
                    </div>
                </div>

                {adoptsStorage && (
                    <div className="flex items-start gap-3 rounded-lg border border-amber-500/20 bg-amber-500/[0.06] p-3">
                        <IconAlert size={15} className="mt-0.5 flex-none text-amber-400" />
                        <p className="min-w-0 text-sm text-muted">
                            <span className="font-semibold text-amber-300">{t('import.storageAdoptTitle')}</span>
                            <span className="text-faint"> - {t('import.storageAdoptBody', { path: folderPath.trim(), storage: storagePath })}</span>
                        </p>
                    </div>
                )}
                <div className="flex flex-col gap-2.5 border-t border-line pt-3.5 sm:flex-row sm:gap-6">
                    <Toggle checked={autoConfirm === 'auto'} onChange={value => setAutoConfirm(value ? 'auto' : 'none')} label={t('import.autoConfirmLabel')} />
                    <Toggle checked={autoDownload} onChange={setAutoDownload} label={t('import.autoDownloadLabel')} />
                </div>

                <div className="border-t border-line pt-3.5">
                    <button
                        type="button"
                        className="text-xs font-medium text-accent-soft transition-colors hover:underline"
                        onClick={() => setShowAdvanced(current => !current)}
                    >
                        {t(showAdvanced ? 'import.advancedHide' : 'import.advancedShow')}
                    </button>
                    {showAdvanced && (
                        <div className="mt-3 space-y-3">
                            <div className="max-w-56">
                                <label htmlFor="import-concurrency" className="mb-1 block text-xs font-medium text-fg">
                                    {t('import.concurrencyLabel')}
                                </label>
                                <Input
                                    id="import-concurrency"
                                    type="number"
                                    value={concurrency}
                                    onChange={setConcurrency}
                                    placeholder={t('import.concurrencyPlaceholder')}
                                />
                            </div>
                            <div>
                                <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                                    <p className="text-xs font-medium text-fg">
                                        {t('import.sourcesFilterLabel')}
                                        {sourceFilter.size > 0 ? ` (${sourceFilter.size})` : ''}
                                    </p>
                                    <Input className="w-48" value={sourceSearch} onChange={setSourceSearch} placeholder={t('discover.searchPlaceholder')} />
                                </div>
                                <p className="mb-2 text-xs text-faint">{t('import.sourcesFilterHint')}</p>
                                <div className="flex max-h-48 flex-wrap gap-x-4 gap-y-1.5 overflow-y-auto">
                                    {visibleSources.items.map(source => (
                                        <label key={source.id} className="flex items-center gap-1.5 text-xs text-muted">
                                            <input
                                                type="checkbox"
                                                className="accent-accent"
                                                checked={sourceFilter.has(source.id)}
                                                onChange={event =>
                                                    setSourceFilter(current => {
                                                        const next = new Set(current);
                                                        if (event.target.checked) {
                                                            next.add(source.id);
                                                        } else {
                                                            next.delete(source.id);
                                                        }
                                                        return next;
                                                    })
                                                }
                                            />
                                            {source.label}
                                        </label>
                                    ))}
                                </div>
                                {visibleSources.total > visibleSources.items.length && (
                                    <p className="mt-1.5 text-[11px] text-faint">
                                        {visibleSources.items.length} / {visibleSources.total}
                                    </p>
                                )}
                            </div>
                        </div>
                    )}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3.5">
                    <p className="min-w-0 flex-1 text-xs text-faint sm:flex-none sm:max-w-md">{t('import.startHint')}</p>
                    <div className="flex items-center gap-2">
                        <Button variant="ghost" onClick={preview} disabled={!folderPath.trim() || active || busy !== null} loading={busy === 'preview'}>
                            <IconFolder size={13} /> {t('import.preview')}
                        </Button>
                        <Button onClick={start} disabled={!folderPath.trim() || active || busy !== null} loading={busy === 'start'}>
                            <IconPlay size={13} /> {t('import.start')}
                        </Button>
                    </div>
                </div>

                {error && <div className="text-sm text-red-400">{error}</div>}
            </Card>

            {scan && (
                <Card className="p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0 text-sm">
                            <span className="font-medium">{t('import.previewTitle')}</span>
                            <span className="ml-2 break-all text-xs text-faint">
                                {scan.root} · {t('import.previewCounts', { series: scan.series.length, chapters: scan.totalChapters })}
                            </span>
                        </div>
                        <Button small variant="ghost" onClick={() => setScan(null)}>
                            <IconX size={13} /> {t('common.cancel')}
                        </Button>
                    </div>
                    {scan.truncated && <p className="mt-2 text-xs text-amber-400">{t('import.previewTruncated')}</p>}
                    <ul className="mt-3 max-h-64 space-y-1.5 overflow-y-auto">
                        {scan.series.map(item => (
                            <li key={item.path} className="flex items-baseline justify-between gap-3 text-xs">
                                <span className="min-w-0 truncate text-fg" title={item.path}>
                                    {item.name}
                                    {item.metaName && item.metaName !== item.name ? <span className="text-faint"> ({item.metaName})</span> : null}
                                </span>
                                <span className="flex-none text-faint">{t('import.previewChapters', { n: item.chapterCount })}</span>
                            </li>
                        ))}
                    </ul>
                </Card>
            )}
            {job && (
                <Card className="p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0 text-sm">
                            <span className="font-medium">{t(phaseLabel[job.status])}</span>
                            <span className="ml-2 break-all text-xs text-faint">
                                {job.root} {t('import.jobRef', { id: job.id })}
                            </span>
                        </div>
                        {active && (
                            <Button small variant="ghost" onClick={cancel}>
                                <IconX size={13} /> {t('import.interrupt')}
                            </Button>
                        )}
                        {(job.status === 'ready' || job.status === 'error') && busy === null && (
                            <Button small variant="ghost" onClick={resume}>
                                <IconRefresh size={13} /> {t('import.resume')}
                            </Button>
                        )}
                    </div>
                    {job.error && <div className="mt-2 text-sm text-red-400">{job.error}</div>}

                    {counters && counters.total > 0 && (
                        <div className="mt-3 space-y-2">
                            <ProgressBar
                                value={
                                    job.status === 'syncing' || job.status === 'done'
                                        ? (100 * (counters.synced + counters.failed)) / Math.max(1, counters.confirmed)
                                        : (100 * counters.matched) / counters.total
                                }
                            />
                            <div className="flex flex-wrap gap-2 text-xs">
                                <Badge>{t('import.seriesCount', { n: counters.total })}</Badge>
                                {job.status !== 'syncing' && job.status !== 'done' && (
                                    <Badge tone="blue">{t('import.analyzedCount', { a: counters.matched, b: counters.total })}</Badge>
                                )}
                                <Badge tone="green">{t('import.confidentCount', { n: counters.auto })}</Badge>
                                <Badge tone="orange">{t('import.reviewCount', { n: counters.review })}</Badge>
                                <Badge tone="red">{t('import.notFoundCount', { n: counters.none })}</Badge>
                                <Badge tone="zinc">{t('import.confirmedCount', { n: counters.confirmed })}</Badge>
                                {(job.status === 'syncing' || job.status === 'done') && (
                                    <Badge tone="green">{t('import.syncedCount', { n: counters.synced })}</Badge>
                                )}
                                {counters.failed > 0 && <Badge tone="red">{t('import.failedCount', { n: counters.failed })}</Badge>}
                            </div>
                        </div>
                    )}

                    {job.status === 'ready' && (
                        <div className="mt-3 flex flex-wrap gap-2">
                            {counters && counters.auto > counters.confirmed && (
                                <Button small variant="ghost" onClick={confirmAuto} loading={busy !== null}>
                                    <IconCheck size={13} /> {t('import.confirmConfident')}
                                </Button>
                            )}
                            {counters && counters.review > 0 && (
                                <Button small variant="ghost" onClick={confirmAll} loading={busy !== null}>
                                    <IconCheck size={13} /> {t('import.confirmAll')}
                                </Button>
                            )}
                            <Button small onClick={sync} disabled={confirmedCount === 0} loading={busy !== null}>
                                <IconImport size={13} /> {t('import.sync', { n: confirmedCount })}
                            </Button>
                        </div>
                    )}
                </Card>
            )}

            {series.length > 0 && (
                <div className="space-y-2">
                    {series.map(item => (
                        <Card key={item.path} className="p-3">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="min-w-0">
                                    <div className="truncate text-sm font-medium">{item.name}</div>
                                    <div className="truncate text-xs text-faint">{item.path}</div>
                                </div>
                                <div className="flex min-w-0 flex-wrap items-center gap-2">
                                    <Badge>{t('import.chapterShort', { n: item.chapterCount })}</Badge>
                                    {item.status === 'pending' && <Badge tone="zinc">{t('import.queuedBadge')}</Badge>}
                                    {item.status === 'matching' && <Badge tone="blue">{t('import.searchingBadge')}</Badge>}
                                    {item.confidence === 'auto' && item.status !== 'synced' && <Badge tone="green">{t('import.confidentBadge')}</Badge>}
                                    {item.confidence === 'review' && item.status !== 'synced' && <Badge tone="orange">{t('import.reviewBadge')}</Badge>}
                                    {item.confidence === 'none' && item.status === 'matched' && <Badge tone="red">{t('import.notFoundBadge')}</Badge>}
                                    {item.confirmed && item.status !== 'synced' && <Badge tone="blue">{t('import.confirmedBadge')}</Badge>}
                                    {item.status === 'synced' && (
                                        <Badge tone="green">
                                            {t('import.syncedBadge', { a: item.matched ?? 0, b: item.localChapters ?? 0 })}
                                            {item.matchMode === 'ordinal' ? ` ${t('import.ordinal')}` : ''}
                                        </Badge>
                                    )}
                                    {item.status === 'failed' && <Badge tone="red">{t('import.failedBadge')}</Badge>}
                                </div>
                            </div>

                            {item.error && <div className="mt-2 text-xs text-red-400">{item.error}</div>}

                            {!item.mangaTitle && item.candidates.length > 0 && job && job.status !== 'syncing' && (
                                <div className="mt-2 flex flex-wrap items-center gap-2 rounded-lg bg-line/40 px-3 py-2 text-sm">
                                    <span className="text-xs text-faint">{t('import.chooseManually')}</span>
                                    <select
                                        className="min-w-0 max-w-full rounded-md border border-line bg-surface px-2 py-1 text-xs outline-none"
                                        value=""
                                        onChange={event => choose(item, event.target.value)}
                                    >
                                        <option value="" disabled>
                                            -
                                        </option>
                                        {item.candidates.map(candidate => (
                                            <option key={`${candidate.sourceId}:${candidate.mangaId}`} value={`${candidate.sourceId}:${candidate.mangaId}`}>
                                                {candidate.mangaTitle} ({candidate.sourceLabel}, {Math.round(candidate.score * 100)}%)
                                            </option>
                                        ))}
                                    </select>
                                </div>
                            )}
                            {item.mangaTitle && (
                                <div className="mt-2 flex flex-wrap items-center gap-2 rounded-lg bg-emerald-500/5 px-3 py-2 text-sm">
                                    <IconCheck size={14} className="text-emerald-400" />
                                    <span className="min-w-0 break-words text-fg">{item.mangaTitle}</span>
                                    <Badge tone="zinc">{item.sourceLabel}</Badge>
                                    {item.score !== undefined && <Badge tone="zinc">{Math.round(item.score * 100)}%</Badge>}
                                    {item.candidates.length > 1 && job && job.status !== 'syncing' && item.status !== 'synced' && (
                                        <select
                                            className="ml-auto min-w-0 max-w-full rounded-md border border-line bg-surface px-2 py-1 text-xs outline-none"
                                            value={`${item.sourceId}:${item.mangaId}`}
                                            onChange={event => choose(item, event.target.value)}
                                        >
                                            {item.candidates.map(candidate => (
                                                <option key={`${candidate.sourceId}:${candidate.mangaId}`} value={`${candidate.sourceId}:${candidate.mangaId}`}>
                                                    {candidate.mangaTitle} ({candidate.sourceLabel}, {Math.round(candidate.score * 100)}%)
                                                </option>
                                            ))}
                                        </select>
                                    )}
                                </div>
                            )}
                        </Card>
                    ))}
                </div>
            )}

            {!job && <EmptyState title={t('import.empty')} hint={t('import.emptyHint')} />}
        </div>
    );
}

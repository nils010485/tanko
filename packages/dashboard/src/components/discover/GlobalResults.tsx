import type { GlobalSearchStatusDto, MangaDto } from '@tanko/shared';
import { type ReactNode, useMemo } from 'react';
import type { TFunction } from '../../i18n/index.js';
import { useI18n } from '../../i18n/index.js';
import { mergeTitles } from '../../lib/search-results.js';
import { IconChevronDown } from '../icons.js';
import { Badge, Card, EmptyState, ProgressBar, Skeleton, Spinner } from '../ui.js';
import { SearchResults } from './SearchResults.js';

/** i18n key for each failed global-search status ('ok' groups show counts instead). */
const GLOBAL_STATUS_KEYS: Record<'error' | 'timeout' | 'skipped', Parameters<TFunction>[0]> = {
    error: 'discover.globalSourceError',
    timeout: 'discover.globalSourceTimeout',
    skipped: 'discover.globalSourceSkipped'
};

export function GlobalResults({
    globalStatus,
    globalSearching,
    added,
    addingKey,
    showMisses,
    onToggleMisses,
    onChapters,
    onFollow,
    onCompare
}: {
    globalStatus: GlobalSearchStatusDto;
    globalSearching: boolean;
    added: Map<string, number>;
    addingKey: string | null;
    showMisses: boolean;
    onToggleMisses(): void;
    onChapters(manga: MangaDto, instances: MangaDto[]): void;
    onFollow(manga: MangaDto): void;
    onCompare(instances: MangaDto[]): void;
}) {
    const { t } = useI18n();
    const merged = useMemo(() => mergeTitles(globalStatus.results), [globalStatus.results]);

    const missGroups = globalStatus.results.filter(group => group.mangas.length === 0);
    const missEmptyCount = missGroups.filter(group => group.status === 'ok').length;
    const missFailedCount = missGroups.length - missEmptyCount;
    const failedCount = globalStatus.results.filter(group => group.status !== 'ok').length;
    const percent = globalStatus.total > 0 ? (globalStatus.completed / globalStatus.total) * 100 : 100;

    let statusSummary: ReactNode;
    if (globalSearching) {
        statusSummary = t('discover.globalProgress', { done: globalStatus.completed, total: globalStatus.total });
    } else if (globalStatus.cancelled || !globalStatus.done) {
        statusSummary = t('discover.globalCancelled');
    } else {
        statusSummary = (
            <>
                {t('discover.globalDone', { total: globalStatus.total })}
                {failedCount > 0 && <span className="text-amber-400"> — {t('discover.globalDoneFail', { n: failedCount })}</span>}
            </>
        );
    }

    return (
        <div className="space-y-3">
            <div role="status" className="flex items-center gap-3 text-xs text-muted">
                {globalSearching && <Spinner size={14} />}
                <span>{statusSummary}</span>
                {globalSearching && (
                    <div className="min-w-10 flex-1">
                        <ProgressBar value={percent} />
                    </div>
                )}
            </div>

            {merged.length > 0 && (
                <SearchResults
                    query={globalStatus.query}
                    results={merged}
                    added={added}
                    addingKey={addingKey}
                    onChapters={onChapters}
                    onFollow={onFollow}
                    onCompare={onCompare}
                />
            )}
            {merged.length === 0 && globalSearching && (
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                    {[0, 1, 2, 3].map(index => (
                        <Card key={index} className="flex gap-3 p-3">
                            <Skeleton className="aspect-[2/3] w-[26%] max-w-24 flex-none rounded-lg" />
                            <div className="flex-1 space-y-2">
                                <Skeleton className="h-4 w-3/4" />
                                <Skeleton className="h-3 w-1/2" />
                                <Skeleton className="mt-3 h-7 w-2/3" />
                            </div>
                        </Card>
                    ))}
                </div>
            )}

            {missGroups.length > 0 && (
                <Card className="p-3">
                    <button
                        type="button"
                        onClick={onToggleMisses}
                        className="flex w-full items-center gap-2 text-left text-xs text-faint transition-colors hover:text-fg"
                    >
                        <IconChevronDown size={14} className={`flex-none transition-transform ${showMisses ? 'rotate-180' : ''}`} />
                        <span>{t('discover.globalMissSummary', { empty: missEmptyCount, failed: missFailedCount })}</span>
                    </button>
                    {showMisses && (
                        <div className="mt-3 grid grid-cols-1 gap-1.5 sm:grid-cols-2 xl:grid-cols-3">
                            {missGroups.map(group => (
                                <div key={group.sourceId} className="flex min-w-0 items-center gap-2 text-xs text-faint">
                                    <span className="min-w-0 flex-1 truncate" title={group.error ? `${group.sourceLabel} - ${group.error}` : group.sourceLabel}>
                                        {group.sourceLabel}
                                    </span>
                                    {group.status === 'ok' ? (
                                        <span className="flex-none text-faint">{t('discover.noResults')}</span>
                                    ) : (
                                        <Badge tone={group.status === 'skipped' ? undefined : 'red'}>{t(GLOBAL_STATUS_KEYS[group.status])}</Badge>
                                    )}
                                </div>
                            ))}
                        </div>
                    )}
                </Card>
            )}
            {!globalSearching && !globalStatus.cancelled && globalStatus.done && merged.length === 0 && (
                <EmptyState title={t('discover.globalNoResults')} hint={t('discover.globalNoResultsHint')} />
            )}
        </div>
    );
}

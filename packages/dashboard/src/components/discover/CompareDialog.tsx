import type { MangaDto, SourceDto } from '@tanko/shared';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { useI18n } from '../../i18n/index.js';
import { api } from '../../lib/api.js';
import { Cover } from '../Cover.js';
import { IconCheck, IconPlus, IconX } from '../icons.js';
import { Badge, Button, Modal, Spinner } from '../ui.js';
import { SourceHealth } from './SourcePicker.js';

type SourceStats = { count: number; langs: string[] } | { error: string };

function instanceKey(manga: MangaDto): string {
    return `${manga.sourceId}:${manga.id}`;
}

function countOf(stats: Map<string, SourceStats>, key: string): number {
    const stat = stats.get(key);
    return stat && 'count' in stat ? stat.count : -1;
}

export function CompareDialog({
    instances,
    sources,
    added,
    addingKey,
    onClose,
    onFollow,
    onChapters
}: {
    instances: MangaDto[];
    sources: SourceDto[];
    added: Map<string, number>;
    addingKey: string | null;
    onClose(): void;
    onFollow(manga: MangaDto): void;
    onChapters(manga: MangaDto, instances: MangaDto[]): void;
}) {
    const { t } = useI18n();
    const [stats, setStats] = useState<Map<string, SourceStats>>(new Map());
    const sourcesById = useMemo(() => new Map(sources.map(source => [source.id, source])), [sources]);

    useEffect(() => {
        const controller = new AbortController();
        setStats(new Map());
        for (const manga of instances) {
            const key = instanceKey(manga);
            api.chapters(manga.sourceId, manga.id, manga.title, controller.signal)
                .then(list => {
                    if (controller.signal.aborted) return;
                    const langs = [...new Set(list.map(chapter => chapter.language).filter((lang): lang is string => Boolean(lang)))];
                    setStats(current => new Map(current).set(key, { count: list.length, langs }));
                })
                .catch((error: unknown) => {
                    if (controller.signal.aborted) return;
                    setStats(current => new Map(current).set(key, { error: String((error as Error)?.message || error) }));
                });
        }
        return () => {
            controller.abort();
        };
    }, [instances]);

    const rows = useMemo(() => {
        if (!instances.every(manga => stats.has(instanceKey(manga)))) return instances;
        return [...instances].sort((a, b) => countOf(stats, instanceKey(b)) - countOf(stats, instanceKey(a)) || instanceKey(a).localeCompare(instanceKey(b)));
    }, [instances, stats]);
    const maxCount = rows.length > 0 ? Math.max(...rows.map(row => countOf(stats, instanceKey(row)))) : 0;
    const head = instances[0];

    return (
        <Modal
            overlayClassName="z-[60] bg-black/70"
            panelClassName="flex max-h-[80vh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-line bg-canvas shadow-2xl shadow-black/60"
            onClose={onClose}
            ariaLabel={t('discover.compareTitle')}
        >
            <div className="flex items-start gap-3 border-b border-line px-4 py-3">
                <Cover title={head.title || '?'} thumbnail={head.thumbnail} sourceId={head.sourceId} className="h-16 w-11 flex-none rounded-md" />
                <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-semibold" title={head.title}>
                        {head.title}
                    </div>
                    <div className="mt-0.5 text-xs text-faint">{t('discover.compareSubtitle', { n: instances.length })}</div>
                </div>
                <button
                    type="button"
                    className="flex-none rounded-md p-1 text-faint transition-colors hover:bg-line hover:text-fg"
                    onClick={onClose}
                    title={t('common.close')}
                >
                    <IconX size={16} />
                </button>
            </div>

            <div className="flex-1 space-y-2 overflow-y-auto p-3">
                <p className="px-1 text-xs text-muted">{t('discover.compareLead')}</p>
                {rows.map(manga => {
                    const source = sourcesById.get(manga.sourceId);
                    const key = instanceKey(manga);
                    const stat = stats.get(key);
                    const isAdded = added.has(key);
                    const isBest = stat && 'count' in stat && stat.count === maxCount && maxCount > 0;

                    let detail: ReactNode;
                    if (!stat) {
                        detail = (
                            <span className="inline-flex items-center gap-1.5">
                                <Spinner size={12} /> {t('common.loading')}
                            </span>
                        );
                    } else if ('error' in stat) {
                        detail = <span className="text-red-400">{stat.error}</span>;
                    } else {
                        detail = (
                            <>
                                <span className="font-medium text-fg">{t('discover.chaptersCount', { n: stat.count })}</span>
                                {stat.langs.map(lang => (
                                    <Badge key={lang} tone="blue">
                                        {lang.toUpperCase()}
                                    </Badge>
                                ))}
                            </>
                        );
                    }

                    return (
                        <div key={key} className={`rounded-lg border p-3 ${isBest ? 'border-emerald-500/40 bg-emerald-500/5' : 'border-line bg-surface'}`}>
                            <div className="flex flex-wrap items-center gap-2">
                                {source && <SourceHealth source={source} />}
                                <span className="text-sm font-medium">{source?.label ?? manga.sourceId}</span>
                                {source?.kind === 'native' && <span className="text-xs text-muted">{t('discover.native')}</span>}
                                {isBest && <Badge tone="green">{t('discover.compareBest')}</Badge>}
                            </div>
                            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-faint">{detail}</div>
                            <div className="mt-2.5 flex flex-wrap gap-1.5">
                                <Button small variant="ghost" onClick={() => onChapters(manga, instances)}>
                                    {t('discover.chapters')}
                                </Button>
                                <Button small disabled={isAdded || addingKey !== null} loading={addingKey === key} onClick={() => onFollow(manga)}>
                                    {isAdded ? <IconCheck size={13} /> : <IconPlus size={13} />}
                                    {isAdded ? t('discover.followed') : t('discover.followFrom')}
                                </Button>
                            </div>
                        </div>
                    );
                })}
            </div>
        </Modal>
    );
}

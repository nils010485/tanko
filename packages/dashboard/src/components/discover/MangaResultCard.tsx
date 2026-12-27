/**
 * Search result card shared by the single-source and the global results.
 */
import type { MangaDto } from '@tanko/shared';
import { useI18n } from '../../i18n/index.js';
import { Cover } from '../Cover.js';
import { IconCheck, IconPlus } from '../icons.js';
import { Button, Card } from '../ui.js';

export function MangaResultCard({
    manga,
    sourceLabel,
    release,
    alsoOn,
    sourceCount,
    isAdded,
    isAdding,
    followDisabled,
    onChapters,
    onFollow,
    onCompare
}: {
    manga: MangaDto;
    sourceLabel: string;
    release?: string;
    /** Other sources carrying the same title (merged global view). */
    alsoOn?: string[];
    sourceCount?: number;
    isAdded: boolean;
    isAdding: boolean;
    followDisabled: boolean;
    onChapters: (manga: MangaDto) => void;
    onFollow: (manga: MangaDto) => void;
    onCompare?: () => void;
}) {
    const { t } = useI18n();
    return (
        <Card className="flex min-w-0 gap-3 p-3 transition-colors hover:border-faint sm:gap-4">
            <button
                type="button"
                className="relative w-[26%] max-w-24 shrink-0 self-start overflow-hidden rounded-lg"
                aria-label={`${t('discover.chapters')} — ${manga.title}`}
                onClick={() => onChapters(manga)}
            >
                <Cover title={manga.title || '?'} thumbnail={manga.thumbnail} sourceId={manga.sourceId} className="aspect-[2/3] w-full" />
            </button>
            <div className="flex min-w-0 flex-1 flex-col items-start">
                <button
                    type="button"
                    onClick={() => onChapters(manga)}
                    className="line-clamp-2 max-w-full text-left font-display text-[17px] font-bold leading-tight wrap-anywhere hover:text-accent-soft sm:text-lg"
                    title={manga.title}
                >
                    {manga.title}
                </button>
                <span className="mt-1 max-w-full truncate text-xs text-muted" title={[sourceLabel, ...(alsoOn ?? [])].join(', ')}>
                    {sourceLabel}
                </span>
                {release && (
                    <span className="mt-1 max-w-full truncate text-xs text-accent-soft" title={release}>
                        {release}
                    </span>
                )}
                {onCompare && sourceCount && sourceCount > 1 ? (
                    <button type="button" className="mt-1 text-left text-xs font-medium text-accent-soft hover:underline" onClick={onCompare}>
                        {t('discover.compare')} ({t('discover.sourceCount', { n: sourceCount })})
                    </button>
                ) : null}
                <div className="mt-auto flex flex-wrap gap-1.5 pt-3">
                    <Button small variant="ghost" onClick={() => onChapters(manga)}>
                        {t('discover.chapters')}
                    </Button>
                    <Button small disabled={isAdded || followDisabled} loading={isAdding} onClick={() => onFollow(manga)}>
                        {isAdded ? <IconCheck size={13} /> : <IconPlus size={13} />}
                        {isAdded ? t('discover.followed') : t('discover.follow')}
                    </Button>
                </div>
            </div>
        </Card>
    );
}

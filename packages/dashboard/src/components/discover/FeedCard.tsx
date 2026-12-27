import type { DiscoveryItemDto, MangaDto } from '@tanko/shared';
import { useI18n } from '../../i18n/index.js';
import { mangaKey, type SearchResult } from '../../lib/search-results.js';
import { Cover } from '../Cover.js';
import { IconBookmark, IconBookmarkFilled, IconClock } from '../icons.js';
import { MangaResultCard } from './MangaResultCard.js';

export function FeedCard({
    entry,
    list,
    latest,
    time,
    added,
    addingKey,
    onChapters,
    onFollow,
    onCompare
}: {
    entry: SearchResult<DiscoveryItemDto>;
    list: boolean;
    latest: boolean;
    time: string;
    added: Map<string, number>;
    addingKey: string | null;
    onChapters(manga: MangaDto, instances: MangaDto[]): void;
    onFollow(manga: MangaDto): void;
    onCompare(instances: MangaDto[]): void;
}) {
    const { t } = useI18n();
    const { manga, instances, alsoOn } = entry;
    const followed = instances.some(m => added.has(mangaKey(m)));
    const language = manga.languages?.map(code => code.toUpperCase()).join(', ');
    const source = [entry.sourceLabel, language].filter(Boolean).join(' · ');
    const chapter = manga.chapter ? t('discover.chapterNumber', { number: manga.chapter }) : t('discover.newChapter');
    const detail = latest ? chapter : manga.genres?.slice(0, 2).join(' · ');
    const open = () => onChapters(manga, instances);
    const followLabel = followed ? t('discover.inLibrary') : t('discover.follow');
    if (list)
        return (
            <MangaResultCard
                manga={manga}
                sourceLabel={source}
                release={[detail, time].filter(Boolean).join(' · ')}
                alsoOn={alsoOn}
                sourceCount={instances.length}
                isAdded={followed}
                isAdding={addingKey === mangaKey(manga)}
                followDisabled={addingKey !== null}
                onChapters={open}
                onFollow={onFollow}
                onCompare={() => onCompare(instances)}
            />
        );
    return (
        <article className="library-card relative min-w-0 overflow-hidden rounded-[13px] border border-line bg-[#1e1b19] hover:border-faint">
            <div className="relative aspect-[2/3] overflow-hidden">
                <Cover title={manga.title} thumbnail={manga.thumbnail} sourceId={manga.sourceId} className="absolute inset-0 h-full w-full" />
                <button
                    type="button"
                    className="cover-trigger absolute inset-0"
                    title={manga.title}
                    aria-label={`${t('discover.chapters')} — ${manga.title}`}
                    onClick={open}
                />
                {instances.length > 1 && (
                    <button
                        type="button"
                        title={t('discover.compare')}
                        aria-label={t('discover.compareTitle')}
                        onClick={() => onCompare(instances)}
                        className="tap-target absolute left-2 top-2 h-8 rounded-lg border border-white/15 bg-canvas/80 px-2 text-xs font-medium text-fg hover:text-accent-soft"
                    >
                        +{alsoOn.length}
                    </button>
                )}
                <button
                    type="button"
                    aria-pressed={followed}
                    aria-label={`${followLabel} — ${manga.title}`}
                    title={followLabel}
                    disabled={addingKey !== null}
                    onClick={followed ? open : () => onFollow(manga)}
                    className={`tap-target absolute right-2 top-2 grid size-8 place-items-center rounded-lg border border-white/15 bg-canvas/80 transition hover:bg-canvas motion-safe:active:scale-90 disabled:opacity-70 ${followed ? 'text-accent-soft' : 'text-fg hover:text-accent-soft'}`}
                >
                    {followed ? <IconBookmarkFilled size={15} /> : <IconBookmark size={15} />}
                </button>
                <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-linear-to-t from-[#110f0d] via-black/70 to-transparent px-2.5 pt-16 pb-2.5 sm:px-3.5">
                    <div className="line-clamp-2 font-display text-base font-bold leading-tight text-white wrap-anywhere sm:text-[17px]">{manga.title}</div>
                    <div className="mt-1 truncate text-[11px] text-[#d2cac3] sm:text-xs">{source}</div>
                </div>
            </div>
            <button
                type="button"
                onClick={open}
                className="flex min-h-10 w-full items-center justify-between gap-1 px-2.5 py-2 text-[11px] font-medium tabular-nums hover:bg-white/5 sm:px-3 sm:text-xs"
            >
                <span className="truncate text-accent-soft" title={detail}>
                    {detail}
                </span>
                <time dateTime={manga.date} className="flex shrink-0 items-center gap-1 text-[11px] font-normal text-muted">
                    <IconClock size={12} />
                    {time}
                </time>
            </button>
        </article>
    );
}

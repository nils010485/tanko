import { type ReactNode, useMemo, useState } from 'react';
import { useI18n } from '../../i18n/index.js';
import { type DiscoveryFilters, emptyFilters, filterChoices } from '../../lib/discovery.js';
import type { SearchResult } from '../../lib/search-results.js';
import { IconChevronDown, IconEyeOff, IconSearch, IconSliders, IconX } from '../icons.js';
import { Button, Modal, Select } from '../ui.js';

export function FilterBar({
    entries,
    value,
    onChange,
    children
}: {
    entries: SearchResult[];
    value: DiscoveryFilters;
    onChange(value: DiscoveryFilters): void;
    children?: ReactNode;
}) {
    const { t, language } = useI18n();
    const [expanded, setExpanded] = useState(false);
    const [genresOpen, setGenresOpen] = useState(false);
    const { genres, languages, sources } = useMemo(() => filterChoices(entries), [entries]);
    const names = useMemo(() => new Intl.DisplayNames(language, { type: 'language' }), [language]);
    const patch = (change: Partial<DiscoveryFilters>) => onChange({ ...value, ...change });
    const count = value.include.length + value.exclude.length;
    const active = count + Number(!!value.source) + Number(!!value.language) + Number(value.hideFollowed);
    const toggle = (genre: string, mode: 'include' | 'exclude') => {
        const change = { include: value.include.filter(item => item !== genre), exclude: value.exclude.filter(item => item !== genre) };
        if (!value[mode].includes(genre)) change[mode].push(genre);
        patch(change);
    };
    return (
        <div className="space-y-3">
            {children && (
                <div className="flex flex-wrap items-center gap-2">
                    <label className="relative min-w-0 flex-1">
                        <IconSearch size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-faint" />
                        <input
                            type="search"
                            value={value.title}
                            onChange={event => patch({ title: event.target.value })}
                            aria-label={t('discover.filterTitle')}
                            placeholder={t('discover.byTitle')}
                            title={t('discover.filtersHint')}
                            className="h-10 w-full rounded-[10px] border border-line bg-surface pl-9 pr-3 text-sm placeholder:text-faint focus:border-accent/60"
                        />
                    </label>
                    {children}
                </div>
            )}
            <button
                type="button"
                className="flex min-h-10 items-center gap-2 text-sm text-muted sm:hidden"
                aria-expanded={expanded}
                onClick={() => setExpanded(!expanded)}
            >
                <IconSliders size={15} />
                {t('library.filtersToggle')}
                {active > 0 && <span className="text-accent-soft">{active}</span>}
                <IconChevronDown size={14} />
            </button>
            <div className={`${expanded ? 'flex' : 'hidden'} flex-wrap items-center gap-2 sm:flex`}>
                {(sources.length > 1 || value.source) && (
                    <Select
                        ariaLabel={t('discover.source')}
                        value={value.source}
                        onChange={source => patch({ source })}
                        options={[{ value: '', label: t('discover.allSources') }, ...sources]}
                        className="h-10 max-sm:w-full sm:max-w-52 sm:text-[13px]"
                    />
                )}
                {(languages.length > 0 || value.language) && (
                    <Select
                        ariaLabel={t('discover.allLanguages')}
                        value={value.language}
                        onChange={language => patch({ language })}
                        options={[
                            { value: '', label: t('discover.allLanguages') },
                            ...languages.map(id => ({ value: id, label: /^[a-z]{2,3}$/.test(id) ? (names.of(id) ?? id) : id }))
                        ]}
                        className="h-10 max-sm:w-full sm:max-w-52 sm:text-[13px]"
                    />
                )}
                {(genres.some(([id]) => id) || count > 0) && (
                    <Button small variant="ghost" className={`h-10 ${count ? 'text-accent-soft' : ''}`} onClick={() => setGenresOpen(true)}>
                        {t('discover.genres')}
                        {count > 0 && ` (${count})`} <IconChevronDown size={14} />
                    </Button>
                )}
                <button
                    type="button"
                    aria-pressed={value.hideFollowed}
                    onClick={() => patch({ hideFollowed: !value.hideFollowed })}
                    className="flex h-10 items-center gap-2 rounded-[10px] border border-line bg-surface px-3 text-[13px] text-muted hover:text-fg aria-pressed:border-accent/40 aria-pressed:bg-accent/10 aria-pressed:text-accent-soft"
                >
                    <IconEyeOff size={14} />
                    {t('discover.hideFollowed')}
                </button>
                {(active > 0 || value.title) && (
                    <button type="button" className="min-h-10 px-2 text-xs text-accent-soft hover:underline" onClick={() => onChange(emptyFilters)}>
                        {t('library.filtersClear')}
                    </button>
                )}
            </div>
            {genresOpen && (
                <Modal
                    ariaLabel={t('discover.genres')}
                    onClose={() => setGenresOpen(false)}
                    overlayClassName="z-50 bg-black/70"
                    panelClassName="flex max-h-[85dvh] w-full max-w-md flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-xl"
                >
                    <div className="flex items-center justify-between p-4">
                        <h3 className="font-display text-lg font-bold">{t('discover.genres')}</h3>
                        <button
                            type="button"
                            aria-label={t('common.close')}
                            className="tap-target grid size-8 place-items-center text-muted hover:text-fg"
                            onClick={() => setGenresOpen(false)}
                        >
                            <IconX size={16} />
                        </button>
                    </div>
                    <p className="px-4 pb-3 text-xs text-muted">{t('discover.filtersHint')}</p>
                    <div className="min-h-0 divide-y divide-line overflow-y-auto border-y border-line px-3">
                        {genres.map(([id, item]) => {
                            const label = item.label || t('discover.unknownGenre');
                            return (
                                <div key={id} className="flex items-center gap-1 py-1 text-[13px]">
                                    <span className="min-w-0 flex-1 wrap-anywhere">
                                        {label} <span className="text-xs text-faint">{item.count}</span>
                                    </span>
                                    {(['include', 'exclude'] as const).map(mode => (
                                        <button
                                            type="button"
                                            key={mode}
                                            aria-label={`${t(`discover.${mode}`)} — ${label}`}
                                            aria-pressed={value[mode].includes(id)}
                                            onClick={() => toggle(id, mode)}
                                            className={`min-h-10 rounded-lg px-2 text-xs text-muted hover:bg-card ${mode === 'include' ? 'aria-pressed:bg-accent/10 aria-pressed:text-accent-soft' : 'aria-pressed:bg-red-500/10 aria-pressed:text-red-300'}`}
                                        >
                                            {t(`discover.${mode}`)}
                                        </button>
                                    ))}
                                </div>
                            );
                        })}
                    </div>
                    <div className="flex justify-between gap-2 p-3">
                        <Button variant="ghost" onClick={() => patch({ include: [], exclude: [] })}>
                            {t('library.filtersClear')}
                        </Button>
                        <Button onClick={() => setGenresOpen(false)}>{t('common.close')}</Button>
                    </div>
                </Modal>
            )}
        </div>
    );
}

import type { SourceDto } from '@tanko/shared';
import type React from 'react';
import { useEffect, useRef, useState } from 'react';

import { useI18n } from '../../i18n/index.js';
import { statusLabel } from '../../lib/sources.js';
import { IconAlert, IconCheck, IconChevronDown, IconEye, IconEyeOff, IconSearch } from '../icons.js';

const LIST_ID = 'source-picker-list';

export function SourceHealth({ source }: { source: SourceDto }) {
    const { t } = useI18n();
    if (source.health === 'error')
        return (
            <span className="inline-flex items-center gap-1 text-xs text-amber-300">
                <IconAlert size={13} />
                {t('discover.healthError')}
            </span>
        );
    if (source.health === 'checking') return <span className="text-xs text-muted">{t('discover.healthChecking')}</span>;
    return null;
}

export function SourcePicker({
    sources,
    visibleSources,
    moreCount,
    currentSource,
    sourceId,
    sourceQuery,
    comboOpen,
    showHidden,
    hiddenCount,
    comboRef,
    onToggle,
    onQuery,
    onPick,
    onToggleShowHidden
}: {
    sources: SourceDto[];
    visibleSources: SourceDto[];
    /** Sources matching the filter but hidden by the display cap (> 0 shows a hint). */
    moreCount: number;
    currentSource: SourceDto | undefined;
    sourceId: string;
    sourceQuery: string;
    comboOpen: boolean;
    showHidden: boolean;
    hiddenCount: number;
    comboRef: React.Ref<HTMLDivElement>;
    onToggle(): void;
    onQuery(value: string): void;
    onPick(source: SourceDto): void;
    onToggleShowHidden(): void;
}) {
    const { t } = useI18n();
    const [activeIndex, setActiveIndex] = useState(0);
    const trigger = useRef<HTMLButtonElement>(null);
    const activeId = visibleSources[activeIndex]?.id;
    useEffect(() => {
        if (comboOpen && activeId) document.getElementById(`${LIST_ID}-opt-${activeId}`)?.scrollIntoView({ block: 'nearest' });
    }, [activeId, comboOpen]);
    // reopen on the current source, reset when the filter narrows the list
    // biome-ignore lint/correctness/useExhaustiveDependencies: reopen should land on the current selection, not re-run on every list change
    useEffect(() => {
        if (comboOpen) {
            setActiveIndex(
                Math.max(
                    0,
                    visibleSources.findIndex(source => source.id === sourceId)
                )
            );
        }
    }, [comboOpen]);

    return (
        <div className="relative max-w-full max-sm:w-full" ref={comboRef}>
            <button
                type="button"
                ref={trigger}
                onClick={onToggle}
                aria-haspopup="listbox"
                aria-expanded={comboOpen}
                aria-controls={comboOpen ? LIST_ID : undefined}
                title={
                    currentSource
                        ? [
                              statusLabel(currentSource.health, t),
                              currentSource.healthLatencyMs && `${currentSource.healthLatencyMs} ms`,
                              ...(currentSource.tags ?? [])
                          ]
                              .filter(Boolean)
                              .join(' — ')
                        : undefined
                }
                className="flex h-10 w-full items-center justify-between gap-2 rounded-[10px] border border-line bg-surface px-3 text-[13px] transition-colors hover:border-faint"
            >
                <span className="truncate font-medium sm:max-w-56">{currentSource?.label ?? t('discover.pickSource')}</span>
                {currentSource && <SourceHealth source={currentSource} />}
                <IconChevronDown size={16} className="text-faint" />
            </button>

            {comboOpen && (
                <div className="absolute z-20 mt-2 w-full sm:w-80 origin-top animate-menu-in overflow-hidden rounded-lg border border-line bg-card shadow-xl shadow-black/40">
                    <div className="flex items-center gap-2 border-b border-line px-3 py-2">
                        <IconSearch size={14} className="text-faint" />
                        <input
                            // biome-ignore lint/a11y/noAutofocus: the combobox search should be focused as soon as it opens
                            autoFocus
                            aria-label={t('discover.filterSources')}
                            role="combobox"
                            aria-expanded="true"
                            aria-controls={LIST_ID}
                            aria-autocomplete="list"
                            aria-activedescendant={visibleSources[activeIndex] ? `${LIST_ID}-opt-${visibleSources[activeIndex].id}` : undefined}
                            value={sourceQuery}
                            onChange={event => {
                                setActiveIndex(0);
                                onQuery(event.target.value);
                            }}
                            onKeyDown={event => {
                                if (event.key === 'ArrowDown') {
                                    event.preventDefault();
                                    setActiveIndex(index => Math.max(0, Math.min(index + 1, visibleSources.length - 1)));
                                } else if (event.key === 'ArrowUp') {
                                    event.preventDefault();
                                    setActiveIndex(index => Math.max(index - 1, 0));
                                } else if (event.key === 'Enter') {
                                    const source = visibleSources[activeIndex];
                                    if (source) {
                                        event.preventDefault();
                                        onPick(source);
                                    }
                                } else if (event.key === 'Escape') {
                                    event.preventDefault();
                                    onToggle();
                                    trigger.current?.focus();
                                }
                            }}
                            placeholder={t('discover.filterSources')}
                            className="w-full bg-transparent text-sm outline-none placeholder:text-faint"
                        />
                    </div>
                    <div className="max-h-80 overflow-y-auto" role="listbox" id={LIST_ID} aria-label={t('discover.pickSource')}>
                        {visibleSources.map((source, index) => (
                            <button
                                type="button"
                                key={source.id}
                                id={`${LIST_ID}-opt-${source.id}`}
                                role="option"
                                aria-selected={source.id === sourceId}
                                onClick={() => onPick(source)}
                                className={`flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm transition-colors hover:bg-line ${source.id === sourceId || index === activeIndex ? 'bg-line/70' : ''}`}
                            >
                                <span className="flex-1 truncate">{source.label}</span>
                                <SourceHealth source={source} />
                                {source.kind === 'native' && <span className="text-xs text-faint">{t('discover.native')}</span>}
                                {source.id === sourceId && <IconCheck size={14} className="text-accent-soft" />}
                            </button>
                        ))}
                        {visibleSources.length === 0 && <div className="px-3 py-4 text-center text-sm text-faint">{t('discover.noSourceMatch')}</div>}
                    </div>
                    <div className="flex items-center justify-between border-t border-line px-3 py-2 text-xs text-faint">
                        <span>
                            {showHidden ? t('discover.sourcesCount', { n: sources.length }) : t('discover.sourcesVisible', { n: sources.length - hiddenCount })}
                            {hiddenCount > 0 && `, ${t('discover.hiddenCount', { n: hiddenCount })}`}
                            {moreCount > 0 && `, ${t('discover.sourcePickerMore', { n: moreCount })}`}
                        </span>
                        <button type="button" onClick={onToggleShowHidden} className="flex items-center gap-1.5 text-muted transition-colors hover:text-fg">
                            {showHidden ? (
                                <>
                                    <IconEyeOff size={13} /> {t('discover.hideHidden')}
                                </>
                            ) : (
                                <>
                                    <IconEye size={13} /> {t('discover.showHidden')}
                                </>
                            )}
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
}

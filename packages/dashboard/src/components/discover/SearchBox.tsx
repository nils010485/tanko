import { type RefObject, useState } from 'react';
import { useI18n } from '../../i18n/index.js';
import { IconClock, IconSearch, IconSquare, IconX } from '../icons.js';
import { Button } from '../ui.js';

export function SearchBox({
    query,
    onChange,
    onSearch,
    onStop,
    running,
    disabled,
    suggestions,
    inputRef
}: {
    query: string;
    onChange(value: string): void;
    onSearch(value: string): void;
    onStop(): void;
    running: boolean;
    disabled: boolean;
    suggestions: string[];
    inputRef: RefObject<HTMLInputElement>;
}) {
    const { t } = useI18n();
    const [open, setOpen] = useState(false);
    const [index, setIndex] = useState(-1);
    const expanded = open && suggestions.length > 0;
    const submit = (value: string) => {
        setOpen(false);
        setIndex(-1);
        if (value.trim() && !disabled) onSearch(value.trim());
    };
    return (
        <div className="flex items-center gap-2">
            <div className="relative min-w-0 flex-1">
                <IconSearch size={18} className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-faint" />
                <input
                    ref={inputRef}
                    role="combobox"
                    aria-label={t('discover.searchPlaceholder')}
                    aria-expanded={expanded}
                    aria-controls="recent-searches"
                    aria-autocomplete="list"
                    autoComplete="off"
                    aria-activedescendant={expanded && suggestions[index] ? `recent-${index}` : undefined}
                    value={query}
                    className="h-12 w-full rounded-xl border border-line bg-surface pl-11 pr-10 text-base transition-colors placeholder:text-faint focus:border-accent/70"
                    placeholder={t('discover.searchPlaceholder')}
                    onChange={event => {
                        setIndex(-1);
                        setOpen(true);
                        onChange(event.target.value);
                    }}
                    onFocus={() => {
                        setOpen(true);
                        setIndex(-1);
                    }}
                    onBlur={() => setOpen(false)}
                    onKeyDown={event => {
                        if (event.nativeEvent.isComposing) return;
                        if (event.key === 'Escape') {
                            setOpen(false);
                            setIndex(-1);
                        }
                        if (event.key === 'Enter') {
                            event.preventDefault();
                            submit(expanded ? (suggestions[index] ?? query) : query);
                        }
                        if (suggestions.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
                            event.preventDefault();
                            setOpen(true);
                            setIndex(event.key === 'ArrowDown' ? Math.min(index + 1, suggestions.length - 1) : Math.max(-1, index - 1));
                        }
                    }}
                />
                {query ? (
                    <button
                        type="button"
                        aria-label={t('discover.clearSearch')}
                        onClick={() => {
                            onChange('');
                            inputRef.current?.focus();
                        }}
                        className="absolute inset-y-0 right-1 grid w-10 place-items-center text-muted hover:text-fg"
                    >
                        <IconX size={16} />
                    </button>
                ) : (
                    <kbd className="pointer-events-none absolute right-4 top-1/2 hidden -translate-y-1/2 font-sans text-xs text-faint sm:block">Ctrl K</kbd>
                )}
                {expanded && (
                    <div
                        id="recent-searches"
                        role="listbox"
                        aria-label={t('discover.searchHistory')}
                        className="absolute z-20 mt-2 w-full origin-top animate-menu-in rounded-xl border border-line bg-card p-1.5 shadow-xl"
                    >
                        {suggestions.map((item, i) => (
                            <button
                                type="button"
                                key={item}
                                id={`recent-${i}`}
                                role="option"
                                tabIndex={-1}
                                aria-selected={index === i}
                                onMouseDown={event => event.preventDefault()}
                                onClick={() => submit(item)}
                                className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left text-sm hover:bg-line aria-selected:bg-line"
                            >
                                <IconClock size={15} className="shrink-0 text-muted" />
                                <span className="truncate">{item}</span>
                            </button>
                        ))}
                    </div>
                )}
            </div>
            {running ? (
                <Button variant="ghost" className="h-12 min-w-12 rounded-xl" onClick={onStop}>
                    <IconSquare size={15} />
                    <span className="max-sm:sr-only">{t('discover.searchStop')}</span>
                </Button>
            ) : (
                <Button className="h-12 min-w-12 rounded-xl" onClick={() => submit(query)} disabled={!query.trim() || disabled}>
                    <IconSearch size={18} className="sm:hidden" />
                    <span className="max-sm:sr-only">{t('discover.searchButton')}</span>
                </Button>
            )}
        </div>
    );
}

import type { SourceDto } from '@tanko/shared';
import { useEffect, useState } from 'react';
import type { TFunction } from '../i18n/index.js';
import { api } from '../lib/api.js';

interface Props {
    t: TFunction;
    ids: string[];
    hideAdult: boolean;
    onChange: (ids: string[]) => void;
}

export function SetupSources({ t, ids, hideAdult, onChange }: Props) {
    const [sources, setSources] = useState<SourceDto[]>();
    const [failed, setFailed] = useState(false);
    const [query, setQuery] = useState('');
    useEffect(() => {
        if (failed) return;
        let active = true;
        api.sources()
            .then(data => {
                if (active) setSources(data);
            })
            .catch(() => {
                if (active) setFailed(true);
            });
        return () => {
            active = false;
        };
    }, [failed]);
    if (failed)
        return (
            <div>
                <p role="alert">{t('setup.sourceError')}</p>
                <button type="button" onClick={() => setFailed(false)}>
                    {t('setup.retry')}
                </button>
            </div>
        );
    if (!sources) return <p role="status">{t('common.loading')}</p>;
    const selected = new Set(ids);
    const available = sources.filter(source => !source.hidden && !(hideAdult && source.tags.some(tag => /^(adult|hentai|porn)$/i.test(tag))));
    const unavailable = selected.size - available.filter(source => selected.has(source.id)).length;
    const needle = query.trim().toLowerCase();
    const matches = available.filter(source => [source.label, source.id, source.url].some(value => value?.toLowerCase().includes(needle)));
    return (
        <>
            <input
                type="search"
                aria-label={t('sources.search')}
                placeholder={t('sources.search')}
                value={query}
                onChange={e => setQuery(e.target.value)}
                onKeyDown={e => {
                    if (e.key === 'Enter') e.preventDefault();
                }}
            />
            <small aria-live="polite">
                {t('setup.selected', { count: ids.length })}
                {unavailable > 0 && ` · ${t('setup.unavailable', { count: unavailable })}`}
            </small>
            {matches.length ? (
                <div className="setup-list">
                    {matches.map(({ id, label }) => (
                        <label key={id}>
                            <input
                                type="checkbox"
                                checked={selected.has(id)}
                                onChange={e => onChange(e.target.checked ? [...ids, id] : ids.filter(value => value !== id))}
                            />
                            <span>
                                {label} <small>{id}</small>
                            </span>
                        </label>
                    ))}
                </div>
            ) : (
                <small>{t('setup.noSources')}</small>
            )}
        </>
    );
}

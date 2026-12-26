import type { AppSettingsResponseDto, QueueSettingsDto, ScheduleSettingsDto } from '@tanko/shared';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { LANGUAGES, useI18n, useTranslation } from '../i18n/index.js';
import { api } from '../lib/api.js';
import { SetupKitsune } from './SetupKitsune.js';
import { SetupSources } from './SetupSources.js';
import './SetupWizard.css';

interface Props {
    onClose: () => void;
    authEnabled: boolean;
    firstRun: boolean;
}

type Draft = Pick<AppSettingsResponseDto, 'uiLanguage' | 'preferredLanguages' | 'hideAdultSources'> &
    Pick<QueueSettingsDto, 'dataDirectory' | 'chapterFormat'> &
    Pick<ScheduleSettingsDto, 'enabled' | 'cron' | 'autoDownload'> & { globalSearchSourceIds: string[] | null };

const languages = ['En', 'Fr', 'Es', 'Pt', 'Tr', 'It', 'De', 'Ru', 'Ja', 'Ko', 'Zh'] as const;
const review = 5;

function safeUrl(value: string) {
    if (!/^https:\/\/[a-zA-Z0-9._:/%~-]+$/.test(value)) return null;
    try {
        const url = new URL(value);
        if (url.href !== value && url.href !== `${value}/`) return null;
        return value.replace(/\/+$/, '');
    } catch {
        return null;
    }
}

export default function SetupWizard({ onClose, authEnabled, firstRun }: Props) {
    const dialog = useRef<HTMLDialogElement>(null);
    const focusStep = useCallback((heading: HTMLHeadingElement | null) => {
        if (!heading) return;
        heading.focus({ preventScroll: true });
        dialog.current?.scrollTo(0, 0);
    }, []);
    const [loadFailed, setLoadFailed] = useState(false);
    const [draft, setDraft] = useState<Draft>();
    const [editing, setEditing] = useState<Draft>();
    const [step, setStep] = useState(0);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<'setup.saveError' | 'setup.skipError'>();
    const [guide, setGuide] = useState(false);
    const [issuer, setIssuer] = useState('');
    const [client, setClient] = useState('');
    const [publicUrl, setPublicUrl] = useState('');
    const { language } = useI18n();
    const locale = draft?.uiLanguage ?? language;
    const t = useTranslation(locale);
    const steps = [t('settings.languages'), t('setup.access'), t('settings.sources'), t('setup.storage'), t('setup.tracking'), t('setup.review')];
    const titles = [
        t('setup.welcome'),
        t('setup.accessTitle'),
        t('setup.sourcesTitle'),
        t('setup.storageTitle'),
        t('setup.trackingTitle'),
        t('setup.reviewTitle')
    ];
    const access = t(authEnabled ? 'setup.active' : 'setup.inactive');
    const hints = [t('setup.languageHint'), access, t('setup.sourcesHint'), t('setup.storageHint'), t('setup.trackingHint'), t('setup.reviewHint')];

    useLayoutEffect(() => {
        const el = dialog.current;
        el?.showModal();
        return () => el?.close();
    }, []);

    useEffect(() => {
        if (loadFailed) return;
        let active = true;
        Promise.all([api.settings(), api.schedule()])
            .then(([settings, { settings: schedule }]) => {
                if (!active) return;
                const {
                    uiLanguage,
                    preferredLanguages,
                    hideAdultSources,
                    queue: { dataDirectory, chapterFormat }
                } = settings;
                const { enabled, cron, autoDownload } = schedule;
                const ids = settings.globalSearchSourceIds ?? [];
                setDraft({
                    globalSearchSourceIds: ids.length ? ids : null,
                    uiLanguage,
                    preferredLanguages,
                    hideAdultSources,
                    dataDirectory,
                    chapterFormat,
                    enabled,
                    cron,
                    autoDownload
                });
            })
            .catch(() => {
                if (active) setLoadFailed(true);
            });
        return () => {
            active = false;
        };
    }, [loadFailed]);

    function go(next: number) {
        setError(undefined);
        setStep(next);
    }

    async function finish(values?: Draft) {
        if (busy) return;
        setBusy(true);
        setError(undefined);
        try {
            if (values) {
                const { enabled, cron, autoDownload, dataDirectory, ...settings } = values;
                await api.updateSettings({ ...settings, globalSearchSourceIds: settings.globalSearchSourceIds ?? [], dataDirectory: dataDirectory.trim() });
                await api.updateSchedule({ enabled, cron, autoDownload });
            }
            await api.completeSetup();
            if (values) location.reload();
            else onClose();
        } catch {
            setError(values ? 'setup.saveError' : 'setup.skipError');
            setBusy(false);
        }
    }

    const url = safeUrl(publicUrl);
    const provider = safeUrl(issuer);
    const valid = provider && url && /^https:\/\/[^/]+$/.test(url) && /^[a-zA-Z0-9._-]+$/.test(client);

    function fields(values: Draft) {
        const update = (patch: Partial<Draft>) => setDraft({ ...values, ...patch });
        const {
            globalSearchSourceIds: ids,
            preferredLanguages,
            uiLanguage,
            hideAdultSources,
            dataDirectory,
            chapterFormat,
            enabled,
            cron,
            autoDownload
        } = values;
        const choices = new Map<string, string>(languages.map(code => [code.toLowerCase(), t(`settings.language${code}`)]));
        for (const code of preferredLanguages) if (!choices.has(code)) choices.set(code, code);
        const formats = { cbz: t('settings.formatCbz'), img: t('settings.formatImg') };
        const rates = new Map([
            ['0 */6 * * *', t('schedule.cron6')],
            ['0 * * * *', t('setup.hourly')],
            ['0 8,20 * * *', t('schedule.cronTwiceADay')],
            ['0 8 * * *', t('schedule.cronDaily')]
        ]);
        if (!rates.has(cron)) rates.set(cron, cron);
        rates.set('', t('setup.manual'));
        switch (step) {
            case 0:
                return (
                    <>
                        <label>
                            {t('settings.interfaceLanguage')}
                            <select value={uiLanguage} onChange={e => update({ uiLanguage: e.target.value === 'fr' ? 'fr' : 'en' })}>
                                {LANGUAGES.map(item => (
                                    <option key={item.value} value={item.value}>
                                        {item.label}
                                    </option>
                                ))}
                            </select>
                        </label>
                        <div>{t('setup.chapters')}</div>
                        <div className="setup-languages">
                            {Array.from(choices, ([code, label]) => (
                                <label key={code}>
                                    <input
                                        type="checkbox"
                                        checked={preferredLanguages.includes(code)}
                                        onChange={e =>
                                            update({
                                                preferredLanguages: e.target.checked
                                                    ? [...preferredLanguages, code]
                                                    : preferredLanguages.filter(item => item !== code)
                                            })
                                        }
                                    />
                                    {label}
                                </label>
                            ))}
                        </div>
                        <small>{t('setup.allLanguages')}</small>
                    </>
                );
            case 1:
                return (
                    <>
                        {!authEnabled && <p>{t('setup.warning')}</p>}
                        <small>{t('setup.managed')}</small>
                        <label>
                            <input type="checkbox" checked={guide} onChange={e => setGuide(e.target.checked)} />
                            {t('setup.guide')}
                        </label>
                        {guide && (
                            <>
                                <label>
                                    {t('setup.issuer')}
                                    <input
                                        type="url"
                                        required
                                        value={issuer}
                                        placeholder="https://auth.example.org"
                                        onChange={e => setIssuer(e.target.value)}
                                    />
                                </label>
                                <label>
                                    {t('setup.client')}
                                    <input required value={client} placeholder="tanko" onChange={e => setClient(e.target.value)} />
                                </label>
                                <label>
                                    {t('setup.public')}
                                    <input
                                        type="url"
                                        required
                                        value={publicUrl}
                                        placeholder="https://tanko.example.org"
                                        onChange={e => setPublicUrl(e.target.value)}
                                    />
                                </label>
                                {valid ? (
                                    <>
                                        <small>{t('setup.instructions')}</small>
                                        <pre dir="ltr">{`OIDC_ISSUER=${provider}\nOIDC_CLIENT_ID=${client}\nOIDC_PUBLIC_URL=${url}`}</pre>
                                        <small>
                                            {t('setup.callback')}: <code>{url}/auth/callback</code>
                                        </small>
                                    </>
                                ) : (
                                    <small>{t('setup.invalid')}</small>
                                )}
                            </>
                        )}
                    </>
                );
            case 2:
                return (
                    <>
                        <label>
                            {t('setup.scope')}
                            <select value={ids ? 'selected' : 'all'} onChange={e => update({ globalSearchSourceIds: e.target.value === 'all' ? null : [] })}>
                                <option value="all">{t('setup.everySource')}</option>
                                <option value="selected">{t('setup.selection')}</option>
                            </select>
                        </label>
                        {ids && (
                            <SetupSources t={t} ids={ids} hideAdult={hideAdultSources} onChange={globalSearchSourceIds => update({ globalSearchSourceIds })} />
                        )}
                        {ids?.length === 0 && <small>{t('setup.pick')}</small>}
                        <label>
                            <input type="checkbox" checked={hideAdultSources} onChange={e => update({ hideAdultSources: e.target.checked })} />
                            {t('settings.hideAdultSources')}
                        </label>
                        <small>{t(hideAdultSources ? 'settings.hideAdultSourcesWarning' : 'settings.hideAdultSourcesHint')}</small>
                    </>
                );
            case 3:
                return (
                    <>
                        <label>
                            {t('setup.path')}
                            <input
                                required
                                pattern={String.raw`(?:/|[A-Za-z]:(?:/|\\)).*`}
                                title={t('setup.pathHint')}
                                value={dataDirectory}
                                onChange={e => update({ dataDirectory: e.target.value })}
                            />
                        </label>
                        <small>{t('setup.pathHint')}</small>
                        <label>
                            {t('settings.chapterFormat')}
                            <select value={chapterFormat} onChange={e => update({ chapterFormat: e.target.value === 'img' ? 'img' : 'cbz' })}>
                                {Object.entries(formats).map(([key, label]) => (
                                    <option key={key} value={key}>
                                        {label}
                                    </option>
                                ))}
                            </select>
                        </label>
                    </>
                );
            case 4:
                return (
                    <>
                        <label>
                            {t('setup.frequency')}
                            <select value={enabled ? cron : ''} onChange={e => update({ enabled: !!e.target.value, cron: e.target.value || cron })}>
                                {Array.from(rates, ([key, label]) => (
                                    <option key={key} value={key}>
                                        {label}
                                    </option>
                                ))}
                            </select>
                        </label>
                        <label>
                            <input type="checkbox" checked={autoDownload} onChange={e => update({ autoDownload: e.target.checked })} />
                            {t('setup.download')}
                        </label>
                    </>
                );
            default: {
                const summary = [
                    `${LANGUAGES.find(item => item.value === uiLanguage)?.label} / ${preferredLanguages.map(code => choices.get(code)).join(', ') || t('setup.all')}`,
                    access,
                    `${ids ? ids.join(', ') : t('setup.everySource')} — ${t(hideAdultSources ? 'setup.hidden' : 'setup.visible')}`,
                    `${dataDirectory.trim()} — ${formats[chapterFormat]}`,
                    `${rates.get(enabled ? cron : '')} — ${t(autoDownload ? 'setup.download' : 'setup.checkOnly')}`
                ];
                return summary.map((value, i) => (
                    <button
                        type="button"
                        className="setup-review"
                        key={steps[i]}
                        onClick={() => {
                            setEditing(values);
                            go(i);
                        }}
                    >
                        {steps[i]}
                        <b>{value}</b>
                    </button>
                ));
            }
        }
    }

    const blocked = (step === 2 && draft?.globalSearchSourceIds?.length === 0) || (step === 1 && guide && !valid);
    return (
        <dialog
            ref={dialog}
            lang={locale}
            className="setup-wizard"
            aria-label={t('setup.name')}
            onCancel={e => {
                e.preventDefault();
                if (!firstRun && !busy) onClose();
            }}
            onKeyDown={e => e.stopPropagation()}
        >
            <section>
                <aside>
                    <SetupKitsune key={step} />
                    <div className="setup-brand">
                        <img src="/kitsune.svg" width="34" alt="" />
                        Tanko
                    </div>
                    <ol>
                        {steps.map((label, i) => (
                            <li key={label} aria-current={step === i ? 'step' : undefined} className={i < step ? 'setup-done' : undefined}>
                                {label}
                            </li>
                        ))}
                    </ol>
                </aside>
                <form
                    autoComplete="off"
                    aria-busy={busy}
                    onSubmit={e => {
                        e.preventDefault();
                        if (!draft || busy || blocked) return;
                        if (step === review) return void finish(draft);
                        go(editing ? review : step + 1);
                        setEditing(undefined);
                    }}
                >
                    <div className="setup-meter">
                        {t('setup.name')} {step + 1} / {steps.length}
                    </div>
                    <h1 key={step} ref={focusStep} tabIndex={-1}>
                        {titles[step]}
                    </h1>
                    {draft ? (
                        <>
                            <p>{hints[step]}</p>
                            <fieldset disabled={busy} key={`fields-${step}`} aria-label={steps[step]}>
                                {fields(draft)}
                            </fieldset>
                        </>
                    ) : loadFailed ? (
                        <>
                            <p role="alert">{t('setup.loadError')}</p>
                            <button
                                type="button"
                                disabled={busy}
                                onClick={() => {
                                    setLoadFailed(false);
                                }}
                            >
                                {t('setup.retry')}
                            </button>
                        </>
                    ) : (
                        <p role="status">{t('common.loading')}</p>
                    )}
                    {error && <p role="alert">{t(error)}</p>}
                    <footer>
                        {step > 0 && (
                            <button
                                type="button"
                                disabled={busy}
                                onClick={() => {
                                    if (editing) setDraft(editing);
                                    go(editing ? review : step - 1);
                                    setEditing(undefined);
                                }}
                            >
                                {t('setup.back')}
                            </button>
                        )}
                        {(!firstRun || step === 0) && (
                            <button type="button" disabled={busy} onClick={() => (firstRun ? void finish() : onClose())}>
                                {t(firstRun ? 'setup.skip' : 'common.cancel')}
                            </button>
                        )}
                        {draft && (
                            <button className="setup-primary" type="submit" disabled={busy || blocked}>
                                {t(busy ? 'common.loading' : step === review ? 'setup.finish' : editing ? 'setup.return' : 'setup.next')}
                            </button>
                        )}
                    </footer>
                </form>
            </section>
        </dialog>
    );
}

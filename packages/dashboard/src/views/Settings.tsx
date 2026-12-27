/**
 * Settings view organized in tabbed sections: general, downloads, languages,
 * network, data & storage, sources. Edits go through a single sticky save bar;
 * interface language and cover cache apply instantly.
 */

import type { ProxySettingsDto, ProxyTestResultDto, QueueSettingsDto, SourcesUpdateStatus } from '@tanko/shared';
import { useCallback, useEffect, useState } from 'react';
import { ConfirmDialog } from '../components/confirm.js';
import { useToast } from '../components/toast.js';
import { Button, Card, ErrorBanner, Input, SectionTitle, Select, SettingRow, Skeleton, Toggle } from '../components/ui.js';
import { LANGUAGES, type TFunction, useI18n } from '../i18n/index.js';
import { api, formatBytes, invalidateSourcesCache } from '../lib/api.js';
import { useUnmounted } from '../lib/hooks.js';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Parse a number input, clamped to >= 0 (empty input resets to 0). */
function toNonNegative(value: string): number {
    return Math.max(0, Number(value) || 0);
}

type Section = 'general' | 'downloads' | 'languages' | 'network' | 'data' | 'sources';
type SettingsKey = Parameters<TFunction>[0];

const SECTIONS: Array<{ id: Section; labelKey: SettingsKey; descKey: SettingsKey }> = [
    { id: 'general', labelKey: 'settings.sectionGeneral', descKey: 'settings.sectionGeneralDesc' },
    { id: 'downloads', labelKey: 'settings.downloads', descKey: 'settings.sectionDownloadsDesc' },
    { id: 'languages', labelKey: 'settings.languages', descKey: 'settings.sectionLanguagesDesc' },
    { id: 'network', labelKey: 'settings.network', descKey: 'settings.sectionNetworkDesc' },
    { id: 'data', labelKey: 'settings.sectionData', descKey: 'settings.sectionDataDesc' },
    { id: 'sources', labelKey: 'settings.sources', descKey: 'settings.sectionSourcesDesc' }
];

const DIRECT_PROXY: ProxySettingsDto = { enabled: false, url: '' };

/** Content languages offered as filter chips (ISO codes). */
const CONTENT_LANGUAGES: Array<{ code: string; key: SettingsKey }> = [
    { code: 'en', key: 'settings.languageEn' },
    { code: 'fr', key: 'settings.languageFr' },
    { code: 'es', key: 'settings.languageEs' },
    { code: 'pt', key: 'settings.languagePt' },
    { code: 'tr', key: 'settings.languageTr' },
    { code: 'it', key: 'settings.languageIt' },
    { code: 'de', key: 'settings.languageDe' },
    { code: 'ru', key: 'settings.languageRu' },
    { code: 'ja', key: 'settings.languageJa' },
    { code: 'ko', key: 'settings.languageKo' },
    { code: 'zh', key: 'settings.languageZh' }
];

export default function Settings({ onSetup }: { onSetup: () => void }) {
    const [settings, setSettings] = useState<QueueSettingsDto | null>(null);
    const [draft, setDraft] = useState<QueueSettingsDto | null>(null);
    const [disk, setDisk] = useState<number | null>(null);
    const [languages, setLanguages] = useState<string[]>([]);
    const [savedLanguages, setSavedLanguages] = useState<string[]>([]);
    const [useCovers, setUseCovers] = useState(false);
    const [detectIncomplete, setDetectIncomplete] = useState(false);
    const [detectStalled, setDetectStalled] = useState(false);
    const [autoMigrateExact, setAutoMigrateExact] = useState(false);
    const [hideAdult, setHideAdult] = useState(false);
    const [latest, setLatest] = useState(true);
    const [newSeries, setNewSeries] = useState(true);
    const [proxy, setProxy] = useState<ProxySettingsDto>(DIRECT_PROXY);
    const [savedProxy, setSavedProxy] = useState<ProxySettingsDto>(DIRECT_PROXY);
    const [proxyTest, setProxyTest] = useState<ProxyTestResultDto | null>(null);
    const [testingProxy, setTestingProxy] = useState(false);
    const [confirmHideAdult, setConfirmHideAdult] = useState(false);
    const [section, setSection] = useState<Section>('general');
    const [confirmClear, setConfirmClear] = useState(false);
    const [updateStatus, setUpdateStatus] = useState<SourcesUpdateStatus | null>(null);
    const [updating, setUpdating] = useState(false);
    const [updateMessage, setUpdateMessage] = useState('');
    const [saving, setSaving] = useState(false);
    const [loadError, setLoadError] = useState('');
    const toast = useToast();
    const { t, language, setLanguage, formatDate } = useI18n();
    const unmounted = useUnmounted();

    const load = useCallback(async () => {
        try {
            const [data, status] = await Promise.all([api.settings(), api.sourcesUpdateStatus()]);
            if (unmounted.current) return;
            setSettings(data.queue);
            setDraft(data.queue);
            setDisk(data.diskUsedBytes);
            setLanguages(data.preferredLanguages || []);
            setSavedLanguages(data.preferredLanguages || []);
            setUseCovers(data.useFirstChapterCovers ?? false);
            setDetectIncomplete(data.incompleteSourceDetection ?? false);
            setDetectStalled(data.stalledSourceDetection ?? false);
            setAutoMigrateExact(data.autoMigrateExactMatch ?? false);
            setHideAdult(data.hideAdultSources ?? false);
            setLatest(data.showLatestChapters);
            setNewSeries(data.showNewSeries);
            setProxy(data.proxy ?? DIRECT_PROXY);
            setSavedProxy(data.proxy ?? DIRECT_PROXY);
            setUpdateStatus(status);
            setLoadError('');
        } catch (error) {
            if (!unmounted.current) {
                setLoadError((error as Error).message);
            }
        }
    }, [unmounted]);

    useEffect(() => {
        void load();
    }, [load]);

    /** One save for the whole view: queue settings + language filter. */
    const save = async () => {
        if (saving) return;
        setSaving(true);
        try {
            const data = await api.updateSettings({ ...draft, preferredLanguages: languages, proxy });
            const nextLangs = data.preferredLanguages || [];
            const nextProxy = data.proxy ?? proxy;
            setSettings(data.queue);
            setDraft(data.queue);
            setLanguages(nextLangs);
            setSavedLanguages(nextLangs);
            setProxy(nextProxy);
            setSavedProxy(nextProxy);
            invalidateSourcesCache();
            toast.success(t('settings.saved'));
        } catch (error) {
            toast.error((error as Error).message);
        } finally {
            setSaving(false);
        }
    };

    /** Discard pending edits: restore the last saved queue settings and languages. */
    const cancel = () => {
        setDraft(settings);
        setLanguages(savedLanguages);
        setProxy(savedProxy);
    };

    const applyToggle = async (
        current: boolean,
        next: boolean,
        patch: Parameters<typeof api.updateSettings>[0],
        set: (value: boolean) => void,
        onApplied?: (value: boolean) => void
    ) => {
        set(next);
        try {
            await api.updateSettings(patch);
            onApplied?.(next);
        } catch (error) {
            set(current);
            toast.error((error as Error).message);
        }
    };

    /** The cover cache is applied server-side on toggle (enabling rebuilds it in the background). */
    const toggleCovers = (value: boolean) =>
        applyToggle(useCovers, value, { useFirstChapterCovers: value }, setUseCovers, applied => {
            if (applied) {
                toast.info(t('schedule.coversRegenStarted'));
            }
        });

    const toggleDetection = (value: boolean) => applyToggle(detectIncomplete, value, { incompleteSourceDetection: value }, setDetectIncomplete);

    const toggleStalledDetection = (value: boolean) => applyToggle(detectStalled, value, { stalledSourceDetection: value }, setDetectStalled);

    const toggleAutoMigrateExact = (value: boolean) => applyToggle(autoMigrateExact, value, { autoMigrateExactMatch: value }, setAutoMigrateExact);

    /** Any edit invalidates the last probe: it tested the previous tunnel. */
    const updateProxy = (next: ProxySettingsDto) => {
        setProxy(next);
        setProxyTest(null);
    };

    /** Probe the proxy as typed (saved or not): reports the exit IP and the round-trip time. */
    const testProxyConnection = async () => {
        setProxyTest(null);
        setTestingProxy(true);
        try {
            setProxyTest(await api.testProxy(proxy.url));
        } catch (error) {
            setProxyTest({ ok: false, ms: 0, error: (error as Error).message });
        } finally {
            setTestingProxy(false);
        }
    };

    /** Turning the filter on asks for confirmation: mixed sources reduce search coverage. */
    const requestHideAdult = (value: boolean) => {
        if (value) {
            setConfirmHideAdult(true);
        } else {
            void applyHideAdult(false);
        }
    };

    const applyHideAdult = async (value: boolean) => {
        setConfirmHideAdult(false);
        await applyToggle(hideAdult, value, { hideAdultSources: value }, setHideAdult, () => invalidateSourcesCache());
    };

    /** Wipe the finished-job history after confirmation. */
    const clearHistory = async () => {
        setConfirmClear(false);
        try {
            const { removed } = await api.clearHistory();
            toast.success(t('settings.historyCleared', { n: removed }));
        } catch (error) {
            toast.error((error as Error).message);
        }
    };

    const updateSources = async () => {
        setUpdateMessage('');
        setUpdating(true);
        try {
            const { info, pack, changed, restart } = await api.updateSources();
            const diff = info.connectorCount - info.previousCount;
            let diffText = '';
            if (diff > 0) {
                diffText = ` (+${diff})`;
            } else if (diff < 0) {
                diffText = ` (${diff})`;
            }
            if (restart) {
                setUpdateMessage(t('settings.updatedRestarting', { n: info.connectorCount, diff: diffText }));
                if (await waitForRestart()) {
                    location.reload();
                }
                return;
            }
            if (pack.error) {
                setUpdateMessage(t('settings.errorPrefix', { msg: pack.error }));
            } else if (pack.applied) {
                setUpdateMessage(t('settings.packApplied', { v: pack.version }));
            } else if (changed) {
                setUpdateMessage(t('settings.updatedManual', { n: info.connectorCount, diff: diffText }));
            } else {
                setUpdateMessage(t('settings.upToDate'));
            }
            setUpdateStatus(await api.sourcesUpdateStatus());
        } catch (error) {
            setUpdateMessage(t('settings.errorPrefix', { msg: (error as Error).message }));
        } finally {
            setUpdating(false);
        }
    };

    const waitForRestart = async (): Promise<boolean> => {
        await sleep(3000);
        for (let attempt = 0; attempt < 30; attempt++) {
            if (unmounted.current) {
                return false;
            }
            try {
                const response = await fetch('/health');
                if (response.ok) {
                    return true;
                }
            } catch {
                /* still restarting */
            }
            await sleep(2000);
        }
        if (!unmounted.current) {
            setUpdateMessage(t('settings.unreachableAfterUpdate'));
        }
        return false;
    };

    if (!settings || !draft) {
        return (
            <div className="space-y-6">
                <SectionTitle>{t('settings.title')}</SectionTitle>
                {loadError ? (
                    <ErrorBanner message={loadError} onRetry={() => void load()} />
                ) : (
                    <>
                        <Skeleton className="h-9 w-full max-w-3xl" />
                        <Card className="max-w-3xl space-y-4 p-5">
                            <Skeleton className="h-4 w-1/2" />
                            <Skeleton className="h-3 w-2/3" />
                            <Skeleton className="h-8 w-full" />
                            <Skeleton className="h-8 w-full" />
                        </Card>
                    </>
                )}
            </div>
        );
    }

    /** Merge one field change into the draft queue settings. */
    const patchDraft = (patch: Partial<QueueSettingsDto>) => setDraft({ ...draft, ...patch });

    const dirty =
        JSON.stringify(draft) !== JSON.stringify(settings) ||
        JSON.stringify(languages) !== JSON.stringify(savedLanguages) ||
        JSON.stringify(proxy) !== JSON.stringify(savedProxy);
    const active = SECTIONS.find(item => item.id === section) ?? SECTIONS[0];

    return (
        <div className="space-y-6">
            <SectionTitle>{t('settings.title')}</SectionTitle>

            <div className="border-b border-line">
                <nav className="-mb-px grid grid-cols-2 gap-1 sm:grid-cols-3 xl:flex xl:flex-wrap">
                    {SECTIONS.map(item => (
                        <button
                            key={item.id}
                            type="button"
                            onClick={() => setSection(item.id)}
                            aria-current={section === item.id ? 'page' : undefined}
                            className={`border-b-2 px-2 xl:px-4 py-2.5 text-sm font-medium transition-colors ${
                                section === item.id ? 'border-accent text-accent-soft' : 'border-transparent text-muted hover:border-faint hover:text-fg'
                            }`}
                        >
                            {t(item.labelKey)}
                        </button>
                    ))}
                </nav>
            </div>

            <Card className="max-w-3xl">
                <div className="border-b border-line px-5 py-4">
                    <h2 className="text-sm font-semibold">{t(active.labelKey)}</h2>
                    <p className="mt-0.5 text-xs text-faint">{t(active.descKey)}</p>
                </div>

                <div className="divide-y divide-line px-5">
                    {section === 'general' && (
                        <>
                            <SettingRow label={t('settings.setupWizard')} hint={t(dirty ? 'settings.setupDirty' : 'settings.setupHint')}>
                                <Button onClick={onSetup} disabled={dirty || saving}>
                                    {t('settings.setupOpen')}
                                </Button>
                            </SettingRow>
                            <SettingRow label={t('settings.interfaceLanguage')} hint={t('settings.interfaceLanguageHint')}>
                                <Select
                                    value={language}
                                    onChange={value => setLanguage(value as 'en' | 'fr')}
                                    options={LANGUAGES.map(item => ({ value: item.value, label: item.label }))}
                                />
                            </SettingRow>
                            <fieldset className="min-w-0 pt-3">
                                <legend className="pt-4 text-sm font-semibold">{t('discover.title')}</legend>
                                <SettingRow label={t('discover.latest')} hint={t('settings.latestHint')}>
                                    <Toggle
                                        ariaLabel={t('discover.latest')}
                                        checked={latest}
                                        onChange={value => applyToggle(latest, value, { showLatestChapters: value }, setLatest)}
                                    />
                                </SettingRow>
                                <SettingRow label={t('discover.newSeries')} hint={t('settings.newSeriesHint')}>
                                    <Toggle
                                        ariaLabel={t('discover.newSeries')}
                                        checked={newSeries}
                                        onChange={value => applyToggle(newSeries, value, { showNewSeries: value }, setNewSeries)}
                                    />
                                </SettingRow>
                            </fieldset>
                            <SettingRow label={t('settings.useFirstChapterCovers')} hint={t('settings.useFirstChapterCoversHint')}>
                                <Toggle checked={useCovers} onChange={toggleCovers} />
                            </SettingRow>
                            <SettingRow label={t('settings.incompleteSourceDetection')} hint={t('settings.incompleteSourceDetectionHint')}>
                                <Toggle checked={detectIncomplete} onChange={toggleDetection} />
                            </SettingRow>
                            <SettingRow label={t('settings.stalledSourceDetection')} hint={t('settings.stalledSourceDetectionHint')}>
                                <Toggle checked={detectStalled} onChange={toggleStalledDetection} />
                            </SettingRow>
                            <SettingRow label={t('settings.autoMigrateExactMatch')} hint={t('settings.autoMigrateExactMatchHint')}>
                                <Toggle checked={autoMigrateExact} onChange={toggleAutoMigrateExact} />
                            </SettingRow>
                        </>
                    )}

                    {section === 'downloads' && (
                        <>
                            <SettingRow label={t('settings.chapterFormat')} hint={t('settings.chapterFormatHint')}>
                                <Select
                                    value={draft.chapterFormat}
                                    onChange={value => patchDraft({ chapterFormat: value as QueueSettingsDto['chapterFormat'] })}
                                    options={[
                                        { value: 'cbz', label: t('settings.formatCbz') },
                                        { value: 'img', label: t('settings.formatImg') }
                                    ]}
                                />
                            </SettingRow>
                            <SettingRow label={t('settings.dataDirectory')} hint={t('settings.dataDirectoryHint')}>
                                <Input className="w-64" value={draft.dataDirectory} onChange={value => patchDraft({ dataDirectory: value })} />
                            </SettingRow>
                            <SettingRow label={t('settings.layout')} hint={t('settings.layoutHint')}>
                                <Select
                                    value={draft.directoryLayout ?? 'source'}
                                    onChange={value => patchDraft({ directoryLayout: value as 'source' | 'series' })}
                                    options={[
                                        { value: 'source', label: t('settings.layoutSource') },
                                        { value: 'series', label: t('settings.layoutSeries') }
                                    ]}
                                />
                            </SettingRow>
                            <SettingRow label={t('settings.parallelSources')} hint={t('settings.parallelSourcesHint')}>
                                <Select
                                    value={String(draft.parallelSources)}
                                    onChange={value => patchDraft({ parallelSources: Number(value) })}
                                    options={[1, 2, 3, 4].map(n => ({ value: String(n), label: String(n) }))}
                                />
                            </SettingRow>
                            <SettingRow
                                label={t('settings.concurrencyPerSource')}
                                hint={t('settings.concurrencyPerSourceHint', { total: draft.parallelSources * draft.concurrencyPerSource })}
                            >
                                <Select
                                    value={String(draft.concurrencyPerSource)}
                                    onChange={value => patchDraft({ concurrencyPerSource: Number(value) })}
                                    options={[1, 2, 3, 4, 5, 6].map(n => ({ value: String(n), label: String(n) }))}
                                />
                            </SettingRow>
                            <SettingRow label={t('settings.throttle')} hint={t('settings.throttleHint')}>
                                <Input
                                    type="number"
                                    className="w-24"
                                    value={String(draft.throttleMs)}
                                    onChange={value => patchDraft({ throttleMs: toNonNegative(value) })}
                                />
                            </SettingRow>
                        </>
                    )}

                    {section === 'languages' && (
                        <div className="py-4">
                            <p className="mb-3 text-xs text-faint">{t('settings.languagesHint')}</p>
                            <div className="flex flex-wrap gap-2">
                                {CONTENT_LANGUAGES.map(item => {
                                    const selected = languages.includes(item.code);
                                    return (
                                        <button
                                            key={item.code}
                                            type="button"
                                            onClick={() => setLanguages(selected ? languages.filter(code => code !== item.code) : [...languages, item.code])}
                                            className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                                                selected ? 'border-accent bg-accent/10 text-accent-soft' : 'border-line bg-line text-muted hover:border-faint'
                                            }`}
                                        >
                                            {t(item.key)}
                                        </button>
                                    );
                                })}
                            </div>
                        </div>
                    )}

                    {section === 'network' && (
                        <>
                            <SettingRow label={t('settings.proxyEnabled')} hint={t('settings.proxyEnabledHint')}>
                                <Toggle checked={proxy.enabled} onChange={enabled => updateProxy({ ...proxy, enabled })} />
                            </SettingRow>
                            <SettingRow label={t('settings.proxyUrl')} hint={t('settings.proxyUrlHint')}>
                                <div className="flex items-center gap-2">
                                    <Input
                                        className="min-w-0 w-72"
                                        value={proxy.url}
                                        placeholder="socks5h://user:pass@host:1080"
                                        onChange={url => updateProxy({ ...proxy, url })}
                                        onEnter={testProxyConnection}
                                    />
                                    <Button small variant="ghost" loading={testingProxy} onClick={testProxyConnection} disabled={testingProxy}>
                                        {testingProxy ? t('settings.proxyTesting') : t('settings.proxyTest')}
                                    </Button>
                                </div>
                            </SettingRow>
                            {proxyTest && (
                                <div className={`pb-4 text-xs ${proxyTest.ok ? 'text-emerald-400' : 'text-red-400'}`}>
                                    {proxyTest.ok
                                        ? t('settings.proxyTestOk', { ms: proxyTest.ms, ip: proxyTest.ip ?? '?' })
                                        : t('settings.proxyTestFailed', { msg: proxyTest.error ?? '' })}
                                </div>
                            )}
                        </>
                    )}

                    {section === 'data' && (
                        <>
                            <SettingRow label={t('settings.historyRetention')} hint={t('settings.historyRetentionHint')}>
                                <Input
                                    type="number"
                                    className="w-24"
                                    value={String(draft.historyRetentionDays)}
                                    onChange={value => patchDraft({ historyRetentionDays: toNonNegative(value) })}
                                />
                            </SettingRow>
                            <SettingRow label={t('settings.clearHistory')} hint={t('settings.clearHistoryHint')}>
                                <Button small variant="danger" onClick={() => setConfirmClear(true)}>
                                    {t('settings.clearHistory')}
                                </Button>
                            </SettingRow>
                            <div className="flex flex-wrap items-center justify-between gap-3 py-4">
                                <div>
                                    <div className="flex flex-wrap items-baseline gap-2">
                                        <span className="text-2xl font-bold text-accent-soft">{disk !== null ? formatBytes(disk) : '…'}</span>
                                        <span className="text-sm text-faint">{t('settings.storageUsed')}</span>
                                    </div>
                                    <div className="mt-1 text-xs text-faint">
                                        {t('settings.currentFolder')} <code className="break-all text-muted">{settings.dataDirectory}</code>
                                    </div>
                                </div>
                                <Button small variant="ghost" onClick={load}>
                                    {t('settings.refresh')}
                                </Button>
                            </div>
                        </>
                    )}

                    {section === 'sources' && (
                        <>
                            <SettingRow label={t('settings.hideAdultSources')} hint={t('settings.hideAdultSourcesHint')}>
                                <Toggle checked={hideAdult} onChange={requestHideAdult} />
                            </SettingRow>
                            <div className="flex flex-wrap items-center justify-between gap-3 py-4">
                                <div>
                                    <div className="flex flex-wrap items-baseline gap-2">
                                        <span className="text-2xl font-bold text-accent-soft">{updateStatus ? updateStatus.activeCount : '…'}</span>
                                        <span className="text-sm text-faint">{t('settings.sourcesAvailable')}</span>
                                    </div>
                                    <div className="mt-1 text-xs text-faint">
                                        {t('settings.lastUpdate')}{' '}
                                        {updateStatus?.last
                                            ? `${formatDate(updateStatus.last.date)} · ${String(updateStatus.last.commit).slice(0, 7)}`
                                            : t('settings.never')}
                                        {updateStatus?.pack?.last ? ` · pack ${updateStatus.pack.last.version}` : ''}
                                    </div>
                                    {updateMessage && <div className="mt-1 text-xs text-sky-300">{updateMessage}</div>}
                                </div>
                                <Button loading={updating} onClick={updateSources} disabled={updating || !!updateStatus?.running}>
                                    {updating ? t('settings.updatingSources') : t('settings.updateSources')}
                                </Button>
                            </div>
                        </>
                    )}
                </div>
            </Card>

            {dirty && (
                <div className="sticky bottom-4 z-10 flex max-w-3xl flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-surface/95 px-5 py-3 shadow-lg shadow-black/40 backdrop-blur">
                    <span className="text-sm text-muted">{t('settings.unsavedChanges')}</span>
                    <div className="ml-auto flex gap-2">
                        <Button small variant="ghost" onClick={cancel} disabled={saving}>
                            {t('common.cancel')}
                        </Button>
                        <Button small onClick={save} loading={saving} disabled={saving}>
                            {t('common.save')}
                        </Button>
                    </div>
                </div>
            )}

            <ConfirmDialog
                open={confirmHideAdult}
                title={t('settings.hideAdultSources')}
                body={t('settings.hideAdultSourcesWarning')}
                confirmLabel={t('settings.hideAdultSourcesConfirm')}
                danger={false}
                onConfirm={() => applyHideAdult(true)}
                onCancel={() => setConfirmHideAdult(false)}
            />

            <ConfirmDialog
                open={confirmClear}
                title={t('settings.clearHistory')}
                body={t('settings.clearHistoryConfirm')}
                onConfirm={clearHistory}
                onCancel={() => setConfirmClear(false)}
            />
        </div>
    );
}

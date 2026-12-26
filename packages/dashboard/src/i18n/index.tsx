import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { api, getBootstrap } from '../lib/api.js';
import { safeStorage } from '../lib/storage.js';
import { en } from './en.js';

type Dictionary = typeof en;

/** Local seed so French users do not get an English flash on every load. */
const STORAGE_KEY = 'tanko-language';

type UiLanguage = 'en' | 'fr';

export const LANGUAGES: Array<{ value: UiLanguage; label: string }> = [
    { value: 'en', label: 'English' },
    { value: 'fr', label: 'Français' }
];

const loadedDictionaries: Partial<Record<UiLanguage, Dictionary>> = { en };

/** Translate `key` in the active language, interpolating `{param}` placeholders. */
export type TFunction = (key: keyof Dictionary, params?: Record<string, string | number>) => string;

interface I18nApi {
    language: UiLanguage;
    setLanguage: (language: UiLanguage) => void;
    t: TFunction;
    /** Short date+time formatted for the active language. */
    formatDate: (iso?: string) => string;
}

const I18nContext = createContext<I18nApi | null>(null);

export function useI18n(): I18nApi {
    const value = useContext(I18nContext);
    if (!value) {
        throw new Error('useI18n() must be used inside <I18nProvider>');
    }
    return value;
}

export function useTranslation(language: UiLanguage): TFunction {
    const [dictVersion, setDictVersion] = useState(0);

    useEffect(() => {
        if (language === 'fr' && !loadedDictionaries.fr) {
            void import('./fr.js').then(mod => {
                loadedDictionaries.fr = mod.fr;
                setDictVersion(v => v + 1);
            });
        }
    }, [language]);

    return useMemo<TFunction>(() => {
        void dictVersion;
        const dict = loadedDictionaries[language] ?? en;
        return (key, params) => {
            let text: string = dict[key] ?? en[key] ?? String(key);
            if (params) {
                for (const [name, value] of Object.entries(params)) {
                    text = text.split(`{${name}}`).join(String(value));
                }
            }
            return text;
        };
    }, [language, dictVersion]);
}

export function I18nProvider({ children }: { children: ReactNode }) {
    const [language, setLanguageState] = useState<UiLanguage>(() => (safeStorage.get(STORAGE_KEY) === 'fr' ? 'fr' : 'en'));
    const t = useTranslation(language);
    const userChose = useRef(false);

    useEffect(() => {
        let active = true;
        void getBootstrap().then(boot => {
            if (!active || !boot) {
                return;
            }
            return api
                .settings()
                .then(settings => {
                    if (active && !userChose.current) {
                        setLanguageState(settings.uiLanguage);
                        safeStorage.set(STORAGE_KEY, settings.uiLanguage);
                    }
                })
                .catch(() => undefined);
        });
        return () => {
            active = false;
        };
    }, []);

    const setLanguage = useCallback((next: UiLanguage) => {
        userChose.current = true;
        setLanguageState(next);
        safeStorage.set(STORAGE_KEY, next);
        api.updateSettings({ uiLanguage: next }).catch(() => undefined);
    }, []);

    useEffect(() => {
        document.documentElement.lang = language;
    }, [language]);

    const formatDate = useMemo(() => {
        const formatter = new Intl.DateTimeFormat(language === 'fr' ? 'fr-FR' : 'en-GB', {
            day: '2-digit',
            month: '2-digit',
            hour: '2-digit',
            minute: '2-digit'
        });
        return (iso?: string) => {
            if (!iso) {
                return '-';
            }
            return formatter.format(new Date(iso));
        };
    }, [language]);

    const value = useMemo<I18nApi>(() => ({ language, setLanguage, t, formatDate }), [language, setLanguage, t, formatDate]);

    return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

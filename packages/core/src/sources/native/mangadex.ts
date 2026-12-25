/**
 * Native MangaDex connector: live API search + chapter lists + at-home pages.
 * The legacy connector relies on a stale static catalog snapshot
 * (websites.hakuneko.download/mangadex.json) which misses recent series;
 * this adapter talks to https://api.mangadex.org directly and shadows the
 * legacy connector (same id, registered first in the registry).
 */

import { retryAfterMs } from '../../shims/request.js';
import type { ChapterInfo, ChapterOptions, HealthResult, MangaInfo, PageList, SourceAdapter } from '../types.js';
import { SourceError } from '../types.js';
import { checkHealthViaProbe, createThrottle } from './http.js';

const API = 'https://api.mangadex.org';

// MangaDex splits some languages into regional codes, while the server's
// language preference works on 2-letter codes (es-la counts as es): expand
// each preferred code so the fetch matches what the downstream filter allows
const REGIONAL_LANGUAGES: Record<string, string[]> = {
    es: ['es-la'],
    pt: ['pt-br'],
    zh: ['zh-hk']
};

// MangaDex's edge proof-of-work challenger targets browser impersonators: a
// browser-looking User-Agent gets "403 Bot challenge not passed" while an
// identified API client goes straight through. Declare ourselves, don't spoof.
const UA = 'Tanko (+https://github.com/nils010485/tanko)';
const CONTENT_RATINGS = ['safe', 'suggestive', 'erotica', 'pornographic'];

/** Subset of the MangaDex v5 JSON:API shapes Tanko reads. */
interface MangadexLocalizedString {
    [language: string]: string | undefined;
}
interface MangadexMangaAttributes {
    title?: MangadexLocalizedString;
    altTitles?: MangadexLocalizedString[];
    availableTranslatedLanguages?: string[];
}
interface MangadexChapterAttributes {
    chapter?: string;
    title?: string;
    volume?: string;
    translatedLanguage?: string;
    externalUrl?: string;
}
interface MangadexEntity<A> {
    id: string;
    attributes?: A;
    relationships?: Array<{ type: string; attributes?: { fileName?: string } }>;
}
interface MangadexListResponse<A> {
    data?: Array<MangadexEntity<A>>;
}
interface MangadexAtHomeResponse {
    baseUrl?: string;
    chapter?: { hash?: string; data?: string[]; dataSaver?: string[] };
}

function isMangadexHost(hostname: string): boolean {
    const host = hostname.toLowerCase();
    return host === 'mangadex.org' || host.endsWith('.mangadex.org') || host === 'mangadex.network' || host.endsWith('.mangadex.network');
}

function safeAtHomeSegment(value: string): boolean {
    return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) && !value.includes('..');
}

export class MangaDexConnector implements SourceAdapter {
    readonly kind = 'native' as const;
    readonly id = 'mangadex';
    readonly label = 'MangaDex';
    readonly tags = ['manga', 'multi-lingual', 'high-quality'];
    readonly url = 'https://mangadex.org';

    async initialize(): Promise<void> {
        // stateless API, nothing to warm up
    }

    async searchMangas(query: string, options?: ChapterOptions): Promise<MangaInfo[]> {
        const url = this._apiUrl('/manga');
        url.searchParams.set('title', query);
        url.searchParams.set('limit', '10');
        url.searchParams.set('order[relevance]', 'desc');
        url.searchParams.append('includes[]', 'cover_art');
        url.searchParams.set('hasAvailableChapters', 'true');
        const json = await this._fetch<MangadexListResponse<MangadexMangaAttributes>>(url);
        // one entry per usable title: scanlation names often live in altTitles
        // ("Damn Reincarnation" vs official "My Blasted Reincarnated Life")
        const results: MangaInfo[] = [];
        for (const manga of json.data || []) {
            const attributes = manga.attributes || {};
            const titles = [...new Set([this._pickTitle(attributes), ...this._altTitles(attributes)].filter(Boolean))];
            for (const title of titles) {
                results.push({
                    id: manga.id,
                    title,
                    url: `${this.url}/title/${manga.id}`,
                    thumbnail: this._coverUrl(manga),
                    languages: attributes.availableTranslatedLanguages?.filter(Boolean)
                });
            }
        }
        return options?.languages?.length ? this._withReadableChapters(results, options.languages) : results;
    }

    private async _withReadableChapters(mangas: MangaInfo[], languages: string[]): Promise<MangaInfo[]> {
        const wanted = new Set(languages.map(code => code.slice(0, 2).toLowerCase()));
        const unique = new Map<string, MangaInfo>();
        for (const manga of mangas) {
            if (!unique.has(manga.id)) {
                unique.set(manga.id, manga);
            }
        }
        const readable = new Map<string, boolean>();
        await Promise.all(
            [...unique.values()].map(async manga => {
                const plausible = !manga.languages?.length || manga.languages.some(code => wanted.has(code.slice(0, 2).toLowerCase()));
                readable.set(manga.id, plausible ? await this._hasReadableChapter(manga.id, languages) : true);
            })
        );
        return mangas.filter(manga => readable.get(manga.id));
    }

    private async _hasReadableChapter(mangaId: string, languages: string[]): Promise<boolean> {
        const url = this._apiUrl('/chapter');
        url.searchParams.set('manga', mangaId);
        url.searchParams.set('limit', '1');
        url.searchParams.set('includeExternalUrl', '0');
        for (const language of languages) {
            for (const code of [language, ...(REGIONAL_LANGUAGES[language] ?? [])]) {
                url.searchParams.append('translatedLanguage[]', code);
            }
        }
        await this._throttle();
        try {
            const response = await fetch(url, {
                headers: { 'User-Agent': UA, Accept: 'application/json' },
                signal: AbortSignal.timeout(15000)
            });
            if (!response.ok) {
                await response.body?.cancel().catch(() => undefined);
                return true;
            }
            const json = (await response.json()) as { total?: number };
            return (json.total ?? 0) > 0;
        } catch {
            return true;
        }
    }

    async getChapters(manga: MangaInfo, options?: ChapterOptions): Promise<ChapterInfo[]> {
        const chapters: ChapterInfo[] = [];
        const seen = new Set<string>(); // language+chapter duplicates across scanlation groups
        for (let offset = 0; ; offset += 100) {
            const url = this._apiUrl('/chapter');
            url.searchParams.set('manga', manga.id);
            url.searchParams.set('limit', '100');
            url.searchParams.set('offset', String(offset));
            url.searchParams.set('order[chapter]', 'asc');
            url.searchParams.set('includeFutureUpdates', '0');
            // server-side language preference: fetching only the wanted
            // languages divides the page count of multilingual series
            for (const language of options?.languages ?? []) {
                for (const code of [language, ...(REGIONAL_LANGUAGES[language] ?? [])]) {
                    url.searchParams.append('translatedLanguage[]', code);
                }
            }
            const json = await this._fetch<MangadexListResponse<MangadexChapterAttributes>>(url);
            const data = json.data || [];
            for (const item of data) {
                const attributes = item.attributes || {};
                if (attributes.externalUrl) {
                    continue; // chapters hosted elsewhere are not downloadable
                }
                const chapter = attributes.chapter || '';
                const language = attributes.translatedLanguage || undefined;
                // dedupe on language+number (NOT title: scanlation groups name
                // the same chapter differently) - titled chapters without a
                // number (oneshots, extras) dedupe on their title instead
                const key = chapter ? `${language}:c${chapter}` : `${language}:t:${attributes.title || item.id}`;
                if (seen.has(key)) {
                    continue;
                }
                seen.add(key);
                chapters.push({
                    id: item.id,
                    title: this._chapterTitle(attributes),
                    language
                });
            }
            if (data.length < 100) {
                break;
            }
        }
        return chapters;
    }

    async getPages(_manga: MangaInfo, chapter: ChapterInfo): Promise<PageList> {
        // at-home server URLs are short-lived: resolve right before downloading
        const json = await this._fetch<MangadexAtHomeResponse>(new URL(`/at-home/server/${chapter.id}`, API));
        const baseUrl = json.baseUrl;
        const chapterData = json.chapter || {};
        const hash = chapterData.hash;
        const files: string[] = chapterData.dataSaver || chapterData.data || [];
        const quality = chapterData.dataSaver ? 'data-saver' : 'data';
        if (!baseUrl || !hash || files.length === 0) {
            throw new SourceError(`No pages for chapter ${chapter.id} on MangaDex`, this.id);
        }
        let base: URL;
        try {
            base = new URL(baseUrl);
        } catch {
            throw new SourceError(`Invalid MangaDex page host: ${baseUrl}`, this.id);
        }
        if (base.protocol !== 'https:' || !isMangadexHost(base.hostname) || !safeAtHomeSegment(hash) || !files.every(safeAtHomeSegment)) {
            throw new SourceError(`Invalid MangaDex page host: ${baseUrl}`, this.id);
        }
        return files.map(file => `${base.href.replace(/\/+$/, '')}/${quality}/${hash}/${file}`);
    }

    async checkHealth(): Promise<HealthResult> {
        return checkHealthViaProbe(async () => {
            const response = await fetch(`${API}/manga?limit=1`, {
                headers: { 'User-Agent': UA },
                signal: AbortSignal.timeout(15000)
            });
            await response.body?.cancel().catch(() => undefined);
            return { ok: response.ok, error: `HTTP ${response.status}` };
        });
    }

    /** API endpoint with the shared content-rating filter. */
    private _apiUrl(path: string): URL {
        const url = new URL(path, API);
        for (const rating of CONTENT_RATINGS) {
            url.searchParams.append('contentRating[]', rating);
        }
        return url;
    }

    /** English title first, then romanized, then any title/alt-title. */
    private _pickTitle(attributes: MangadexMangaAttributes): string {
        const title = attributes.title || {};
        if (title.en) {
            return title.en;
        }
        const first = Object.values(title)[0];
        if (typeof first === 'string' && first) {
            return first;
        }
        for (const alt of attributes.altTitles || []) {
            if (alt.en) {
                return alt.en;
            }
        }
        return '';
    }

    /** English and romanized alt-titles (where scanlation names usually live). */
    private _altTitles(attributes: MangadexMangaAttributes): string[] {
        const titles: string[] = [];
        for (const alt of attributes.altTitles || []) {
            for (const key of ['en', 'ja-ro', 'ko-ro', 'zh-ro']) {
                if (typeof alt[key] === 'string' && alt[key]) {
                    titles.push(alt[key]);
                }
            }
        }
        return titles;
    }

    private _coverUrl(manga: MangadexEntity<MangadexMangaAttributes>): string | undefined {
        const relation = (manga.relationships || []).find(item => item.type === 'cover_art');
        const fileName = relation?.attributes?.fileName;
        return fileName ? `https://uploads.mangadex.org/covers/${manga.id}/${fileName}.256.jpg` : undefined;
    }

    /** "Vol.03 Ch.0012 - Title" - the number parser extracts volume/chapter markers. */
    private _chapterTitle(attributes: MangadexChapterAttributes): string {
        let title = '';
        if (attributes.volume) {
            title += `Vol.${attributes.volume}`;
        }
        if (attributes.chapter) {
            title += ` Ch.${attributes.chapter}`;
        }
        if (attributes.title) {
            title += `${title ? ' - ' : ''}${attributes.title}`;
        }
        return title || `Chapter ${attributes.chapter || '?'}`;
    }

    /** ~4 req/s to stay well under the public API rate limit. */
    private readonly _throttle = createThrottle(250);

    private async _fetch<T>(url: URL, attempt = 0): Promise<T> {
        await this._throttle();
        let retryAfter: number | undefined;
        let retryable = true;
        try {
            const response = await fetch(url, {
                headers: { 'User-Agent': UA, Accept: 'application/json' },
                signal: AbortSignal.timeout(30000)
            });
            if (response.status === 429 || response.status >= 500) {
                // honor the server's Retry-After hint when it sent one
                retryAfter = retryAfterMs(response);
                await response.body?.cancel().catch(() => undefined);
                throw new SourceError(`HTTP ${response.status}`, this.id);
            }
            if (!response.ok) {
                retryable = false;
                await response.body?.cancel().catch(() => undefined);
                throw new SourceError(`GET ${url.pathname} returned ${response.status}`, this.id);
            }
            return await response.json();
        } catch (error) {
            if (retryable && attempt < 2) {
                await new Promise(resolve => setTimeout(resolve, retryAfter ?? 2000 * (attempt + 1)));
                return this._fetch(url, attempt + 1);
            }
            throw error instanceof SourceError ? error : new SourceError(`GET ${url.pathname} failed`, this.id, error);
        }
    }
}

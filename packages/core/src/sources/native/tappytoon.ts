/**
 * Native connector for Tappytoon (EN): anonymous device credentials are boot-
 * strapped from the __NEXT_DATA__ payload of the web discover page (Bearer
 * token + X-Device-Uuid), then used on the site API for series, chapters and
 * signed CDN page images (content-delivery). Only free/accessible chapters
 * work anonymously; adult "[Uncut]" titles throw InvalidLicense and are
 * filtered out of search results.
 */

import { randomUserAgent } from '../../shims/request.js';
import type { ChapterInfo, HealthResult, MangaInfo, PageList, SourceAdapter } from '../types.js';
import { errorMessage, SourceError } from '../types.js';
import { checkHealthViaProbe, fetchWithTimeout, noPagesError } from './http.js';

interface TappytoonHeaders {
    Authorization?: string;
    'X-Device-Uuid'?: string;
}
interface TappytoonComic {
    id?: number;
    title?: string;
    slug?: string;
    thumbnailUrl?: string;
    /** "uncut" = adult edition requiring a licensed account (InvalidLicense). */
    contentRating?: string;
}

interface TappytoonChapter {
    id?: number;
    title?: string;
    order?: number;
    isFree?: boolean;
    isAccessible?: boolean;
    isUserUnlocked?: boolean;
    isUserRented?: boolean;
}
interface TappytoonMedia {
    sortKey?: number;
    path?: string;
}

interface TappytoonContent {
    media?: TappytoonMedia[];
    contents?: Array<{ url?: string }>;
}

export class TappytoonConnector implements SourceAdapter {
    readonly kind = 'native' as const;
    readonly id = 'tappytoon-en';
    readonly label = 'Tappytoon';
    readonly tags = ['webtoon', 'english', 'manhwa', 'official'];
    private readonly webBase = 'https://www.tappytoon.com';
    private readonly apiBase = 'https://api-global.tappytoon.com';
    private readonly locale = 'en';
    readonly url = `${this.webBase}/en/comics/discover`;

    private headers: TappytoonHeaders | undefined;
    private initPromise: Promise<void> | undefined;

    /** Extract an anonymous Bearer + device UUID from the Next.js payload. */
    private _parseHeaders(html: string): TappytoonHeaders | null {
        const raw = html.match(/<script\s+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i)?.[1];
        if (!raw) {
            return null;
        }
        try {
            const parsed = JSON.parse(raw) as {
                props?: { initialState?: { axios?: { headers?: TappytoonHeaders } } };
            };
            const headers = parsed.props?.initialState?.axios?.headers;
            if (headers?.Authorization && headers?.['X-Device-Uuid']) {
                return { Authorization: headers.Authorization, 'X-Device-Uuid': headers['X-Device-Uuid'] };
            }
        } catch {
            /* malformed payload -> caller reports the failure */
        }
        return null;
    }

    async initialize(): Promise<void> {
        if (this.headers) {
            return;
        }
        if (this.initPromise) {
            return this.initPromise;
        }
        this.initPromise = (async () => {
            try {
                const response = await fetchWithTimeout(this.url, {
                    headers: { 'user-agent': randomUserAgent(), accept: 'text/html' },
                    redirect: 'follow'
                });
                const html = await response.text().catch(() => '');
                const headers = response.ok ? this._parseHeaders(html) : null;
                if (!headers) {
                    throw new SourceError(`__NEXT_DATA__ sans token device (HTTP ${response.status})`, this.id);
                }
                this.headers = headers;
            } catch (error) {
                if (error instanceof SourceError) {
                    throw error;
                }
                throw new SourceError(`Initialisation échouée: ${errorMessage(error)}`, this.id, error);
            } finally {
                this.initPromise = undefined;
            }
        })();
        return this.initPromise;
    }

    private async _getJson<T>(path: string, attempt = 0): Promise<T> {
        await this.initialize();
        const usedHeaders = this.headers;
        try {
            const response = await fetchWithTimeout(`${this.apiBase}${path}`, {
                headers: {
                    'user-agent': randomUserAgent(),
                    accept: 'application/json',
                    ...(usedHeaders || {})
                }
            });
            if (response.status === 401 && attempt === 0) {
                await response.body?.cancel().catch(() => undefined);
                if (this.headers === usedHeaders) {
                    this.headers = undefined;
                }
                return await this._getJson<T>(path, 1);
            }
            if (!response.ok) {
                const message = (await response.json().catch(() => null)) as { message?: string } | null;
                throw new SourceError(`API ${response.status}${message?.message ? `: ${message.message}` : ''} sur ${path}`, this.id);
            }
            return (await response.json()) as T;
        } catch (error) {
            if (error instanceof SourceError) {
                throw error;
            }
            throw new SourceError(`Requête API échouée: ${errorMessage(error)}`, this.id, error);
        }
    }

    async searchMangas(query: string): Promise<MangaInfo[]> {
        const data = await this._getJson<TappytoonComic[]>(`/comics?locale=${this.locale}`);
        const needle = query.trim().toLowerCase();
        return (
            data
                // "uncut" (adult [Uncut] editions) always answer InvalidLicense anonymously
                .filter(comic => comic.contentRating !== 'uncut')
                .filter((comic): comic is TappytoonComic & { id: number; title: string } => !!comic.id && !!comic.title)
                .filter(comic => !needle || comic.title?.toLowerCase().includes(needle))
                .map(comic => ({
                    id: String(comic.id),
                    title: comic.title?.replace(/\s+/g, ' ').trim(),
                    url: `${this.webBase}/en/comics/${comic.slug || comic.id}`,
                    thumbnail: comic.thumbnailUrl || undefined
                }))
        );
    }

    /** Anonymous devices only reach free/unlocked chapters; the rest errors. */
    private _isReadable(chapter: TappytoonChapter): boolean {
        return !!(chapter.isAccessible && (chapter.isFree || chapter.isUserUnlocked || chapter.isUserRented));
    }

    async getChapters(manga: MangaInfo): Promise<ChapterInfo[]> {
        const data = await this._getJson<TappytoonChapter[]>(`/comics/${manga.id}/chapters`);
        const chapters = data
            .filter((chapter): chapter is TappytoonChapter & { id: number } => !!chapter.id && this._isReadable(chapter))
            .map(chapter => ({
                id: String(chapter.id),
                title: chapter.title || (chapter.order != null ? `Episode ${chapter.order}` : `Episode ${chapter.id}`),
                language: this.locale,
                url: `${this.webBase}/en/comics/${manga.id}/episodes/${chapter.id}`
            }));
        if (chapters.length === 0) {
            throw new SourceError(`Aucun chapitre accessible anonymement pour "${manga.title}" (titre payant ou [Uncut] ?)`, this.id);
        }
        // already oldest -> newest
        return chapters;
    }

    async getPages(_manga: MangaInfo, chapter: ChapterInfo): Promise<PageList> {
        const data = await this._getJson<TappytoonContent>(`/content-delivery/contents?chapterId=${chapter.id}&variant=high&locale=${this.locale}`);
        const images = data.media
            ? data.media
                  .filter((item): item is TappytoonMedia & { path: string } => !!item.path)
                  .sort((a, b) => (a.sortKey || 0) - (b.sortKey || 0))
                  .map(item => item.path)
            : (data.contents || []).map(item => item.url).filter((url): url is string => !!url);
        if (images.length === 0) {
            throw noPagesError(chapter, this);
        }
        return images;
    }

    async checkHealth(): Promise<HealthResult> {
        return checkHealthViaProbe(async () => {
            await this.initialize();
            const data = await this._getJson<TappytoonComic[]>(`/comics?locale=${this.locale}`);
            return { ok: data.length > 0, error: 'Catalogue vide' };
        });
    }
}

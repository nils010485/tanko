/**
 * Native connector for HentaiHand: the old HTML scraper is obsolete, the site
 * is now a Laravel app exposing a complete public JSON API (paginated catalog,
 * full-text search, comic details, chapter images on cdn.hentaihand.com).
 * Comic resolution requires the slug (linkcode/id 404s).
 */

import { isAntiBotShell, isChallengeShell } from '../../shims/browser.js';
import { browserFetch, browserFetchBinary } from '../../shims/browser-session.js';
import { randomUserAgent } from '../../shims/request.js';
import type { ChapterInfo, HealthResult, MangaInfo, PageList, SourceAdapter } from '../types.js';
import { errorMessage, NOT_IN_BROWSER_MODE, SourceError } from '../types.js';
import { BrowserEscalationTransport, checkHealthWithEscalation } from './browser-escalation.js';
import { noPagesError } from './http.js';

interface HentaiHandComic {
    slug?: string;
    title?: string;
    cover_url?: string;
    image_url?: string;
    thumb_url?: string;
}

interface HentaiHandImage {
    page?: number;
    source_url?: string;
}

function tryParseJson(body: string): unknown {
    try {
        return JSON.parse(body);
    } catch {
        return null;
    }
}

function isChallengeBody(status: number, body: string): boolean {
    return status === 403 || status === 503 ? isAntiBotShell(body, status) : isChallengeShell(body);
}

export class HentaiHandConnector implements SourceAdapter {
    readonly kind = 'native' as const;
    readonly id = 'hentaihand';
    readonly label = 'HentaiHand';
    readonly tags = ['hentai', 'adult', 'english'];
    private readonly base = 'https://hentaihand.com';
    private readonly cdn = 'https://cdn.hentaihand.com';
    readonly url = this.base;
    private readonly _transport = new BrowserEscalationTransport({ id: this.id, base: this.base });

    private async _getJson<T>(url: string): Promise<T> {
        const body = await this._transport.requestText(url, {
            headers: { 'user-agent': randomUserAgent(), accept: 'application/json' }
        });
        const json = tryParseJson(body);
        if (json === null || typeof json !== 'object') {
            throw new SourceError(`Réponse JSON invalide sur ${new URL(url).pathname}`, this.id);
        }
        return json as T;
    }

    async searchMangas(query: string): Promise<MangaInfo[]> {
        const data = await this._getJson<{ data?: HentaiHandComic[] }>(`${this.base}/api/comics?q=${encodeURIComponent(query.trim())}&page=1`);
        return (data.data || [])
            .filter((comic): comic is HentaiHandComic & { slug: string; title: string } => !!comic.slug && !!comic.title)
            .map(comic => ({
                id: comic.slug,
                title: comic.title?.replace(/\s+/g, ' ').trim(),
                url: `${this.base}/comics/${comic.slug}`,
                thumbnail: comic.thumb_url || comic.cover_url || comic.image_url || undefined
            }));
    }

    /** One-shot doujin site: a comic is its own single "chapter". */
    async getChapters(manga: MangaInfo): Promise<ChapterInfo[]> {
        const slug = manga.id.split('/').pop() || manga.id;
        const comic = await this._getJson<HentaiHandComic>(`${this.base}/api/comics/${slug}`);
        if (!comic.slug) {
            throw new SourceError(`Comic introuvable: ${slug} (slug requis, linkcode refusé)`, this.id);
        }
        return [
            {
                id: comic.slug,
                title: comic.title || manga.title,
                url: `${this.base}/comics/${comic.slug}`
            }
        ];
    }

    async getPages(_manga: MangaInfo, chapter: ChapterInfo): Promise<PageList> {
        const slug = chapter.id.split('/').pop() || chapter.id;
        const data = await this._getJson<{ images?: HentaiHandImage[] }>(`${this.base}/api/comics/${slug}/images`);
        const images = (data.images || [])
            .filter((image): image is HentaiHandImage & { source_url: string } => !!image.source_url)
            .sort((a, b) => (a.page || 0) - (b.page || 0))
            .map(image => image.source_url);
        if (images.length === 0) {
            throw noPagesError(chapter, this);
        }
        return images;
    }

    async fetchPageImage(url: string): Promise<{ mime: string; data: Uint8Array }> {
        const origin = new URL(url).origin;
        if (!this._transport.browserMode || (origin !== this.base && origin !== this.cdn)) {
            throw new Error(NOT_IN_BROWSER_MODE);
        }
        const response = await browserFetchBinary(origin, url);
        if (response.status !== 200) {
            throw new Error(`HTTP ${response.status}`);
        }
        return { mime: response.mime, data: response.data };
    }

    async checkHealth(): Promise<HealthResult> {
        return checkHealthWithEscalation(
            this._transport,
            startedAt => this._probeRaw(startedAt),
            startedAt => this._probeBrowser(startedAt)
        );
    }

    private async _probeRaw(startedAt: number): Promise<{ result: HealthResult; antibot: boolean }> {
        try {
            const response = await fetch(`${this.base}/api/comics?page=1`, {
                headers: { 'user-agent': randomUserAgent(), accept: 'application/json' },
                redirect: 'follow',
                signal: AbortSignal.timeout(20000)
            });
            const body = await response.text().catch(() => '');
            const antibot = isChallengeBody(response.status, body);
            if (response.ok && !antibot) {
                const catalogue = tryParseJson(body) as { total?: number } | null;
                return {
                    result: {
                        ok: !!catalogue?.total,
                        latencyMs: Date.now() - startedAt,
                        error: catalogue?.total ? undefined : 'Catalogue vide (API modifiée ?)'
                    },
                    antibot: false
                };
            }
            return {
                result: {
                    ok: false,
                    latencyMs: Date.now() - startedAt,
                    error: antibot ? `anti-bot: Cloudflare challenge (HTTP ${response.status})` : `HTTP ${response.status}`
                },
                antibot
            };
        } catch (error) {
            return { result: { ok: false, latencyMs: Date.now() - startedAt, error: errorMessage(error) }, antibot: false };
        }
    }

    private async _probeBrowser(startedAt: number): Promise<HealthResult> {
        const response = await browserFetch(this.base, `${this.base}/api/comics?page=1`);
        const catalogue = tryParseJson(response.body) as { total?: number } | null;
        const challenged = isChallengeShell(response.body);
        const ok = response.ok && !challenged && !!catalogue?.total;
        if (ok) {
            this._transport.markBrowserVerified();
        }
        let error: string | undefined;
        if (!ok) {
            error =
                response.ok && !challenged
                    ? 'Catalogue vide (API modifiée ?)'
                    : `anti-bot: Cloudflare challenge not solved (HTTP ${response.status} via browser)`;
        }
        return { ok, latencyMs: Date.now() - startedAt, via: ok ? 'browser' : undefined, error };
    }
}

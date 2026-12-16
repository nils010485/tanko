import { parseDocument } from '../../shims/dom.js';
import type { ChapterInfo, HealthResult, MangaInfo, PageList, SourceAdapter } from '../types.js';
import { SourceError } from '../types.js';
import { absoluteUrl, checkHealthViaProbe, fetchNativeText, lazySrc, noPagesError, pinToOrigin } from './http.js';

export class MgKomikConnector implements SourceAdapter {
    readonly kind = 'native' as const;
    readonly id = 'mgkomik';
    readonly label = 'MG Komik';
    readonly tags = ['manga', 'indonesian'];
    private readonly base = 'https://one.mgkomik.to';
    readonly url = this.base;

    private async _getText(url: string): Promise<string> {
        return fetchNativeText(url, { id: this.id, headers: { 'accept-language': 'id,*;q=0.5' } });
    }

    async searchMangas(query: string): Promise<MangaInfo[]> {
        const needle = query.trim();
        const document = parseDocument(await this._getText(`${this.base}/search/?q=${encodeURIComponent(needle)}`));
        const results: MangaInfo[] = [];
        const seen = new Set<string>();
        for (const card of [...document.querySelectorAll('article.card, div.card')]) {
            const anchor = card.querySelector('h3.card-title a[href], a.card-title[href]');
            const href = absoluteUrl(anchor?.getAttribute('href'), this.base);
            if (!href || seen.has(href)) {
                continue;
            }
            const title = (anchor?.getAttribute('title') || anchor?.textContent || '').replace(/\s+/g, ' ').trim();
            if (!title) {
                continue;
            }
            seen.add(href);
            const cover = card.querySelector('a.card-cover img') || card.querySelector('img');
            results.push({
                id: href,
                title,
                url: href,
                thumbnail: absoluteUrl(lazySrc(cover), this.base) || undefined
            });
        }
        return results;
    }

    async getChapters(manga: MangaInfo): Promise<ChapterInfo[]> {
        const seriesUrl = pinToOrigin(manga.url || manga.id, this.base, { id: this.id });
        const document = parseDocument(await this._getText(seriesUrl));
        const chapters: ChapterInfo[] = [];
        for (const item of [...document.querySelectorAll('ul#chList li')]) {
            const anchor = item.querySelector('a[href]');
            const href = absoluteUrl(anchor?.getAttribute('href'), this.base);
            if (!href) {
                continue;
            }
            const title = (item.querySelector('span.ch-name')?.textContent || anchor?.textContent || '').replace(/\s+/g, ' ').trim();
            if (!title) {
                continue;
            }
            chapters.push({ id: href, url: href, title });
        }
        if (chapters.length === 0) {
            throw new SourceError(`No chapters found for "${manga.title}" on ${this.label}`, this.id);
        }
        return chapters.reverse();
    }

    async getPages(_manga: MangaInfo, chapter: ChapterInfo): Promise<PageList> {
        const document = parseDocument(await this._getText(pinToOrigin(chapter.url || chapter.id, this.base, { id: this.id })));
        const images = [...document.querySelectorAll('figure.rd-page img')]
            .map(img => (img.getAttribute('src') || img.getAttribute('data-src') || '').trim())
            .filter(src => !!src && !src.startsWith('data:'))
            .map(src => absoluteUrl(src, this.base))
            .filter((src): src is string => !!src);
        if (images.length === 0) {
            throw noPagesError(chapter, this);
        }
        return images;
    }

    async checkHealth(): Promise<HealthResult> {
        return checkHealthViaProbe(async () => {
            const html = await this._getText(`${this.base}/`);
            return { ok: html.includes('/komik/'), error: "Page d'accueil sans lien /komik/ (site modifié ?)" };
        });
    }
}

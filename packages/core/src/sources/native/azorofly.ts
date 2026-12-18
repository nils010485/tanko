/**
 * Native connector for Azora Manga (https://azorafly.com, arabic/RTL): the
 * same Astro/VComics platform as VComicsConnector (report
 * scripts/casework/azoraworld.md - the legacy azoramoon.com domain redirects
 * here; no Madara, no WordPress). Search params and the reader markup differ
 * from the base connector.
 */

import { parseDocument } from '../../shims/dom.js';
import type { ChapterInfo, MangaInfo, PageList } from '../types.js';
import { noPagesError, pinToOrigin } from './http.js';
import { VComicsConnector } from './vcomics.js';

export class AzoraFlyConnector extends VComicsConnector {
    constructor() {
        super({
            id: 'azoraworld',
            label: 'Azora Manga',
            base: 'https://azorafly.com',
            tags: ['manga', 'manhwa', 'arabic'],
            language: 'ar',
            searchPerPage: 100,
            searchFallback: 'a'
        });
    }

    /** Reader images: img[data-reader-page-image] sorted by data-reader-index
     *  on /series/{slug}/chapter-{n} (plain storage.azorafly.com CDN urls). */
    override async getPages(_manga: MangaInfo, chapter: ChapterInfo): Promise<PageList> {
        const chapterUrl = pinToOrigin(chapter.url || chapter.id, this.base, { id: this.id });
        const html = await this._getText(chapterUrl);
        const document = parseDocument(html);
        const images = [...document.querySelectorAll('img[data-reader-page-image]')]
            .map(img => ({ src: img.getAttribute('src'), index: Number(img.getAttribute('data-reader-index') || 0) }))
            .filter((entry): entry is { src: string; index: number } => !!entry.src && !entry.src.startsWith('data:'))
            .sort((a, b) => a.index - b.index)
            .map(entry => new URL(entry.src.trim(), chapterUrl).href);
        if (images.length === 0) {
            throw noPagesError(chapter, this);
        }
        return images;
    }
}

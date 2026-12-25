/**
 * Native connector for KuManga (kumanga.com, spanish): the domain dances a
 * 307 ?__r= cookie loop on every request (a cookie jar is mandatory), series
 * and chapter lists are static HTML, but the reader sits behind a Cloudflare
 * challenge and Alpine.js hydration -> browser rendering. Reader images ride
 * the /img.php?src=<HEX> proxy: the hex decodes to the real eve.manga.tel CDN
 * url, which serves images without cookies.
 */

import { browserEnabled, getPageHTML, isAntiBotShell } from '../../shims/browser.js';
import { parseDocument } from '../../shims/dom.js';
import { randomUserAgent } from '../../shims/request.js';
import type { ChapterInfo, HealthResult, MangaInfo, PageList, SourceAdapter } from '../types.js';
import { SourceError } from '../types.js';
import { absoluteUrl, backgroundUrl, checkHealthViaProbe, noPagesError, pinToOrigin } from './http.js';

export class KuMangaConnector implements SourceAdapter {
    readonly kind = 'native' as const;
    readonly id = 'kumanga';
    readonly label = 'KuManga';
    readonly tags = ['manga', 'spanish'];
    readonly url = 'https://www.kumanga.com';

    private readonly base = 'https://www.kumanga.com';
    private readonly jar = new Map<string, string>();

    private _cookieHeader(): string {
        return [...this.jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
    }

    /** Manual redirect walk storing cookies: the ?__r= loop never ends otherwise. */
    private async _get(url: string, hops = 6): Promise<{ status: number; body: string; url: string }> {
        let current = url;
        for (let hop = 0; hop <= hops; hop++) {
            const sameOrigin = new URL(current).origin === new URL(this.base).origin;
            const response = await fetch(current, {
                redirect: 'manual',
                headers: {
                    'user-agent': randomUserAgent(),
                    accept: 'text/html,application/xhtml+xml',
                    'accept-language': 'es,en;q=0.5',
                    ...(sameOrigin && this.jar.size > 0 ? { cookie: this._cookieHeader() } : {})
                },
                signal: AbortSignal.timeout(30_000)
            });
            if (sameOrigin) {
                for (const cookie of response.headers.getSetCookie?.() || []) {
                    const [pair] = cookie.split(';');
                    const eq = pair.indexOf('=');
                    if (eq > 0) {
                        const name = pair.slice(0, eq).trim();
                        const value = pair.slice(eq + 1).trim();
                        if (!value) {
                            this.jar.delete(name);
                        } else if (this.jar.size < 64 || this.jar.has(name)) {
                            this.jar.set(name, value);
                        }
                    }
                }
            }
            const location = response.headers.get('location');
            if (response.status >= 300 && response.status < 400 && location) {
                await response.body?.cancel().catch(() => undefined);
                current = absoluteUrl(location, `${this.base}/`) || current;
                continue;
            }
            return { status: response.status, body: await response.text().catch(() => ''), url: current };
        }
        return { status: 0, body: '', url: current };
    }

    private async _getText(url: string): Promise<string> {
        const { status, body } = await this._get(url);
        if (status === 200 && !isAntiBotShell(body, status)) {
            return body;
        }
        if (browserEnabled()) {
            const rendered = await getPageHTML(url, 45_000).catch(() => undefined);
            if (rendered?.html && !isAntiBotShell(rendered.html)) {
                return rendered.html;
            }
        }
        const reason = status === 0 ? 'trop de redirections' : `HTTP ${status}`;
        throw new SourceError(`Page inaccessible (${reason}) sur ${new URL(url).hostname}`, this.id);
    }

    async searchMangas(query: string): Promise<MangaInfo[]> {
        const html = await this._getText(`${this.base}/`);
        const document = parseDocument(html);
        const needle = query.trim().toLowerCase();
        const results = new Map<string, MangaInfo>();
        for (const anchor of [...document.querySelectorAll('a[href*="manga/"]')]) {
            const href = absoluteUrl(anchor.getAttribute('href'), `${this.base}/`);
            const match = href?.match(/\/manga\/(\d+)\/([a-z0-9-]+)/);
            if (!href || !match) {
                continue;
            }
            const title = (anchor.textContent || '').replace(/\s+/g, ' ').trim() || match[2].replace(/-/g, ' ');
            if (!title || results.has(href)) {
                continue;
            }
            if (needle && !title.toLowerCase().includes(needle)) {
                continue;
            }
            const cover =
                backgroundUrl(anchor.querySelector('[style*="background-image"]')) ??
                backgroundUrl(anchor) ??
                backgroundUrl(anchor.parentElement?.querySelector('a.mhu-card'));
            results.set(href, {
                id: `manga/${match[1]}/${match[2]}`,
                title,
                url: href,
                thumbnail: absoluteUrl(cover, `${this.base}/`) || undefined
            });
        }
        return [...results.values()];
    }

    private static _chapterNumber(chapterId: string): number {
        return Number(chapterId.match(/capitulo\/(\d+)/)?.[1] || 0);
    }

    async getChapters(manga: MangaInfo): Promise<ChapterInfo[]> {
        const html = await this._getText(pinToOrigin(`${this.base}/${manga.id}`, this.base, { id: this.id }));
        const document = parseDocument(html);
        const chapters: ChapterInfo[] = [];
        const seen = new Set<string>();
        for (const anchor of [...document.querySelectorAll('a.media-chapter__link, a[href*="/capitulo/"]')]) {
            const href = absoluteUrl(anchor.getAttribute('href'), `${this.base}/`);
            const match = href?.match(/\/manga\/(\d+)\/capitulo\/(\d+)/);
            if (!href || !match) {
                continue;
            }
            const number = KuMangaConnector._chapterNumber(href);
            if (number > 0 && !seen.has(href)) {
                seen.add(href);
                chapters.push({ id: href, title: `Capítulo ${number}`, url: href, language: 'es' });
            }
        }
        if (chapters.length === 0) {
            throw new SourceError(`No chapters found for "${manga.title}" on ${this.label}`, this.id);
        }
        return chapters.sort((a, b) => KuMangaConnector._chapterNumber(a.id) - KuMangaConnector._chapterNumber(b.id));
    }

    /** /capitulo/<n> 302s to /manga/c/<chapterId>; the reader is /manga/leer/<id>. */
    private async _resolveReaderUrl(chapterUrl: string): Promise<string> {
        // _get follows redirects internally: its final URL is the /manga/c/ intermediate
        const { url } = await this._get(pinToOrigin(chapterUrl, this.base, { id: this.id }));
        return pinToOrigin(url.replace('/manga/c/', '/manga/leer/'), this.base, { id: this.id });
    }

    async getPages(_manga: MangaInfo, chapter: ChapterInfo): Promise<PageList> {
        const readerUrl = await this._resolveReaderUrl(chapter.url || chapter.id);
        const html = await this._getText(readerUrl);
        const document = parseDocument(html);
        const images: string[] = [];
        for (const img of [...document.querySelectorAll('img[data-src^="/img.php?src="]')]) {
            const hex = img.getAttribute('data-src')?.match(/src=([0-9A-Fa-f]+)/)?.[1];
            if (!hex || hex.length % 2 !== 0) {
                continue;
            }
            const decoded = Buffer.from(hex, 'hex').toString('utf8');
            if (decoded.startsWith('http')) {
                images.push(decoded);
            }
        }
        const unique = [...new Set(images)];
        if (unique.length === 0) {
            throw noPagesError(chapter, this);
        }
        return unique;
    }

    async checkHealth(): Promise<HealthResult> {
        return checkHealthViaProbe(async () => {
            const html = await this._getText(`${this.base}/`);
            return { ok: html.includes('manga/'), error: 'Catalogue vide (site modifié ?)' };
        });
    }
}

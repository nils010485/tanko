import { createHmac } from 'node:crypto';
import { parseDocument } from '../../shims/dom.js';
import { randomUserAgent } from '../../shims/request.js';
import type { ChapterInfo, HealthResult, MangaInfo, PageList, SourceAdapter } from '../types.js';
import { errorMessage, SourceError } from '../types.js';
import { absoluteUrl, checkHealthViaProbe, fetchJson, fetchNativeText, fetchWithTimeout, noPagesError, pinToOrigin } from './http.js';

const MAX_CHAPTER_PAGES = 1000;
const READER_KEY = Buffer.from([
    20, 61, 23, 204, 79, 191, 46, 78, 148, 65, 228, 147, 196, 118, 92, 145, 92, 229, 93, 109, 15, 123, 241, 180, 90, 243, 47, 93, 118, 167, 105, 156
]);

interface CoffeeSeries {
    slug?: string;
    url?: string;
    title?: string;
    cover?: string;
    cover_lg?: string;
    cover_srcset?: string;
}

interface CoffeeChapter {
    slug?: string;
    label?: string;
    url?: string;
    number?: string | number;
}

interface CoffeeSearchProps {
    series?: CoffeeSeries[];
}

interface CoffeePagination {
    last?: number;
    json?: string;
}

interface CoffeeSeriesProps {
    series?: CoffeeSeries;
    chapters?: CoffeeChapter[];
    chapters_pagination?: CoffeePagination;
}

interface CoffeeReaderPage {
    n?: number;
    src?: string | null;
    srcset?: string;
}

interface CoffeeReaderProps {
    series?: CoffeeSeries;
    chapter?: { id?: number };
    pages?: CoffeeReaderPage[];
    total?: number;
    reader?: { x?: string };
}

interface CoffeeChapterPage {
    items?: CoffeeChapter[];
}

interface SealedReader {
    ep: string;
    p: string[];
    v: number;
    k: string;
    q: string;
}

interface PageState<T> {
    component: string;
    props: T;
}

function pickSrcset(srcset: string | undefined | null): string | undefined {
    if (!srcset) {
        return undefined;
    }
    let best: { url: string; width: number } | undefined;
    for (const candidate of srcset.split(',')) {
        const [url, descriptor] = candidate.trim().split(/\s+/);
        if (!url) {
            continue;
        }
        const width = Number.parseInt((descriptor || '').replace(/w$/i, ''), 10) || 0;
        if (!best || width > best.width) {
            best = { url, width };
        }
    }
    return best?.url;
}

function pageImage(page: CoffeeReaderPage, base: string): string | null {
    const raw = page.src && !page.src.startsWith('data:') ? page.src : pickSrcset(page.srcset);
    if (!raw) {
        return null;
    }
    const url = absoluteUrl(raw, base);
    return url && /^https?:\/\//i.test(url) ? url : null;
}

function decodeManifest(payload: string, encoding: number, keyHex: string): string {
    if (encoding === 0) {
        return payload;
    }
    const bytes = Buffer.from(payload, 'base64');
    if (encoding === 2) {
        const key = Buffer.from(keyHex, 'hex');
        if (key.length > 0) {
            for (let index = 0; index < bytes.length; index++) {
                bytes[index] ^= key[index % key.length];
            }
        }
    }
    return bytes.toString('utf8');
}

export class CoffeeMangaConnector implements SourceAdapter {
    readonly kind = 'native' as const;
    readonly id = 'coffeemanga';
    readonly label = 'Coffee Manga';
    readonly tags = ['manga', 'english'];
    readonly url = 'https://coffeemanga.net';
    private readonly base = this.url;

    private async _getState<T>(url: string): Promise<PageState<T>> {
        const document = parseDocument(await fetchNativeText(url, { id: this.id }));
        const script = document.querySelector('script[data-page="app"]');
        const text = script?.textContent?.trim();
        if (!text) {
            throw new SourceError(`Page state introuvable sur ${new URL(url).hostname}`, this.id);
        }
        try {
            const state = JSON.parse(text) as { component?: unknown; props?: unknown };
            if (typeof state.component !== 'string' || !state.props || typeof state.props !== 'object') {
                throw new Error('shape inattendue');
            }
            return { component: state.component, props: state.props as T };
        } catch (error) {
            throw new SourceError(`Page state invalide sur ${new URL(url).hostname}: ${errorMessage(error)}`, this.id);
        }
    }

    private _openReader(token: string, chapterId: number): SealedReader | null {
        try {
            const host = new URL(this.base).hostname.toLowerCase();
            const key = createHmac('sha256', READER_KEY).update(`rk|${host}|${chapterId}`).digest();
            const raw = Buffer.from(token.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
            for (let offset = 0, block = 0; offset < raw.length; offset += 32, block++) {
                const stream = createHmac('sha256', key).update(`ks|${block}`).digest();
                for (let i = 0; i < 32 && offset + i < raw.length; i++) {
                    raw[offset + i] ^= stream[i];
                }
            }
            const sealed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
            if (typeof sealed.e !== 'string' || !/^[A-Za-z0-9_-]+$/.test(sealed.e)) {
                return null;
            }
            if (!Array.isArray(sealed.p) || sealed.p.length !== 3 || !sealed.p.every(entry => typeof entry === 'string')) {
                return null;
            }
            if (typeof sealed.v !== 'number' || typeof sealed.k !== 'string' || typeof sealed.q !== 'string') {
                return null;
            }
            return { ep: sealed.e, p: sealed.p as string[], v: sealed.v, k: sealed.k, q: sealed.q };
        } catch {
            return null;
        }
    }

    private async _manifestPages(props: CoffeeReaderProps, chapterUrl: string): Promise<CoffeeReaderPage[]> {
        const chapterId = props.chapter?.id;
        const seriesSlug = props.series?.slug;
        const token = props.reader?.x;
        if (typeof chapterId !== 'number' || !seriesSlug || !token) {
            throw new SourceError('Manifeste de pages introuvable (état du lecteur modifié ?)', this.id);
        }
        const sealed = this._openReader(token, chapterId);
        if (!sealed) {
            throw new SourceError('Jeton lecteur illisible', this.id);
        }
        const query = new URLSearchParams();
        query.set(sealed.p[0], seriesSlug);
        query.set(sealed.p[2], sealed.q);
        const endpoint = absoluteUrl(`/${sealed.ep}/${chapterId}?${query.toString()}`, this.base);
        if (!endpoint) {
            throw new SourceError('Endpoint manifeste invalide', this.id);
        }
        const hostname = new URL(endpoint).hostname;
        let response: Response;
        try {
            response = await fetchWithTimeout(endpoint, {
                headers: {
                    'user-agent': randomUserAgent(),
                    accept: 'application/json',
                    referer: chapterUrl,
                    'x-requested-with': 'XMLHttpRequest'
                },
                redirect: 'follow'
            });
        } catch (error) {
            throw new SourceError(`GET ${endpoint} failed: ${errorMessage(error)}`, this.id, error);
        }
        if (response.status === 428) {
            throw new SourceError('Défi Turnstile requis pour le manifeste', this.id);
        }
        if (!response.ok) {
            throw new SourceError(`HTTP ${response.status} sur ${hostname}`, this.id);
        }
        const body = (await response.json().catch(() => null)) as unknown;
        const version = Math.floor(sealed.v / 3);
        const encoding = sealed.v % 3;
        let envelope: unknown = body;
        if (version === 1 && Array.isArray(body)) {
            envelope = { c: body[0], d: body[2] };
        } else if (version === 2 && body && typeof body === 'object' && 'r' in body) {
            envelope = (body as { r?: unknown }).r;
        }
        if (!envelope || typeof envelope !== 'object') {
            throw new SourceError('Réponse manifeste invalide', this.id);
        }
        const node = envelope as { c?: unknown; d?: unknown };
        if (node.c !== chapterId || typeof node.d !== 'string') {
            throw new SourceError('Réponse manifeste invalide', this.id);
        }
        let items: unknown;
        try {
            items = JSON.parse(decodeManifest(node.d, encoding, sealed.k));
        } catch (error) {
            throw new SourceError(`Contenu manifeste invalide: ${errorMessage(error)}`, this.id, error);
        }
        if (!Array.isArray(items)) {
            throw new SourceError('Contenu manifeste invalide', this.id);
        }
        return items.filter((item): item is CoffeeReaderPage => !!item && typeof item === 'object' && typeof (item as CoffeeReaderPage).n === 'number');
    }

    async searchMangas(query: string): Promise<MangaInfo[]> {
        const url = `${this.base}/search?q=${encodeURIComponent(query.trim())}`;
        const state = await this._getState<CoffeeSearchProps>(url);
        if (state.component !== 'Catalog/Search') {
            throw new SourceError(`Composant inattendu (${state.component})`, this.id);
        }
        const results: MangaInfo[] = [];
        const seen = new Set<string>();
        for (const item of state.props.series ?? []) {
            const href = absoluteUrl(item.url, this.base);
            const title = (item.title || '').replace(/\s+/g, ' ').trim();
            if (!href || !title || seen.has(href)) {
                continue;
            }
            seen.add(href);
            results.push({
                id: href,
                title,
                url: href,
                thumbnail: item.cover || item.cover_lg || pickSrcset(item.cover_srcset)
            });
        }
        return results;
    }

    async getChapters(manga: MangaInfo): Promise<ChapterInfo[]> {
        const mangaUrl = pinToOrigin(manga.url || manga.id, this.base, { id: this.id });
        const state = await this._getState<CoffeeSeriesProps>(mangaUrl);
        if (state.component !== 'Catalog/Series') {
            throw new SourceError(`Composant inattendu (${state.component})`, this.id);
        }
        const props = state.props;
        const collected: CoffeeChapter[] = [...(props.chapters ?? [])];
        const pagination = props.chapters_pagination;
        const last = Math.min(Math.max(Math.trunc(Number(pagination?.last) || 1), 1), MAX_CHAPTER_PAGES);
        const template = typeof pagination?.json === 'string' ? pagination.json : null;
        for (let page = 2; page <= last; page++) {
            if (!template) {
                break;
            }
            const nextUrl = absoluteUrl(template.replace('__PAGE__', String(page)), this.base);
            if (!nextUrl) {
                continue;
            }
            const data = await fetchJson<CoffeeChapterPage>(pinToOrigin(nextUrl, this.base, { id: this.id }), { id: this.id });
            collected.push(...(data.items ?? []));
        }
        const chapters: ChapterInfo[] = [];
        const seen = new Set<string>();
        for (const item of collected) {
            const href = absoluteUrl(item.url, this.base);
            if (!href || seen.has(href)) {
                continue;
            }
            seen.add(href);
            const label = (item.label || '').replace(/\s+/g, ' ').trim();
            const number = item.number != null && String(item.number).trim() !== '' ? `Chapter ${item.number}` : '';
            chapters.push({ id: href, url: href, title: label || number || item.slug || href });
        }
        return chapters.reverse();
    }

    async getPages(_manga: MangaInfo, chapter: ChapterInfo): Promise<PageList> {
        const chapterUrl = pinToOrigin(chapter.url || chapter.id, this.base, { id: this.id });
        const state = await this._getState<CoffeeReaderProps>(chapterUrl);
        if (state.component !== 'Reader/Chapter') {
            throw new SourceError(`Composant inattendu (${state.component})`, this.id);
        }
        const props = state.props;
        const byNumber = new Map<number, CoffeeReaderPage>();
        for (const page of props.pages ?? []) {
            if (typeof page.n === 'number') {
                byNumber.set(page.n, page);
            }
        }
        const total = typeof props.total === 'number' ? props.total : 0;
        if (total === 0 || byNumber.size < total) {
            const manifest = await this._manifestPages(props, chapterUrl);
            for (const page of manifest) {
                const number = page.n;
                if (typeof number !== 'number') {
                    continue;
                }
                const existing = byNumber.get(number);
                if (!existing || (!pageImage(existing, this.base) && pageImage(page, this.base))) {
                    byNumber.set(number, page);
                }
            }
        }
        const images = [...byNumber.entries()]
            .sort(([left], [right]) => left - right)
            .map(([, page]) => pageImage(page, this.base))
            .filter((src): src is string => !!src);
        if (images.length === 0) {
            throw noPagesError(chapter, this);
        }
        return images;
    }

    async checkHealth(): Promise<HealthResult> {
        return checkHealthViaProbe(async () => {
            const state = await this._getState<CoffeeSearchProps>(`${this.base}/search?q=a`);
            const ok = state.component === 'Catalog/Search' && (state.props.series?.length ?? 0) > 0;
            return { ok, error: 'Recherche Coffee Manga sans résultats' };
        });
    }
}

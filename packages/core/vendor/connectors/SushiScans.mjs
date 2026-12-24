import WordPressMangastream from './templates/WordPressMangastream.mjs';
import HeaderGenerator from '../engine/HeaderGenerator.mjs';

export default class SushiScans extends WordPressMangastream {

    constructor() {
        super();
        super.id = 'sushiscans';
        super.label = 'Sushi Scans';
        this.tags = [ 'manga', 'french' ];
        this.url = 'https://sushiscan.net';
        this.path = '/catalogue/list-mode/';
        this.requestOptions.headers.set('x-referer', this.url);
    }

    async _getPages(chapter) {
        const script = String.raw`
            (async () => {
                const pages = sources => sources?.find(source => Array.isArray(source?.images) && source.images.length)?.images;
                const loaded = pages(window.ts_reader?.params?.sources);
                if (loaded) return loaded;
                for (const script of document.querySelectorAll('script:not([src])')) {
                    const payload = script.textContent.match(/ts_reader\.run\s*\(\s*(\{[\s\S]*?\})\s*\)/)?.[1];
                    if (!payload) continue;
                    try {
                        const images = pages(JSON.parse(payload).sources);
                        if (images) return images;
                    } catch (error) {
                        if (!(error instanceof SyntaxError)) throw error;
                    }
                }
                await new Promise(resolve => setTimeout(resolve, 2500));
                return pages(window.ts_reader?.params?.sources) || [...document.querySelectorAll('#readerarea img')]
                    .map(img => img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || img.getAttribute('original') || img.getAttribute('src'));
            })();
        `;
        const uri = new URL(chapter.id, this.url);
        let request = new Request(uri, this.requestOptions);
        let data = await Engine.Request.fetchUI(request, script);
        data = data.filter(link => typeof link === 'string' && link.trim() && !link.startsWith('data:') && !link.includes('histats.com'));
        if (!data.length) throw new Error('Sushi Scans: no reader images found');

        // HACK: bypass 'i0.wp.com' image CDN to ensure original images are loaded directly from host
        return data.map(link => this.createConnectorURI({ url: this.getAbsolutePath(link, request.url).replace(/\/i\d+\.wp\.com/, ''), referer: uri.href }));
    }

    async _handleConnectorURI(payload) {
        await this.wait(1500);
        let request = new Request(payload.url, this.requestOptions);
        request.headers.set('x-referer', payload.referer);
        request.headers.set('Accept', 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8');
        request.headers.set('x-user-agent', HeaderGenerator.randomUA());
        let response = await fetch(request);
        let data = await response.blob();
        data = await this._blobToBuffer(data);
        this._applyRealMime(data);
        return data;
    }
}

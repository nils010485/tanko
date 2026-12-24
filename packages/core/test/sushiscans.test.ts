import { runInNewContext } from 'node:vm';
import { parseHTML } from 'linkedom';
import { afterEach, expect, it, vi } from 'vitest';

const connectorUrl = new URL('../vendor/connectors/SushiScans.mjs', import.meta.url);
const { default: SushiScans } = await import(connectorUrl.href);

afterEach(() => vi.unstubAllGlobals());

function pages(html: string) {
    const { document } = parseHTML(html);
    const fetchUI = (_request: Request, script: string) => runInNewContext(script, { document, window: {}, setTimeout: queueMicrotask });
    vi.stubGlobal('Engine', { Request: { fetchUI } });
    const connector = new SushiScans();
    connector.createConnectorURI = (url: string) => url;
    return connector._getPages({ id: '/chapter/' });
}

it('reads embedded Sushi Scans pages without the reader global', async () => {
    await expect(pages('<script>ts_reader.run({"sources":[{"images":["/1.jpg","/2.jpg"]}]});</script>')).resolves.toEqual([
        'https://sushiscan.net/1.jpg',
        'https://sushiscan.net/2.jpg'
    ]);
});

it('uses lazy reader images and ignores tracking pixels', async () => {
    await expect(pages('<div id="readerarea"><img data-src="/1.jpg"><img src="https://histats.com/pixel"></div>')).resolves.toEqual([
        'https://sushiscan.net/1.jpg'
    ]);
});

it('reports an empty reader', async () => {
    await expect(pages('<html></html>')).rejects.toThrow('no reader images');
});

import { runInNewContext } from 'node:vm';
import { parseHTML } from 'linkedom';
import { afterEach, expect, it, vi } from 'vitest';

const connectorUrl = new URL('../vendor/connectors/SushiScans.mjs', import.meta.url);
const { default: SushiScans } = await import(connectorUrl.href);

const chapter = 'https://sushiscan.net/les-legendaires-volume-16/';

afterEach(() => vi.unstubAllGlobals());

function pages(html: string) {
    const { document } = parseHTML(html);
    const fetchUI = (_request: Request, script: string) => runInNewContext(script, { document, window: {}, setTimeout: queueMicrotask });
    vi.stubGlobal('Engine', { Request: { fetchUI } });
    const connector = new SushiScans();
    connector.createConnectorURI = (payload: unknown) => JSON.stringify(payload);
    return connector._getPages({ id: chapter }).then((list: string[]) => list.map(payload => JSON.parse(payload)));
}

it('reads embedded Sushi Scans pages without the reader global', async () => {
    await expect(pages('<script>ts_reader.run({"sources":[{"images":["/1.jpg","/2.jpg"]}]});</script>')).resolves.toEqual([
        { url: 'https://sushiscan.net/1.jpg', referer: chapter },
        { url: 'https://sushiscan.net/2.jpg', referer: chapter }
    ]);
});

it('uses lazy reader images and ignores tracking pixels', async () => {
    await expect(pages('<div id="readerarea"><img data-src="/1.jpg"><img src="https://histats.com/pixel"></div>')).resolves.toEqual([
        { url: 'https://sushiscan.net/1.jpg', referer: chapter }
    ]);
});

it('reports an empty reader', async () => {
    await expect(pages('<html></html>')).rejects.toThrow('no reader images');
});

it('sends the chapter page as referer when downloading an image', async () => {
    const requests: Request[] = [];
    vi.stubGlobal(
        'fetch',
        vi.fn(async (request: Request) => {
            requests.push(request);
            return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]), { headers: { 'content-type': 'image/jpeg' } });
        })
    );
    const connector = new SushiScans();
    connector.wait = () => Promise.resolve();
    connector._blobToBuffer = async (blob: Blob) => ({ mimeType: blob.type, data: new Uint8Array(await blob.arrayBuffer()) });
    const result = await connector._handleConnectorURI({ url: 'https://c.sushiscan.net/1.jpg', referer: chapter });
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('https://c.sushiscan.net/1.jpg');
    expect(requests[0].headers.get('x-referer')).toBe(chapter);
    expect(result.mimeType).toBe('image/jpeg');
    expect(result.data).toHaveLength(12);
});

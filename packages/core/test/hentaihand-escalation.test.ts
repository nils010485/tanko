import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/shims/browser.js', () => ({
    detectChromium: vi.fn(),
    browserEnabled: vi.fn(() => true),
    browserBackend: vi.fn(() => 'stealth'),
    isAntiBotShell: vi.fn((html: string, status?: number) => status === 403 || /un instant|just a moment|vérification/i.test(html)),
    isChallengeShell: vi.fn((html: string) => /un instant|just a moment|vérification/i.test(html)),
    getBrowser: vi.fn(),
    getPageHTML: vi.fn(),
    closeBrowser: vi.fn()
}));
vi.mock('../src/shims/browser-session.js', () => ({
    browserFetch: vi.fn(),
    browserFetchBinary: vi.fn(),
    browserCapturePageImages: vi.fn(),
    BROWSER_SESSION_MS: 30 * 60 * 1000,
    disposeSessions: vi.fn()
}));

import { browserEnabled } from '../src/shims/browser.js';
import { browserFetch } from '../src/shims/browser-session.js';
import { HentaiHandConnector } from '../src/sources/native/hentaihand.js';

const fetchMock = vi.fn();
const challenge = () =>
    new Response('<html><head><title>Un instant…</title></head><body>challenge</body></html>', {
        status: 403,
        headers: { 'content-type': 'text/html' }
    });
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
    fetchMock.mockReset().mockImplementation(async () => challenge());
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(browserFetch).mockReset();
    vi.mocked(browserEnabled).mockReturnValue(true);
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('HentaiHandConnector browser escalation', () => {
    it('escalates a challenge to the browser session and stays there', async () => {
        vi.mocked(browserFetch).mockResolvedValue({
            status: 200,
            ok: true,
            headers: {},
            body: JSON.stringify({ data: [{ slug: 'solo', title: 'Solo' }] })
        });
        const connector = new HentaiHandConnector();
        const results = await connector.searchMangas('solo');
        expect(results).toHaveLength(1);
        expect(results[0]?.id).toBe('solo');
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(browserFetch).toHaveBeenCalledWith('https://hentaihand.com', expect.stringContaining('/api/comics?'), expect.anything());

        await connector.searchMangas('solo');
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(browserFetch).toHaveBeenCalledTimes(2);
    });

    it('fails with a classifiable anti-bot error when no browser exists', async () => {
        vi.mocked(browserEnabled).mockReturnValue(false);
        await expect(new HentaiHandConnector().searchMangas('solo')).rejects.toThrow(/^anti-bot: .*no Chromium available/u);
    });

    it('checkHealth: raw challenge escalates to the browser and reports via browser', async () => {
        vi.mocked(browserFetch).mockResolvedValue({ status: 200, ok: true, headers: {}, body: JSON.stringify({ total: 42 }) });
        const health = await new HentaiHandConnector().checkHealth();
        expect(health).toMatchObject({ ok: true, via: 'browser' });
    });

    it('checkHealth: a healthy raw api answers via http', async () => {
        fetchMock.mockImplementation(async () => json({ total: 42 }));
        const health = await new HentaiHandConnector().checkHealth();
        expect(health).toMatchObject({ ok: true, via: 'http' });
        expect(browserFetch).not.toHaveBeenCalled();
    });
});

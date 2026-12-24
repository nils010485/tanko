import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const childProcess = vi.hoisted(() => ({ execFile: vi.fn() }));
const fileSystem = vi.hoisted(() => ({ existsSync: vi.fn((path: string) => path === '/usr/bin/chromium') }));
const realBrowser = vi.hoisted(() => ({ connect: vi.fn() }));

vi.hoisted(() => {
    delete process.env.TANKO_BROWSER_URL;
    delete process.env.TANKO_BROWSER_NO_SANDBOX;
});
vi.mock('node:fs', async importOriginal => ({ ...(await importOriginal<typeof import('node:fs')>()), existsSync: fileSystem.existsSync }));
vi.mock('node:child_process', async importOriginal => ({ ...(await importOriginal<typeof import('node:child_process')>()), execFile: childProcess.execFile }));
vi.mock('puppeteer-core', () => ({ default: { connect: vi.fn(), launch: vi.fn() } }));
vi.mock('puppeteer-real-browser', () => ({ connect: realBrowser.connect }));

type ProbeOutcome = 'starts' | 'no-sandbox' | 'never';

function sandboxError(): Error {
    return new Error(
        'Command failed: /usr/bin/chromium --headless=new\n\n[3588:3588:ERROR:zygote_host_impl_linux.cc:130] No usable sandbox! If this is a Debian system, please install the chromium-sandbox package.'
    );
}

function chromium(outcome: ProbeOutcome): void {
    childProcess.execFile.mockImplementation(((...args: unknown[]) => {
        const callback = args[args.length - 1] as (error?: Error) => void;
        if (args[0] !== '/usr/bin/chromium') {
            callback();
            return;
        }
        const starts = outcome === 'starts' || (outcome === 'no-sandbox' && (args[1] as string[]).includes('--no-sandbox'));
        callback(starts ? undefined : sandboxError());
    }) as typeof childProcess.execFile);
}

function stealthBrowser(): void {
    realBrowser.connect.mockImplementation(async () => ({
        browser: { connected: true, newPage: vi.fn(), close: vi.fn(async () => undefined) },
        page: Object.create({ evaluateOnNewDocument: async () => undefined })
    }));
}

const launchFlags = (call = 0): string[] => realBrowser.connect.mock.calls[call][0].customConfig.chromeFlags;
const chromiumProbes = (): string[][] => childProcess.execFile.mock.calls.filter(call => call[0] === '/usr/bin/chromium').map(call => call[1]);

describe('chromium sandbox decision', () => {
    beforeEach(() => {
        vi.resetModules();
        childProcess.execFile.mockReset();
        realBrowser.connect.mockReset();
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        vi.spyOn(process, 'getuid').mockReturnValue(1000);
    });

    afterEach(() => {
        delete process.env.TANKO_BROWSER_NO_SANDBOX;
        vi.restoreAllMocks();
    });

    it('keeps the sandbox when chromium starts with it', async () => {
        chromium('starts');
        stealthBrowser();
        const browser = await import('../src/shims/browser.js');
        await browser.getBrowser();
        expect(launchFlags()).not.toContain('--no-sandbox');
        expect(browser.browserStatus()).toMatchObject({ enabled: true, backend: 'stealth', sandbox: true, error: undefined });
    });

    it('drops the sandbox once chromium failed to start with it', async () => {
        chromium('no-sandbox');
        stealthBrowser();
        const browser = await import('../src/shims/browser.js');
        await browser.getBrowser();
        expect(launchFlags()).toEqual(expect.arrayContaining(['--no-sandbox', '--disable-setuid-sandbox']));
        expect(browser.browserStatus()).toMatchObject({ backend: 'stealth', sandbox: false, error: undefined });
        expect(chromiumProbes()).toHaveLength(1);
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('chromium sandbox unavailable here, launching without it: No usable sandbox!'));
    });

    it('skips the probe for TANKO_BROWSER_NO_SANDBOX=1', async () => {
        process.env.TANKO_BROWSER_NO_SANDBOX = '1';
        chromium('never');
        stealthBrowser();
        const browser = await import('../src/shims/browser.js');
        await browser.getBrowser();
        expect(launchFlags()).toContain('--no-sandbox');
        expect(chromiumProbes()).toHaveLength(0);
    });

    it('checkBrowser logs a chromium that cannot start and exposes it in the status', async () => {
        chromium('never');
        const browser = await import('../src/shims/browser.js');
        const status = await browser.checkBrowser();
        expect(status.sandbox).toBe(false);
        expect(status.error).toBe(
            'chromium cannot start (/usr/bin/chromium): No usable sandbox! If this is a Debian system, please install the chromium-sandbox package.'
        );
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('anti-bot fallbacks are disabled'));
    });

    it('checkBrowser logs the verdict of a working chromium', async () => {
        chromium('no-sandbox');
        const browser = await import('../src/shims/browser.js');
        const status = await browser.checkBrowser();
        expect(chromiumProbes()).toHaveLength(2);
        expect(status).toMatchObject({ enabled: true, backend: 'none', sandbox: false, error: undefined });
        expect(console.log).toHaveBeenCalledWith('[browser] chromium ready: /usr/bin/chromium (sandbox: off)');
    });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const childProcess = vi.hoisted(() => ({ execFile: vi.fn() }));
const fileSystem = vi.hoisted(() => ({ existsSync: vi.fn(), realExistsSync: undefined as undefined | ((target: string) => boolean) }));
const realBrowser = vi.hoisted(() => ({ connect: vi.fn() }));
const puppeteer = vi.hoisted(() => ({ connect: vi.fn(), launch: vi.fn() }));

vi.hoisted(() => {
    delete process.env.TANKO_BROWSER_URL;
    delete process.env.TANKO_BROWSER_NO_SANDBOX;
    delete process.env.REBROWSER_PATCHES_RUNTIME_FIX_MODE;
});
vi.mock('node:fs', async importOriginal => {
    const actual = await importOriginal<typeof import('node:fs')>();
    fileSystem.realExistsSync = actual.existsSync;
    return { ...actual, existsSync: fileSystem.existsSync };
});
vi.mock('node:child_process', async importOriginal => ({ ...(await importOriginal<typeof import('node:child_process')>()), execFile: childProcess.execFile }));
vi.mock('puppeteer-core', () => ({ default: puppeteer }));
vi.mock('puppeteer-real-browser', () => ({ connect: realBrowser.connect }));

type ProbeOutcome = 'starts' | 'no-sandbox' | 'never';

const LAUNCH_LOST = 'Failed to fetch browser webSocket URL from http://127.0.0.1:41091/json/version: fetch failed';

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

function lostStealthBrowser(display: string): void {
    realBrowser.connect.mockImplementation(async () => {
        process.env.DISPLAY = display;
        throw new Error(LAUNCH_LOST);
    });
    puppeteer.launch.mockResolvedValue({ connected: true, newPage: vi.fn(), close: vi.fn(async () => undefined) } as never);
}

const launchFlags = (call = 0): string[] => realBrowser.connect.mock.calls[call][0].customConfig.chromeFlags;
const chromiumProbes = (): string[][] => childProcess.execFile.mock.calls.filter(call => call[0] === '/usr/bin/chromium').map(call => call[1]);
const pkills = (): string[][] => childProcess.execFile.mock.calls.filter(call => call[0] === 'pkill').map(call => call[1]);

let tmp: string;

beforeEach(() => {
    vi.resetModules();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tanko-browser-test-'));
    vi.stubEnv('TMPDIR', tmp);
    delete process.env.DISPLAY;
    fileSystem.existsSync.mockImplementation((target: string) =>
        target.startsWith('/usr/bin/') ? target === '/usr/bin/chromium' : !!fileSystem.realExistsSync?.(target)
    );
    childProcess.execFile.mockReset();
    realBrowser.connect.mockReset();
    puppeteer.launch.mockReset();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(process, 'getuid').mockReturnValue(1000);
});

afterEach(() => {
    delete process.env.DISPLAY;
    delete process.env.REBROWSER_PATCHES_RUNTIME_FIX_MODE;
    vi.unstubAllEnvs();
    fs.rmSync(tmp, { recursive: true, force: true });
    vi.restoreAllMocks();
});

describe('chromium sandbox decision', () => {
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
        vi.stubEnv('TANKO_BROWSER_NO_SANDBOX', '1');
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

describe('stealth launch cleanup', () => {
    it('kills the Xvfb a failed launch started and restores DISPLAY', async () => {
        chromium('starts');
        lostStealthBrowser(':4100');
        const browser = await import('../src/shims/browser.js');
        await browser.getBrowser();
        expect(puppeteer.launch).toHaveBeenCalledTimes(1);
        expect(process.env.DISPLAY).toBeUndefined();
        expect(pkills()).toContainEqual(['-f', 'Xvfb :4100 ']);
    });

    it('puts back the DISPLAY that was set before the launch', async () => {
        chromium('starts');
        lostStealthBrowser(':4100');
        process.env.DISPLAY = ':0';
        const browser = await import('../src/shims/browser.js');
        await browser.getBrowser();
        expect(process.env.DISPLAY).toBe(':0');
        expect(pkills()).toContainEqual(['-f', 'Xvfb :4100 ']);
    });

    it('removes only the chrome-launcher profiles of dead Chromes', async () => {
        chromium('starts');
        lostStealthBrowser(':4100');
        const profile = (name: string, pid?: number) => {
            const dir = path.join(tmp, `lighthouse.${name}`);
            fs.mkdirSync(dir);
            if (pid !== undefined) {
                fs.writeFileSync(path.join(dir, 'chrome.pid'), String(pid));
            }
            return dir;
        };
        const dead = profile('dead', 4_194_305);
        const alive = profile('alive', process.pid);
        const empty = profile('empty');
        const unrelated = path.join(tmp, 'lighthouse-not-a-profile');
        fs.mkdirSync(unrelated);
        const browser = await import('../src/shims/browser.js');
        await browser.getBrowser();
        expect(fs.existsSync(dead)).toBe(false);
        expect(fs.existsSync(empty)).toBe(false);
        expect(fs.existsSync(alive)).toBe(true);
        expect(fs.existsSync(unrelated)).toBe(true);
    });

    it('evaluates in the isolated world unless the operator chose otherwise', async () => {
        chromium('starts');
        stealthBrowser();
        const browser = await import('../src/shims/browser.js');
        await browser.getBrowser();
        expect(process.env.REBROWSER_PATCHES_RUNTIME_FIX_MODE).toBe('alwaysIsolated');
        await browser.closeBrowser();
        vi.stubEnv('REBROWSER_PATCHES_RUNTIME_FIX_MODE', 'addBinding');
        await browser.getBrowser();
        expect(process.env.REBROWSER_PATCHES_RUNTIME_FIX_MODE).toBe('addBinding');
    });
});

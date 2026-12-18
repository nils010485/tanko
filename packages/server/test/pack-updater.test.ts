import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Database } from '../src/db.js';
import {
    getPackStatus,
    isPackPolling,
    isPinnedPackUrl,
    SOURCES_PACK_KEY,
    startPackPolling,
    stopPackPolling,
    syncSourcesPack,
    validatePack
} from '../src/sources/pack-updater.js';

let dataDir: string;
let database: Database;
const servers: http.Server[] = [];
const savedEnv = {
    url: process.env.SOURCES_PACK_URL,
    sha256: process.env.SOURCES_PACK_SHA256
};

beforeEach(() => {
    delete process.env.SOURCES_PACK_URL;
    delete process.env.SOURCES_PACK_SHA256;
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tanko-pack-'));
    database = new Database(dataDir);
});

afterEach(async () => {
    stopPackPolling();
    for (const key of ['SOURCES_PACK_URL', 'SOURCES_PACK_SHA256'] as const) {
        const value = key === 'SOURCES_PACK_URL' ? savedEnv.url : savedEnv.sha256;
        if (value === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = value;
        }
    }
    database.close();
    await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    fs.rmSync(dataDir, { recursive: true, force: true });
});

function sha256Of(value: unknown): string {
    return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function servePack(...packs: unknown[]): Promise<string> {
    let index = 0;
    return new Promise(resolve => {
        const server = http.createServer((_request, response) => {
            response.setHeader('content-type', 'application/json');
            response.end(JSON.stringify(packs[Math.min(index++, packs.length - 1)]));
        });
        servers.push(server);
        server.listen(0, '127.0.0.1', () => {
            resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
        });
    });
}

describe('validatePack', () => {
    it('accepts a valid pack', () => {
        const pack = validatePack({
            version: '2026-09-30',
            sources: { toonily: { base: 'https://example.org' }, x: { tags: ['a', 'b'], selectors: { row: '.a' } } }
        });
        expect(pack.version).toBe('2026-09-30');
    });

    it('rejects bad shapes, id overrides and non-https url keys', () => {
        expect(() => validatePack({ version: '', sources: {} })).toThrow();
        expect(() => validatePack({ version: 'v1', sources: [] })).toThrow();
        expect(() => validatePack({ version: 'v1', sources: { a: { id: 'other' } } })).toThrow(/id/);
        expect(() => validatePack({ version: 'v1', sources: { a: { base: 'http://insecure.example' } } })).toThrow();
        expect(() => validatePack({ version: 'v1', sources: { a: { deep: { nope: { x: 1 } } } } })).toThrow();
    });

    it('rejects non-string values for url keys', () => {
        expect(() => validatePack({ version: 'v1', sources: { a: { base: ['https://example.org'] } } })).toThrow(/https requis/);
        expect(() => validatePack({ version: 'v1', sources: { a: { api: { url: 'https://example.org' } } } })).toThrow(/https requis/);
        expect(() => validatePack({ version: 'v1', sources: { a: { imageServer: ['https://example.org'] } } })).toThrow(/https requis/);
        expect(() => validatePack({ version: 'v1', sources: { a: { referer: 42 } } })).toThrow(/https requis/);
        expect(() => validatePack({ version: 'v1', sources: { a: { url: true } } })).toThrow(/https requis/);
        expect(() => validatePack({ version: 'v1', sources: { a: { origin: { host: 'https://example.org' } } } })).toThrow(/https requis/);
    });
});

describe('isPinnedPackUrl', () => {
    it('accepts only commit-pinned raw urls', () => {
        expect(isPinnedPackUrl('https://raw.githubusercontent.com/nils010485/tanko/0123456789abcdef0123456789abcdef01234567/app/sources-pack.json')).toBe(true);
        expect(isPinnedPackUrl('https://raw.githubusercontent.com/nils010485/tanko/main/app/sources-pack.json')).toBe(false);
        expect(isPinnedPackUrl('http://127.0.0.1:1234')).toBe(false);
        expect(isPinnedPackUrl('not a url')).toBe(false);
    });
});

describe('syncSourcesPack', () => {
    it('applies a new version and skips an already applied one', async () => {
        const pack = { version: 'v1', sources: { toonily: { base: 'https://example.org' } } };
        const url = await servePack(pack);
        const first = await syncSourcesPack({ dataDirectory: dataDir, db: database, url, sha256: sha256Of(pack) });
        expect(first.applied).toBe(true);
        expect(JSON.parse(fs.readFileSync(path.join(dataDir, 'sources-overrides.json'), 'utf8'))).toEqual({
            sources: { toonily: { base: 'https://example.org' } }
        });
        expect(getPackStatus(database).last?.version).toBe('v1');

        const second = await syncSourcesPack({ dataDirectory: dataDir, db: database, url, sha256: sha256Of(pack) });
        expect(second.applied).toBe(false);
        expect(database.kvGet(SOURCES_PACK_KEY)).toContain('v1');
    });

    it('applies a newer version over an older one', async () => {
        const v1 = { version: 'v1', sources: { toonily: { base: 'https://v1.example' } } };
        const v2 = { version: 'v2', sources: { toonily: { base: 'https://v2.example' } } };
        const url = await servePack(v1, v2);
        await syncSourcesPack({ dataDirectory: dataDir, db: database, url, sha256: sha256Of(v1) });
        const second = await syncSourcesPack({ dataDirectory: dataDir, db: database, url, sha256: sha256Of(v2) });
        expect(second.applied).toBe(true);
        expect(JSON.parse(fs.readFileSync(path.join(dataDir, 'sources-overrides.json'), 'utf8')).sources.toonily.base).toBe('https://v2.example');
        expect(getPackStatus(database).last?.version).toBe('v2');
    });

    it('re-applies the same version when the local overrides file is gone', async () => {
        const pack = { version: 'v1', sources: { toonily: { base: 'https://example.org' } } };
        const url = await servePack(pack);
        const sha256 = sha256Of(pack);
        await syncSourcesPack({ dataDirectory: dataDir, db: database, url, sha256 });
        const second = await syncSourcesPack({ dataDirectory: dataDir, db: database, url, sha256 });
        expect(second.applied).toBe(false);
        fs.rmSync(path.join(dataDir, 'sources-overrides.json'));
        const third = await syncSourcesPack({ dataDirectory: dataDir, db: database, url, sha256 });
        expect(third.applied).toBe(true);
        expect(JSON.parse(fs.readFileSync(path.join(dataDir, 'sources-overrides.json'), 'utf8'))).toEqual({
            sources: { toonily: { base: 'https://example.org' } }
        });
    });

    it('keeps the current file when the fetched pack is invalid', async () => {
        const good = { version: 'v1', sources: { toonily: { base: 'https://example.org' } } };
        const bad = { version: 'v2', sources: { bad: { base: 'http://nope' } } };
        const url = await servePack(good, bad);
        await syncSourcesPack({ dataDirectory: dataDir, db: database, url, sha256: sha256Of(good) });
        await expect(syncSourcesPack({ dataDirectory: dataDir, db: database, url, sha256: sha256Of(bad) })).rejects.toThrow();
        expect(JSON.parse(fs.readFileSync(path.join(dataDir, 'sources-overrides.json'), 'utf8')).sources.toonily.base).toBe('https://example.org');
    });

    it('rejects a pack whose sha256 does not match and leaves local overrides untouched', async () => {
        const pack = { version: 'v1', sources: { toonily: { base: 'https://example.org' } } };
        const url = await servePack(pack);
        await expect(syncSourcesPack({ dataDirectory: dataDir, db: database, url, sha256: '0'.repeat(64) })).rejects.toThrow(/empreinte/);
        expect(fs.existsSync(path.join(dataDir, 'sources-overrides.json'))).toBe(false);
        expect(getPackStatus(database).last).toBeNull();
    });

    it('rejects a malformed sha256 expectation', async () => {
        const pack = { version: 'v1', sources: { toonily: { base: 'https://example.org' } } };
        const url = await servePack(pack);
        await expect(syncSourcesPack({ dataDirectory: dataDir, db: database, url, sha256: 'xyz' })).rejects.toThrow(/SOURCES_PACK_SHA256/);
        expect(fs.existsSync(path.join(dataDir, 'sources-overrides.json'))).toBe(false);
    });

    it('rejects an unverified pack when no sha256 is set and the url is not commit-pinned', async () => {
        const pack = { version: 'v1', sources: { toonily: { base: 'https://example.org' } } };
        const url = await servePack(pack);
        await expect(syncSourcesPack({ dataDirectory: dataDir, db: database, url })).rejects.toThrow(/non vérifié/);
        expect(fs.existsSync(path.join(dataDir, 'sources-overrides.json'))).toBe(false);
        expect(database.kvGet(SOURCES_PACK_KEY)).toBeUndefined();
    });
});

describe('startPackPolling', () => {
    it('stays disabled without sha256 or a commit-pinned url', () => {
        startPackPolling({ dataDirectory: dataDir, db: database });
        expect(isPackPolling()).toBe(false);
        startPackPolling({ dataDirectory: dataDir, db: database, url: 'https://raw.githubusercontent.com/nils010485/tanko/main/app/sources-pack.json' });
        expect(isPackPolling()).toBe(false);
    });

    it('starts when a sha256 is configured or the url is commit-pinned', () => {
        startPackPolling({ dataDirectory: dataDir, db: database, sha256: 'a'.repeat(64) });
        expect(isPackPolling()).toBe(true);
        stopPackPolling();
        expect(isPackPolling()).toBe(false);
        startPackPolling({
            dataDirectory: dataDir,
            db: database,
            url: 'https://raw.githubusercontent.com/nils010485/tanko/0123456789abcdef0123456789abcdef01234567/app/sources-pack.json'
        });
        expect(isPackPolling()).toBe(true);
        stopPackPolling();
        expect(isPackPolling()).toBe(false);
    });

    it('stays disabled when SOURCES_PACK_SHA256 is malformed', () => {
        process.env.SOURCES_PACK_SHA256 = 'not-a-hash';
        startPackPolling({ dataDirectory: dataDir, db: database });
        expect(isPackPolling()).toBe(false);
    });
});

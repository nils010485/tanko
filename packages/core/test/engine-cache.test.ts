import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createEngine, getConnectorFilePath, getConnectorPool, loadConnectors } from '../src/engine.js';
import { HeadlessSettings } from '../src/shims/settings.js';
import { createComicInfoXML, HeadlessStorage } from '../src/shims/storage.js';

const dirs: string[] = [];

function tempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
}

function fixtureDataDirectory(connectorId: string, label: string): string {
    const dataDirectory = tempDir('tanko-engine-cache-');
    const connectors = path.join(dataDirectory, 'vendor', 'connectors');
    fs.mkdirSync(connectors, { recursive: true });
    fs.writeFileSync(
        path.join(connectors, 'Fixture.mjs'),
        `export default class Fixture {
            constructor() {
                this.id = '${connectorId}';
                this.label = '${label}';
                this.url = 'https://fixture.invalid';
            }
        }\n`
    );
    return dataDirectory;
}

afterAll(async () => {
    await getConnectorPool()?.dispose();
    for (const dir of dirs) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

describe('engine connector cache', () => {
    it('keys loaded legacy connectors by data directory', async () => {
        const dirA = fixtureDataDirectory('fixture-a', 'Fixture A');
        await createEngine({ dataDirectory: dirA });
        const first = await loadConnectors();
        expect(first.connectors.map(connector => String(connector.id))).toEqual(['fixture-a']);
        expect(getConnectorFilePath('fixture-a')).toContain(path.join('vendor', 'connectors', 'Fixture.mjs'));

        const dirB = fixtureDataDirectory('fixture-b', 'Fixture B');
        await createEngine({ dataDirectory: dirB });
        const second = await loadConnectors();
        expect(second.connectors.map(connector => String(connector.id))).toEqual(['fixture-b']);
        expect(getConnectorFilePath('fixture-b')).toContain(path.join('vendor', 'connectors', 'Fixture.mjs'));
        expect(getConnectorFilePath('fixture-a')).toBeUndefined();

        await createEngine({ dataDirectory: dirA });
        const third = await loadConnectors();
        expect(third.connectors.map(connector => String(connector.id))).toEqual(['fixture-a']);
    });
});

describe('HeadlessStorage', () => {
    it('keeps comic info generation and creates no directory at boot', () => {
        const dataDirectory = tempDir('tanko-storage-');
        const settings = new HeadlessSettings(dataDirectory);
        const storage = new HeadlessStorage(settings);
        expect(storage.settings).toBe(settings);
        expect(fs.existsSync(path.join(dataDirectory, 'config'))).toBe(false);
        const xml = createComicInfoXML('A & B', 'Ch <1>', 12);
        expect(xml).toContain('<Series>A &amp; B</Series>');
        expect(xml).toContain('<Title>Ch &lt;1&gt;</Title>');
        expect(xml).toContain('<PageCount>12</PageCount>');
    });
});

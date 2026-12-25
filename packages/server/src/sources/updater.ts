/**
 * Connectors updater: sync the legacy Hakuneko connectors + engine from the
 * upstream GitHub repository into the data directory, so the list of sources
 * can be refreshed from the dashboard without rebuilding the image.
 */

import { execFile as execFileCallback } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { CONNECTOR_OVERRIDES, getVendorDirectory, VENDOR_PATH } from '@tanko/core';
import type { ConnectorsUpdateInfo, ConnectorsUpdateStatus } from '@tanko/shared';
import type { Database } from '../db.js';

const execFile = promisify(execFileCallback);

const UPSTREAM_URL = 'https://github.com/manga-download/hakuneko.git';
const UPSTREAM_PATH = 'src/web/mjs';
const PINNED_COMMIT = process.env.CONNECTORS_COMMIT || '128f3c771c7d50bf4eec19638d480f133469eca8';
/** Minimum plausible connector count - guards against a broken upstream checkout. */
const MIN_CONNECTORS = 1000;

// CONNECTOR_OVERRIDES (patched connectors re-applied over the synced tree
// below and always loaded from the bundled vendor by the engine) is defined
// and documented in @tanko/core.

export const CONNECTORS_UPDATE_KEY = 'connectors-update';

export type { ConnectorsUpdateInfo, ConnectorsUpdateStatus };

/** Clone step - injectable so tests can run against a local fixture. Returns the upstream commit hash. */
export type CloneUpstream = (destination: string) => Promise<string>;

let running = false;

function countConnectors(directory: string): number {
    try {
        return fs.readdirSync(directory).filter(file => file.endsWith('.mjs') && !file.startsWith('.')).length;
    } catch {
        return 0;
    }
}

/** Default clone: shallow sparse checkout of the pinned upstream commit (CONNECTORS_COMMIT overrides). */
async function cloneUpstream(destination: string): Promise<string> {
    await execFile('git', ['clone', '--depth', '1', '--filter', 'blob:none', '--sparse', UPSTREAM_URL, destination], { timeout: 120_000 });
    await execFile('git', ['sparse-checkout', 'set', UPSTREAM_PATH], { cwd: destination, timeout: 120_000 });
    await execFile('git', ['fetch', '--depth', '1', 'origin', PINNED_COMMIT], { cwd: destination, timeout: 120_000 });
    await execFile('git', ['checkout', 'FETCH_HEAD'], { cwd: destination, timeout: 120_000 });
    const { stdout } = await execFile('git', ['rev-parse', 'HEAD'], { cwd: destination, timeout: 30_000 });
    return stdout.trim();
}

/** sha256 manifest of the synced connectors - loadConnectors refuses to
 *  import files that no longer match (truncated write, tampered data dir). */
function writeConnectorsManifest(connectorsDir: string, commit: string): void {
    const files: Record<string, string> = {};
    for (const file of fs.readdirSync(connectorsDir).filter(name => name.endsWith('.mjs') && !name.startsWith('.'))) {
        files[file] = createHash('sha256')
            .update(fs.readFileSync(path.join(connectorsDir, file)))
            .digest('hex');
    }
    fs.writeFileSync(path.join(connectorsDir, '.manifest.json'), JSON.stringify({ commit, files }, null, 2));
}

function validateTree(connectorsDir: string, engineDir: string): void {
    if (!fs.existsSync(engineDir)) {
        throw new Error('Dossier engine introuvable dans les sources Hakuneko');
    }
    const count = countConnectors(connectorsDir);
    if (count < MIN_CONNECTORS) {
        throw new Error(`Arborescence suspecte : seulement ${count} connecteurs`);
    }
}

export async function syncConnectors(options: { dataDirectory: string; db: Database; clone?: CloneUpstream }): Promise<ConnectorsUpdateInfo> {
    if (running) {
        throw new Error('Une mise à jour des sources est déjà en cours');
    }
    running = true;
    const clone = options.clone ?? cloneUpstream;
    const vendorDir = path.join(options.dataDirectory, 'vendor');
    const stagingDir = `${vendorDir}.new`;
    const backupDir = `${vendorDir}.bak`;
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'tanko-connectors-'));
    try {
        const previousCount = countConnectors(path.join(vendorDir, 'connectors')) || countConnectors(path.join(getVendorDirectory(), 'connectors'));
        const commit = await clone(tempDir);
        validateTree(path.join(tempDir, UPSTREAM_PATH, 'connectors'), path.join(tempDir, UPSTREAM_PATH, 'engine'));

        await fs.promises.rm(stagingDir, { recursive: true, force: true });
        await fs.promises.cp(path.join(tempDir, UPSTREAM_PATH, 'connectors'), path.join(stagingDir, 'connectors'), { recursive: true });
        await fs.promises.cp(path.join(tempDir, UPSTREAM_PATH, 'engine'), path.join(stagingDir, 'engine'), { recursive: true });
        for (const file of CONNECTOR_OVERRIDES) {
            await fs.promises.copyFile(path.join(VENDOR_PATH, 'connectors', file), path.join(stagingDir, 'connectors', file));
        }
        validateTree(path.join(stagingDir, 'connectors'), path.join(stagingDir, 'engine'));
        writeConnectorsManifest(path.join(stagingDir, 'connectors'), commit);

        await fs.promises.rm(backupDir, { recursive: true, force: true });
        const hadPrevious = fs.existsSync(vendorDir);
        if (hadPrevious) {
            await fs.promises.rename(vendorDir, backupDir);
        }
        try {
            await fs.promises.rename(stagingDir, vendorDir);
        } catch (error) {
            if (hadPrevious && fs.existsSync(backupDir)) {
                await fs.promises.rename(backupDir, vendorDir).catch(() => undefined);
            }
            throw error;
        }
        if (hadPrevious) {
            await fs.promises.rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
        }

        const info: ConnectorsUpdateInfo = {
            date: new Date().toISOString(),
            commit,
            previousCount,
            connectorCount: countConnectors(path.join(vendorDir, 'connectors'))
        };
        options.db.kvSet(CONNECTORS_UPDATE_KEY, JSON.stringify(info));
        return info;
    } finally {
        running = false;
        await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
        await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
}

export function isSyncRunning(): boolean {
    return running;
}

export function getUpdateStatus(db: Database): ConnectorsUpdateStatus {
    let last: ConnectorsUpdateInfo | null = null;
    try {
        const raw = db.kvGet(CONNECTORS_UPDATE_KEY);
        last = raw ? JSON.parse(raw) : null;
    } catch (error) {
        console.warn('[updater] ignoring corrupt update status:', error);
        last = null;
    }
    return {
        running,
        last,
        activeCount: countConnectors(path.join(getVendorDirectory(), 'connectors'))
    };
}

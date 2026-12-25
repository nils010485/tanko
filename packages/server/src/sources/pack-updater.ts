import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { reloadOverrides } from '@tanko/core';
import { isOverrideValue, type SourcesPackInfo, type SourcesPackStatus } from '@tanko/shared';
import type { Database } from '../db.js';
import { readBodyCapped } from '../util/net-guard.js';

const MAX_PACK_BYTES = 5 * 1024 * 1024;

const DEFAULT_PACK_URL = 'https://raw.githubusercontent.com/nils010485/tanko/main/app/sources-pack.json';
const PACK_URL_ENV = 'SOURCES_PACK_URL';
const PACK_SHA256_ENV = 'SOURCES_PACK_SHA256';
const POLL_KICKOFF_MS = 60_000;
const POLL_MS = 24 * 60 * 60 * 1000;
const URL_KEYS = /^(base|api|url|referer|origin|imageServer)$/;
const PINNED_REF = /\/[0-9a-f]{40}\//i;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export const SOURCES_PACK_KEY = 'sources-pack-update';

export interface SourcesPack {
    version: string;
    sources: Record<string, Record<string, unknown>>;
}

let running = false;
let pollTimer: ReturnType<typeof setInterval> | undefined;
let pollKickoff: ReturnType<typeof setTimeout> | undefined;

function overridesFileReadable(file: string): boolean {
    try {
        JSON.parse(fs.readFileSync(file, 'utf8'));
        return true;
    } catch {
        return false;
    }
}

function packUrl(override?: string): string {
    return override ?? process.env[PACK_URL_ENV] ?? DEFAULT_PACK_URL;
}

export function isPinnedPackUrl(url: string): boolean {
    try {
        return PINNED_REF.test(new URL(url).pathname);
    } catch {
        return false;
    }
}

function expectedSha256(override?: string): string | undefined {
    const raw = (override ?? process.env[PACK_SHA256_ENV] ?? '').trim().toLowerCase();
    if (raw.length === 0) {
        return undefined;
    }
    if (!SHA256_HEX.test(raw)) {
        throw new Error(`${PACK_SHA256_ENV} invalide : empreinte sha256 hexadécimale attendue`);
    }
    return raw;
}

function sha256Hex(body: string): string {
    return crypto.createHash('sha256').update(body).digest('hex');
}

function sameHex(a: string, b: string): boolean {
    if (a.length !== b.length) {
        return false;
    }
    return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function verificationConfigured(url: string, sha256?: string): boolean {
    return expectedSha256(sha256) !== undefined || isPinnedPackUrl(url);
}

export function validatePack(pack: unknown): SourcesPack {
    if (typeof pack !== 'object' || pack === null) {
        throw new Error('Pack de sources invalide');
    }
    const { version, sources } = pack as { version?: unknown; sources?: unknown };
    if (typeof version !== 'string' || version.length === 0) {
        throw new Error('Pack de sources invalide : version');
    }
    if (typeof sources !== 'object' || sources === null || Array.isArray(sources)) {
        throw new Error('Pack de sources invalide : sources');
    }
    for (const [id, values] of Object.entries(sources as Record<string, unknown>)) {
        if (typeof values !== 'object' || values === null || Array.isArray(values)) {
            throw new Error(`Pack de sources invalide : ${id}`);
        }
        for (const [key, value] of Object.entries(values as Record<string, unknown>)) {
            if (key === 'id') {
                throw new Error(`Pack de sources invalide (clé id interdite) : ${id}`);
            }
            if (!isOverrideValue(value)) {
                throw new Error(`Pack de sources invalide : ${id}.${key}`);
            }
            if (URL_KEYS.test(key) && (typeof value !== 'string' || !value.startsWith('https://'))) {
                throw new Error(`Pack de sources invalide (https requis) : ${id}.${key}`);
            }
        }
    }
    return { version, sources: sources as SourcesPack['sources'] };
}

export async function syncSourcesPack(options: { dataDirectory: string; db: Database; url?: string; sha256?: string }): Promise<SourcesPackInfo> {
    if (running) {
        throw new Error('Une mise à jour des sources est déjà en cours');
    }
    running = true;
    try {
        let appliedVersion: string | undefined;
        try {
            const raw = options.db.kvGet(SOURCES_PACK_KEY);
            appliedVersion = raw ? (JSON.parse(raw) as { version: string }).version : undefined;
        } catch {
            appliedVersion = undefined;
        }
        const url = packUrl(options.url);
        const expected = expectedSha256(options.sha256);
        if (expected === undefined && !isPinnedPackUrl(url)) {
            throw new Error(`Pack de sources non vérifié : ${PACK_SHA256_ENV} requis ou ${PACK_URL_ENV} épinglée à un commit`);
        }
        const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
        if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            throw new Error(`HTTP ${response.status} sur le pack de sources`);
        }
        const body = (await readBodyCapped(response, MAX_PACK_BYTES)).toString('utf8');
        if (expected !== undefined) {
            if (!sameHex(sha256Hex(body), expected)) {
                throw new Error(`Pack de sources rejeté : empreinte ${PACK_SHA256_ENV} incorrecte`);
            }
        }
        const pack = validatePack(JSON.parse(body));
        const target = path.join(options.dataDirectory, 'sources-overrides.json');
        const info: SourcesPackInfo = { date: new Date().toISOString(), version: pack.version, applied: false };
        if (pack.version !== appliedVersion || !overridesFileReadable(target)) {
            const temp = `${target}.tmp`;
            try {
                await fs.promises.writeFile(temp, JSON.stringify({ sources: pack.sources }, null, 2));
                await fs.promises.rename(temp, target);
            } catch (error) {
                await fs.promises.unlink(temp).catch(() => undefined);
                throw error;
            }
            reloadOverrides();
            info.applied = true;
            options.db.kvSet(SOURCES_PACK_KEY, JSON.stringify(info));
        }
        return info;
    } finally {
        running = false;
    }
}

export function isPackRunning(): boolean {
    return running;
}

export function isPackPolling(): boolean {
    return pollKickoff !== undefined || pollTimer !== undefined;
}

export function getPackStatus(db: Database): SourcesPackStatus {
    let last: SourcesPackStatus['last'] = null;
    try {
        const raw = db.kvGet(SOURCES_PACK_KEY);
        const parsed = raw ? (JSON.parse(raw) as { date: string; version: string }) : null;
        last = parsed ? { date: parsed.date, version: parsed.version } : null;
    } catch {
        last = null;
    }
    return { running, last };
}

export function startPackPolling(options: { dataDirectory: string; db: Database; onApplied?: () => void; url?: string; sha256?: string }): void {
    stopPackPolling(); // a second start must not orphan the previous timers
    let verified: boolean;
    try {
        verified = verificationConfigured(packUrl(options.url), options.sha256);
    } catch (error) {
        console.warn('[sources-pack] auto-polling disabled:', (error as Error).message);
        return;
    }
    if (!verified) {
        console.warn(`[sources-pack] auto-polling disabled: ${PACK_SHA256_ENV} unset and ${PACK_URL_ENV} not pinned to a commit`);
        return;
    }
    const poll = async () => {
        try {
            const info = await syncSourcesPack(options);
            if (info.applied) {
                console.log(`[sources-pack] applied version ${info.version}`);
                options.onApplied?.();
            }
        } catch (error) {
            console.warn('[sources-pack] poll failed:', (error as Error).message);
        }
    };
    pollKickoff = setTimeout(() => void poll(), POLL_KICKOFF_MS);
    pollTimer = setInterval(() => void poll(), POLL_MS);
}

export function stopPackPolling(): void {
    if (pollKickoff) {
        clearTimeout(pollKickoff);
    }
    if (pollTimer) {
        clearInterval(pollTimer);
    }
    pollKickoff = pollTimer = undefined;
}

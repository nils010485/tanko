/**
 * SQLite-backed cache store: a simple key/value table with expiration.
 */
import type { Database } from '../db.js';
import type { CacheStore } from './cache.js';

export interface CacheEntry {
    value: unknown;
    expiresAt: number;
    /** Precomputed serialized string length (code units, not bytes) so eviction never re-stringifies; both cache tiers use this same budget metric. */
    bytes: number;
}

const PURGE_INTERVAL_MS = 5 * 60 * 1000;
const MAX_CACHE_ROWS = 5000;

export class SqliteCacheStore implements CacheStore {
    private readonly purgeTimer: ReturnType<typeof setInterval>;

    constructor(private readonly db: Database) {
        this.db.db.exec(`
            CREATE TABLE IF NOT EXISTS cache (
                key        TEXT PRIMARY KEY,
                value      TEXT NOT NULL,
                expires_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_cache_expires ON cache(expires_at);
        `);
        this.purgeTimer = setInterval(() => this.purgeExpired(), PURGE_INTERVAL_MS);
        this.purgeTimer.unref();
    }

    /** Stop the purge interval before the database handle is closed. */
    dispose(): void {
        clearInterval(this.purgeTimer);
    }

    async getWithExpiry(key: string): Promise<CacheEntry | undefined> {
        const row = this.db.prepare('SELECT value, expires_at FROM cache WHERE key = ?').get(key) as { value: string; expires_at: number } | undefined;
        if (!row) {
            return undefined;
        }
        if (row.expires_at <= Date.now()) {
            await this.delete(key);
            return undefined;
        }
        try {
            return { value: JSON.parse(row.value) as unknown, expiresAt: row.expires_at, bytes: row.value.length };
        } catch {
            await this.delete(key);
            return undefined;
        }
    }

    async get<T = unknown>(key: string): Promise<T | undefined> {
        const entry = await this.getWithExpiry(key);
        return entry?.value as T | undefined;
    }

    async set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
        this.setSerialized(key, JSON.stringify(value), ttlSeconds);
    }

    /** Write an already-serialized value: the tiered store sizes its memory entry from the same string. */
    setSerialized(key: string, json: string, ttlSeconds: number): void {
        const expiresAt = Date.now() + ttlSeconds * 1000;
        this.db
            .prepare(
                'INSERT INTO cache (key, value, expires_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at'
            )
            .run(key, json, expiresAt);
    }

    async delete(key: string): Promise<void> {
        this.db.prepare('DELETE FROM cache WHERE key = ?').run(key);
    }

    async clear(): Promise<number> {
        const result = this.db.prepare('DELETE FROM cache').run();
        return Number(result.changes);
    }

    private purgeExpired(): void {
        try {
            this.db.prepare('DELETE FROM cache WHERE expires_at <= ?').run(Date.now());
            this.db.prepare('DELETE FROM cache WHERE key IN (SELECT key FROM cache ORDER BY expires_at DESC LIMIT -1 OFFSET ?)').run(MAX_CACHE_ROWS);
        } catch {
            /* ignore */
        }
    }
}

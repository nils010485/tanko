import { ByteBudgetCache } from '../util/image-cache.js';
import type { CacheStore } from './cache.js';
import type { CacheEntry, SqliteCacheStore } from './sqlite-store.js';

const MEMORY_BUDGET_BYTES = 16 * 1024 * 1024;
const L1_PURGE_INTERVAL_MS = 5 * 60 * 1000;

export class TieredCacheStore implements CacheStore {
    private readonly memory = new ByteBudgetCache<CacheEntry>(MEMORY_BUDGET_BYTES, entry => entry.bytes);
    private readonly purgeTimer: ReturnType<typeof setInterval>;

    constructor(private readonly inner: SqliteCacheStore) {
        this.purgeTimer = setInterval(() => {
            const now = Date.now();
            this.memory.prune(entry => entry.expiresAt <= now);
        }, L1_PURGE_INTERVAL_MS);
        this.purgeTimer.unref();
    }

    async get<T = unknown>(key: string): Promise<T | undefined> {
        const cached = this.memory.get(key);
        if (cached !== undefined) {
            if (cached.expiresAt > Date.now()) {
                return cached.value as T;
            }
            this.memory.delete(key);
        }
        const entry = await this.inner.getWithExpiry(key);
        if (entry === undefined) {
            return undefined;
        }
        this.memory.set(key, entry);
        return entry.value as T;
    }

    async set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
        const json = JSON.stringify(value);
        this.inner.setSerialized(key, json, ttlSeconds);
        this.memory.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000, bytes: json.length });
    }

    async delete(key: string): Promise<void> {
        await this.inner.delete(key);
        this.memory.delete(key);
    }

    async clear(): Promise<number> {
        const removed = await this.inner.clear();
        this.memory.clear();
        return removed;
    }

    dispose(): void {
        clearInterval(this.purgeTimer);
        this.memory.clear();
        this.inner.dispose();
    }
}

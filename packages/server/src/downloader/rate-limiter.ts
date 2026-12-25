/**
 * Simple per-domain rate limiter: guarantees a minimum delay between two
 * requests to the same hostname (politeness towards source sites).
 */
export class DomainGate {
    private readonly lastHit = new Map<string, number>();
    constructor(private minIntervalMs: number) {}

    setMinInterval(ms: number): void {
        this.minIntervalMs = Math.max(0, ms);
    }

    async pass(url: string, signal?: AbortSignal): Promise<void> {
        let host: string;
        try {
            host = new URL(url).hostname;
        } catch {
            return;
        }
        const now = Date.now();
        if (this.lastHit.size > 256) {
            for (const [key, ts] of this.lastHit) {
                if (now - ts > this.minIntervalMs) {
                    this.lastHit.delete(key);
                }
            }
        }
        const next = Math.max(now, (this.lastHit.get(host) || 0) + this.minIntervalMs);
        this.lastHit.set(host, next);
        const delay = next - now;
        if (delay > 0) {
            if (signal?.aborted) {
                throw signal.reason instanceof Error ? signal.reason : new Error('cancelled');
            }
            await new Promise<void>((resolve, reject) => {
                const timer = setTimeout(() => {
                    signal?.removeEventListener('abort', onAbort);
                    resolve();
                }, delay);
                const onAbort = () => {
                    clearTimeout(timer);
                    reject(signal?.reason instanceof Error ? signal.reason : new Error('cancelled'));
                };
                signal?.addEventListener('abort', onAbort, { once: true });
            });
        }
    }
}

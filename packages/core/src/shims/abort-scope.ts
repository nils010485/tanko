/**
 * Operation-scoped abort for legacy connector calls.
 *
 * A legacy catalog/chapter crawl is a long sequence of fetches with no
 * cancellation API of its own: when the adapter gives up on it (timeout,
 * health-check race), the crawl keeps running in the background and its
 * in-memory catalog stays alive - the "zombie crawl" that stacks heaps until
 * the process OOMs. Running a call inside an abort scope lets the global
 * fetch wrapper (engine.ts) combine every in-flight request signal with the
 * scope's: aborting the scope kills the whole crawl at once.
 *
 * The scope flows through AsyncLocalStorage, so vendor code started inside
 * `withAbortScope` (awaits, timers, callbacks) inherits it automatically.
 * Limitation: the puppeteer fallback (request.ts getPageHTML) runs outside
 * the wrapped fetch and is only bounded by its own 30s timeout.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const storage = new AsyncLocalStorage<AbortController>();

/** Run `fn` inside a fresh abort scope; nested scopes chain (outer abort kills inner). */
export function withAbortScope<T>(fn: (scope: AbortController) => T): T {
    const outer = storage.getStore();
    const controller = new AbortController();
    let detach: (() => void) | undefined;
    if (outer) {
        if (outer.signal.aborted) {
            controller.abort(outer.signal.reason);
        } else {
            const onOuterAbort = () => controller.abort(outer.signal.reason);
            outer.signal.addEventListener('abort', onOuterAbort, { once: true });
            detach = () => outer.signal.removeEventListener('abort', onOuterAbort);
        }
    }
    try {
        const result = storage.run(controller, () => fn(controller));
        if (detach) {
            if (result && typeof (result as unknown as PromiseLike<unknown>).then === 'function') {
                return (result as unknown as Promise<unknown>).finally(detach) as unknown as T;
            }
            detach();
        }
        return result;
    } catch (error) {
        detach?.();
        throw error;
    }
}

/** The current scope's signal, if any (used by the fetch wrapper). */
export function currentAbortSignal(): AbortSignal | undefined {
    return storage.getStore()?.signal;
}

export function abortReason(signal: AbortSignal): Error {
    return signal.reason instanceof Error ? signal.reason : new Error('aborted');
}

/** Reject as soon as `signal` aborts; the listener is removed once `promise`
 *  settles so a long-lived scope signal doesn't accumulate listeners. */
export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) {
        promise.catch(() => undefined);
        return Promise.reject(abortReason(signal));
    }
    let onAbort: () => void = () => undefined;
    const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(abortReason(signal));
        signal.addEventListener('abort', onAbort, { once: true });
    });
    return Promise.race([promise, aborted]).finally(() => signal.removeEventListener('abort', onAbort));
}

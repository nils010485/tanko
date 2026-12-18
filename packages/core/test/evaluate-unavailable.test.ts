/**
 * Fail-closed evaluation sandbox: when neither the hardened child nor its
 * plain fallback can boot, evaluateIsolated must throw instead of running page
 * scripts in the server process; TANKO_EVAL_INPROCESS=1 stays the only
 * explicit opt-in to the in-process path.
 */
import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', () => ({ fork: vi.fn() }));

import { fork } from 'node:child_process';
import { evaluateIsolated } from '../src/shims/evaluate.js';

const forkMock = vi.mocked(fork);

function bootFailingChild(): ChildProcess {
    const handlers = new Map<string, (...args: unknown[]) => void>();
    const child = {
        on: (event: string, handler: (...args: unknown[]) => void) => {
            handlers.set(event, handler);
            return child;
        },
        send: () => {
            queueMicrotask(() => handlers.get('exit')?.(1, null));
            return true;
        },
        unref: () => undefined,
        kill: () => true
    };
    return child as unknown as ChildProcess;
}

const payload = {
    url: 'https://page.test/a',
    html: '<html><body></body></html>',
    script: '1 + 1',
    timeoutMs: 5000,
    inlineTimeout: 1000,
    userAgent: 'test'
};

describe('evaluateIsolated fail-closed', () => {
    afterEach(() => {
        delete process.env.TANKO_EVAL_INPROCESS;
        forkMock.mockReset();
        vi.restoreAllMocks();
    });

    it('throws instead of falling back in-process once the sandbox is unavailable', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        forkMock.mockImplementation(bootFailingChild);

        await expect(evaluateIsolated(payload, async () => ({ status: 200, headers: [], bodyB64: '' }))).rejects.toThrow(/evaluation worker exited/);
        expect(forkMock).toHaveBeenCalledTimes(2); // hardened attempt, then plain retry

        await expect(evaluateIsolated(payload, async () => ({ status: 200, headers: [], bodyB64: '' }))).rejects.toThrow('evaluation sandbox unavailable');
        expect(forkMock).toHaveBeenCalledTimes(2); // no spawn, and no in-process evaluation
    });

    it('keeps TANKO_EVAL_INPROCESS=1 as the explicit in-process opt-in', async () => {
        process.env.TANKO_EVAL_INPROCESS = '1';
        forkMock.mockImplementation(bootFailingChild);

        await expect(evaluateIsolated(payload, async () => ({ status: 200, headers: [], bodyB64: '' }))).resolves.toBe(2);
        expect(forkMock).not.toHaveBeenCalled();
    });
});

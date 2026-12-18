import { describe, expect, it } from 'vitest';
import { withTimeout } from '../src/util/timeout.js';

describe('withTimeout', () => {
    it('rejects with a labelled timeout error when the promise hangs', async () => {
        const hanging = new Promise<string>(() => undefined);
        await expect(withTimeout(hanging, 20, 'chapter check')).rejects.toThrow('chapter check timed out after 20ms');
    });

    it('propagates the original rejection untouched', async () => {
        const failing = new Promise<string>((_resolve, reject) => setTimeout(() => reject(new Error('boom')), 10));
        await expect(withTimeout(failing, 1000, 'op')).rejects.toThrow('boom');
    });

    it('aborts the losing attempt through the signal given to the runner', async () => {
        let aborted = false;
        const runner = (signal: AbortSignal) =>
            new Promise<string>((_resolve, reject) => {
                signal.addEventListener('abort', () => {
                    aborted = true;
                    reject(new Error('aborted'));
                });
            });
        await expect(withTimeout(runner, 20, 'fetch page')).rejects.toThrow('fetch page timed out after 20ms');
        expect(aborted).toBe(true);
    });

    it('leaves the signal untouched when the runner wins the race', async () => {
        let signalSeen: AbortSignal | undefined;
        const value = await withTimeout(
            async signal => {
                signalSeen = signal;
                return 'ok';
            },
            1000,
            'op'
        );
        expect(value).toBe('ok');
        expect(signalSeen?.aborted).toBe(false);
    });
});

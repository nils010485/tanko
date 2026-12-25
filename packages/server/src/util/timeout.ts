export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T>;
export function withTimeout<T>(run: (signal: AbortSignal) => Promise<T>, ms: number, label: string): Promise<T>;
export async function withTimeout<T>(input: Promise<T> | ((signal: AbortSignal) => Promise<T>), ms: number, label: string): Promise<T> {
    const controller = new AbortController();
    const promise = typeof input === 'function' ? input(controller.signal) : input;
    let timedOut = false;
    void promise.then(
        value => {
            if (timedOut && value instanceof Response) {
                void value.body?.cancel().catch(() => undefined);
            }
        },
        () => undefined
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => {
                    timedOut = true;
                    reject(new Error(`${label} timed out after ${ms}ms`));
                    controller.abort();
                }, ms);
                timer.unref?.();
            })
        ]);
    } finally {
        clearTimeout(timer);
    }
}

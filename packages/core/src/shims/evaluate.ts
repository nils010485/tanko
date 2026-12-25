/**
 * Parent side of the evaluation sandbox: run the page scripts in a dedicated,
 * permission-hardened child process instead of a vm context inside the server.
 *
 * Layers:
 *  - the child carries no session state (cookies, jar, gate stay here);
 *  - every sandbox fetch is proxied over IPC through the caller's transport;
 *  - the child runs with `--permission` (read-only allow-list), a wiped env
 *    and is SIGKILLed past the caller's timeout;
 *  - if the hardened spawn is refused (older node, restricted environment),
 *    retry once without the permission flags; if even that cannot boot, the
 *    sandbox fails closed (throws) and re-arms hardened after a cooldown.
 *    TANKO_EVAL_INPROCESS=1 is the only explicit opt-in to the weaker
 *    in-process evaluation (connector workers / tests).
 */
import { fork } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type EvalOutcome, type EvalPayload, runPageEvaluation, type WireRequest, type WireResponse } from './evaluate-child.js';

const CHILD_ENTRY = fileURLToPath(new URL('./evaluate-child.js', import.meta.url));
/** Grace beyond the caller's timeout before the child is SIGKILLed. */
const KILL_GRACE_MS = 2000;
/** Set to 1 to force the (weaker) in-process evaluation, e.g. in odd sandboxes. */
const INPROCESS_ENV = 'TANKO_EVAL_INPROCESS';

type ChildMode = 'unknown' | 'hardened' | 'plain' | 'unavailable';
let childMode: ChildMode = 'unknown';
/** A degraded sandbox retries the hardened spawn after this cooldown: one
 *  transient boot failure must not strip containment for the process lifetime. */
const CHILD_MODE_RETRY_MS = 60_000;

function degradeChild(mode: 'plain' | 'unavailable', reason: string): void {
    childMode = mode;
    const outcome = mode === 'plain' ? 'running unsandboxed' : 'sandbox unavailable';
    console.error(`[evaluate] hardened sandbox child refused to boot (${reason}); ${outcome}, retrying hardened in ${CHILD_MODE_RETRY_MS / 1000}s`);
    setTimeout(() => {
        if (childMode === mode) {
            childMode = 'unknown';
        }
    }, CHILD_MODE_RETRY_MS).unref();
}

type ParentToChild =
    | { type: 'evaluate'; payload: EvalPayload }
    | { type: 'fetch-result'; reqId: number; response: WireResponse }
    | { type: 'fetch-error'; reqId: number; message: string };
type ChildToParent = { type: 'ready' } | { type: 'fetch'; reqId: number; request: WireRequest } | { type: 'result'; outcome: EvalOutcome };

/**
 * Read allow-list for the hardened child: the monorepo root covering its own
 * entry file and the runtime dependencies it imports (linkedom). Found by
 * walking up to the topmost package.json - npm workspaces put node_modules
 * there.
 */
let cachedDependencyRoot: string | undefined;

export function dependencyRoot(): string {
    if (cachedDependencyRoot !== undefined) {
        return cachedDependencyRoot;
    }
    let dir = path.dirname(CHILD_ENTRY);
    let top = dir;
    for (let hop = 0; hop < 10; hop++) {
        if (fs.existsSync(path.join(dir, 'package.json'))) {
            top = dir;
            try {
                const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { workspaces?: unknown };
                if (pkg.workspaces) {
                    cachedDependencyRoot = dir;
                    return dir;
                }
            } catch {
                /* unreadable package.json - keep walking */
            }
        }
        const parent = path.dirname(dir);
        if (parent === dir) {
            break;
        }
        dir = parent;
    }
    cachedDependencyRoot = top;
    return top;
}

function unwrap(outcome: EvalOutcome): unknown {
    if (!outcome.ok) {
        throw new Error(outcome.error);
    }
    return outcome.value;
}
/** Indirection: keeps TS control-flow analysis from over-narrowing the module state. */
function currentMode(): ChildMode {
    return childMode;
}

/** Run one evaluation: hardened child > plain child > fail closed. */
export async function evaluateIsolated(
    payload: EvalPayload,
    fetchVia: (request: WireRequest, signal?: AbortSignal) => Promise<WireResponse>
): Promise<unknown> {
    if (process.env[INPROCESS_ENV] === '1') {
        return unwrap(await runPageEvaluation(payload, request => fetchVia(request)));
    }
    const mode = currentMode();
    if (mode === 'unavailable') {
        throw new Error('evaluation sandbox unavailable');
    }
    if (mode === 'plain') {
        return unwrap(await withChild(payload, fetchVia, false));
    }
    try {
        return unwrap(await withChild(payload, fetchVia, true));
    } catch (error) {
        if (currentMode() !== 'plain') {
            throw error;
        }
        return unwrap(await withChild(payload, fetchVia, false));
    }
}

async function withChild(
    payload: EvalPayload,
    fetchVia: (request: WireRequest, signal?: AbortSignal) => Promise<WireResponse>,
    hardened: boolean
): Promise<EvalOutcome> {
    const execArgv = hardened ? ['--permission', `--allow-fs-read=${dependencyRoot()}`] : [];
    const child = fork(CHILD_ENTRY, { serialization: 'advanced', env: { TANKO_EVAL_CHILD: '1' }, execArgv, stdio: 'ignore' });
    child.unref(); // the kill timer below owns the lifecycle, not the loop

    const childAbort = new AbortController();
    let settled = false;
    let gotReady = false;
    let timedOut = false;
    let settle: (outcome: EvalOutcome) => void = () => undefined;
    const outcomePromise = new Promise<EvalOutcome>(resolve => {
        settle = resolve;
    });
    const finish = (outcome: EvalOutcome) => {
        if (!settled) {
            settled = true;
            childAbort.abort(new Error('evaluation ended'));
            settle(outcome);
        }
    };
    const reply = (message: ParentToChild) => {
        if (child.connected !== false) {
            child.send(message, () => undefined);
        }
    };

    child.on('message', (message: ChildToParent) => {
        if (message.type === 'ready') {
            gotReady = true;
            childMode = hardened ? 'hardened' : 'plain';
            return;
        }
        if (message.type === 'fetch') {
            const reqId = message.reqId;
            fetchVia(message.request, childAbort.signal)
                .then(response => reply({ type: 'fetch-result', reqId, response }))
                .catch((error: unknown) => reply({ type: 'fetch-error', reqId, message: String(error) }));
            return;
        }
        if (message.type === 'result') {
            finish(message.outcome);
        }
    });
    child.on('exit', (code, signal) => {
        if (!gotReady && !timedOut) {
            // refused to boot: unknown --permission flag on this node, or a
            // bare runtime that cannot even load the entry. A kill-timer exit
            // is a slow script, not a broken sandbox: keep the current mode.
            degradeChild(hardened ? 'plain' : 'unavailable', `exit code ${String(code)}, signal ${String(signal)}`);
        }
        finish({ ok: false, error: `evaluation worker exited (code ${String(code)}, signal ${String(signal)})` });
    });
    child.on('error', (error: Error) => {
        finish({ ok: false, error: `evaluation worker error: ${error.message}` });
    });

    const killTimer = setTimeout(() => {
        timedOut = true;
        childAbort.abort(new Error('script evaluation timed out'));
        child.kill('SIGKILL');
        finish({ ok: false, error: 'script evaluation timed out' });
    }, payload.timeoutMs + KILL_GRACE_MS);
    killTimer.unref?.();

    reply({ type: 'evaluate', payload });
    try {
        return await outcomePromise;
    } finally {
        clearTimeout(killTimer);
        childAbort.abort(new Error('evaluation finished'));
        child.kill('SIGKILL'); // one evaluation per process, always
    }
}

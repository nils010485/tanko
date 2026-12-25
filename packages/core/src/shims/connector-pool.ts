/**
 * Host side of the connector workers: a bounded pool of processes that run
 * legacy connectors (synchronous HTML parsing, catalog crawls) away from the
 * server's event loop.
 *
 * Sticky assignment: a connector lives on exactly one worker for its lifetime,
 * because connectors keep state (caches, locks, initialized flag) between
 * calls. Session state stays here - worker requests are proxied through the
 * pool's HeadlessRequest (cookies, header transforms, backoffs) and anti-bot
 * rendering through the pool's Chromium renderer.
 */
import { type ChildProcess, fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { errorMessage } from '../sources/types.js';
import { abortReason, raceAbort } from './abort-scope.js';
import type { ConnectorCommand, ConnectorEvent, RenderOptions, RenderResult } from './connector-worker.js';
import { dependencyRoot } from './evaluate.js';
import { type WireRequest, type WireResponse, wireBodyToBuffer } from './evaluate-child.js';
import { type HeadlessRequest, HostGate, readCappedBody } from './request.js';

const DEFAULT_POOL_SIZE = 4;
const DEFAULT_OP_TIMEOUT_MS = 90_000;
const READY_TIMEOUT_MS = 20_000;
const CANCEL_RECYCLE_GRACE_MS = 10_000;

type SpawnMode = 'unknown' | 'hardened' | 'plain';
/** Same ladder as evaluate.ts: a refused hardened spawn degrades once to a plain one. */
let spawnMode: SpawnMode = 'unknown';
/** Indirection: keeps TS control-flow analysis from over-narrowing the module state. */
function currentSpawnMode(): SpawnMode {
    return spawnMode;
}

/** A degraded pool re-tries hardened after this cooldown: one transient boot failure must not strip the sandbox for the whole process lifetime. */
const SPAWN_MODE_RETRY_MS = 60_000;

/** Only a genuine hardened boot refusal degrades the ladder - never our own timeout/dispose kills. Loud, and re-arms after a cooldown. */
function degradeToPlain(reason: string): void {
    spawnMode = 'plain';
    console.error(`[connector-pool] hardened worker refused to boot (${reason}); running unsandboxed, retrying hardened in ${SPAWN_MODE_RETRY_MS / 1000}s`);
    setTimeout(() => {
        if (spawnMode === 'plain') {
            spawnMode = 'unknown';
        }
    }, SPAWN_MODE_RETRY_MS).unref();
}

/**
 * The compiled worker in production; when the pool itself runs from source
 * (vitest) the built package copy, since a forked process cannot read TS.
 */
function workerEntry(): string {
    const candidates = [
        fileURLToPath(new URL('./connector-worker.js', import.meta.url)),
        fileURLToPath(new URL('../../dist/shims/connector-worker.js', import.meta.url))
    ];
    const entry = candidates.find(candidate => fs.existsSync(candidate));
    if (!entry) {
        throw new Error(`connector worker entry not found (looked for ${candidates.join(', ')}) - build @tanko/core first`);
    }
    return entry;
}

interface Slot {
    child?: ChildProcess;
    /** A spawn that has not answered 'ready' yet (dispose must kill it too). */
    spawning?: ChildProcess;
    ready?: Promise<ChildProcess>;
    filePath?: string;
    loaded: Set<string>;
}

interface PendingOp {
    opId: number;
    slotIndex: number;
    child: ChildProcess;
    connectorId: string;
    timer: ReturnType<typeof setTimeout>;
    hostAbort: AbortController;
    signal?: AbortSignal;
    onAbort?: () => void;
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
}

interface PendingLoad {
    connectorId: string;
    child: ChildProcess;
    timer: ReturnType<typeof setTimeout>;
    resolve: () => void;
    reject: (error: Error) => void;
}

export interface ConnectorPoolOptions {
    request: HeadlessRequest;
    size?: number;
    renderPage?: (url: string, options: RenderOptions) => Promise<RenderResult>;
    /** Per-operation budget; expiry kills (recycles) the worker. */
    opTimeoutMs?: number;
}

export class ConnectorPool {
    private readonly request: HeadlessRequest;
    private readonly renderPage?: (url: string, options: RenderOptions) => Promise<RenderResult>;
    /** Worker fetches honor the same browser-like per-host cap as the host session's sandboxed ones. */
    private readonly gate = new HostGate();
    private readonly opTimeoutMs: number;
    private readonly slots: Slot[];
    /** connectorId -> slot: a connector never moves, its state lives in that process. */
    private readonly assignments = new Map<string, number>();
    private readonly loads = new Map<string, { child: ChildProcess; promise: Promise<void> }>();
    private readonly pendingOps = new Map<number, PendingOp>();
    private readonly cancellingOps = new Map<number, { slotIndex: number; child: ChildProcess; timer: ReturnType<typeof setTimeout> }>();
    private readonly pendingLoads = new Map<string, PendingLoad>();
    private nextOpId = 1;
    private cursor = 0;
    private disposed = false;

    constructor(options: ConnectorPoolOptions) {
        const size = options.size ?? Math.min(os.cpus().length, DEFAULT_POOL_SIZE);
        if (!Number.isInteger(size) || size < 1) {
            throw new Error(`connector pool size must be a positive integer (got ${size})`);
        }
        this.request = options.request;
        this.renderPage = options.renderPage;
        this.opTimeoutMs = options.opTimeoutMs ?? DEFAULT_OP_TIMEOUT_MS;
        this.slots = Array.from({ length: size }, () => ({ loaded: new Set<string>() }));
    }

    /**
     * Run one connector method on the worker owning `connectorId`.
     * `manga`/`chapter` arguments are plain `{ id, title }` records - the
     * worker re-attaches the connector instance itself.
     */
    async run<T>(connectorId: string, filePath: string, method: string, args: unknown[], signal?: AbortSignal): Promise<T> {
        if (this.disposed) {
            throw new Error('connector pool is disposed');
        }
        if (signal?.aborted) {
            throw abortReason(signal);
        }
        const slotIndex = this.assign(connectorId);
        const child = signal ? await raceAbort(this.ensureWorker(slotIndex, filePath), signal) : await this.ensureWorker(slotIndex, filePath);
        const loadPromise = this.ensureLoaded(slotIndex, connectorId, filePath, child);
        if (signal) {
            await raceAbort(loadPromise, signal);
        } else {
            await loadPromise;
        }
        // an abort that landed while the worker spawned/loaded must not be lost:
        // the signal never re-fires and the listener below is not attached yet
        if (signal?.aborted) {
            throw abortReason(signal);
        }

        const opId = this.nextOpId++;
        const value = await new Promise<unknown>((resolve, reject) => {
            const hostAbort = new AbortController();
            const timer = setTimeout(() => {
                // the op may hold the worker in a synchronous parse forever:
                // settling is not enough, the process has to go
                const op = this.pendingOps.get(opId);
                this.settleOp(op, false, new Error(`connector ${method} timed out after ${this.opTimeoutMs}ms`));
                // only recycle if this op's child still owns the slot: a respawned
                // replacement must not be killed for a stale op's timeout
                if (op && this.slots[slotIndex].child === op.child) {
                    this.recycle(slotIndex);
                }
            }, this.opTimeoutMs);
            timer.unref?.();
            const onAbort = () => {
                // settle now: the worker may be inside a synchronous parse and never
                const reason = signal ? abortReason(signal) : new Error('aborted');
                const op = this.pendingOps.get(opId);
                void this.cancel(connectorId, opId);
                this.settleOp(op, false, reason);
                if (op && this.slots[slotIndex].child === op.child) {
                    const graceTimer = setTimeout(() => {
                        this.cancellingOps.delete(opId);
                        if (this.slots[slotIndex].child === op.child) {
                            this.recycle(slotIndex);
                        }
                    }, CANCEL_RECYCLE_GRACE_MS);
                    graceTimer.unref?.();
                    this.cancellingOps.set(opId, { slotIndex, child: op.child, timer: graceTimer });
                }
            };
            signal?.addEventListener('abort', onAbort, { once: true });
            this.pendingOps.set(opId, { opId, slotIndex, child, connectorId, timer, hostAbort, signal, onAbort, resolve, reject });
            this.syncRef(child);
            child.send({ type: 'op', opId, connectorId, method, args } satisfies ConnectorCommand, error => {
                if (error) {
                    this.settleOp(this.pendingOps.get(opId), false, error);
                }
            });
        });
        return value as T;
    }

    /** Ask the worker to abort an operation (its in-flight fetches die with it). */
    async cancel(connectorId: string, opId: number): Promise<void> {
        const op = this.pendingOps.get(opId);
        if (!op || op.connectorId !== connectorId) {
            return;
        }
        op.hostAbort.abort(new Error('operation cancelled'));
        this.reply(op.child, { type: 'cancel', opId });
    }

    /** Kill every worker; the pool is unusable afterwards. */
    async dispose(): Promise<void> {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        for (const cancelling of this.cancellingOps.values()) {
            clearTimeout(cancelling.timer);
        }
        this.cancellingOps.clear();
        for (const op of [...this.pendingOps.values()]) {
            this.settleOp(op, false, new Error('connector pool is disposed'));
        }
        for (const load of [...this.pendingLoads.values()]) {
            clearTimeout(load.timer);
            this.pendingLoads.delete(load.connectorId);
            load.reject(new Error('connector pool is disposed'));
        }
        const exits: Array<Promise<void>> = [];
        for (const slot of this.slots) {
            for (const child of [slot.child, slot.spawning]) {
                if (!child || child.exitCode !== null || child.signalCode !== null) {
                    continue;
                }
                exits.push(new Promise<void>(resolve => child.once('exit', () => resolve())));
                child.ref(); // unref'd child: the loop must live until it is reaped
                child.kill('SIGKILL');
            }
            slot.child = undefined;
            slot.spawning = undefined;
            slot.loaded.clear();
        }
        await Promise.all(exits);
    }

    private assign(connectorId: string): number {
        const known = this.assignments.get(connectorId);
        if (known !== undefined) {
            return known;
        }
        const slotIndex = this.cursor++ % this.slots.length;
        this.assignments.set(connectorId, slotIndex);
        return slotIndex;
    }

    private async ensureWorker(slotIndex: number, filePath: string): Promise<ChildProcess> {
        const slot = this.slots[slotIndex];
        if (slot.child) {
            return slot.child;
        }
        slot.filePath = filePath;
        let pending = slot.ready;
        if (!pending) {
            pending = this.spawn(slotIndex).finally(() => {
                slot.ready = undefined;
            });
            slot.ready = pending;
        }
        return await pending;
    }

    /** hardened worker > plain worker; no in-process fallback (that is the bug being fixed). */
    private async spawn(slotIndex: number): Promise<ChildProcess> {
        if (currentSpawnMode() === 'plain') {
            return await this.forkSlot(slotIndex, false);
        }
        try {
            return await this.forkSlot(slotIndex, true);
        } catch (error) {
            if (currentSpawnMode() !== 'plain') {
                throw error;
            }
            return await this.forkSlot(slotIndex, false);
        }
    }

    private forkSlot(slotIndex: number, hardened: boolean): Promise<ChildProcess> {
        if (this.disposed) {
            throw new Error('connector pool is disposed');
        }
        const slot = this.slots[slotIndex];
        const entry = workerEntry();
        const connectorDirectory = slot.filePath ? path.dirname(slot.filePath) : undefined;
        const execArgv = hardened
            ? [
                  '--permission',
                  `--allow-fs-read=${dependencyRoot()}`,
                  ...(connectorDirectory ? [`--allow-fs-read=${connectorDirectory}`, `--allow-fs-read=${path.dirname(connectorDirectory)}`] : [])
              ]
            : [];
        const child = fork(entry, { serialization: 'advanced', env: { TANKO_CONNECTOR_WORKER: '1' }, execArgv, stdio: 'ignore' });
        child.unref(); // the pool owns the lifecycle, not the event loop
        slot.spawning = child;

        return new Promise<ChildProcess>((resolve, reject) => {
            let ready = false;
            let selfKill = false;
            const timer = setTimeout(() => {
                selfKill = true;
                child.kill('SIGKILL');
                reject(new Error(`connector worker did not become ready within ${READY_TIMEOUT_MS}ms`));
            }, READY_TIMEOUT_MS);
            timer.unref?.();
            child.on('message', (message: ConnectorEvent) => {
                if (message.type === 'ready') {
                    ready = true;
                    clearTimeout(timer);
                    spawnMode = hardened ? 'hardened' : 'plain';
                    slot.spawning = undefined;
                    slot.child = child;
                    resolve(child);
                    return;
                }
                this.onEvent(slotIndex, child, message);
            });
            child.on('exit', (code, signal) => {
                const reason = `connector worker exited (code ${String(code)}, signal ${String(signal)})`;
                if (!ready) {
                    clearTimeout(timer);
                    // only a hardened spawn that died on its own refused to boot;
                    // our own timeout/dispose kills must not strip the sandbox
                    if (hardened && !selfKill && !this.disposed) {
                        degradeToPlain(reason);
                    }
                    reject(new Error(reason));
                }
                if (slot.spawning === child) {
                    slot.spawning = undefined;
                }
                this.onWorkerGone(slotIndex, child, reason);
            });
            child.on('error', (error: Error) => {
                const reason = `connector worker error: ${error.message}`;
                if (!ready) {
                    clearTimeout(timer);
                    if (hardened && !selfKill && !this.disposed) {
                        degradeToPlain(reason);
                    }
                    reject(new Error(reason));
                }
                this.onWorkerGone(slotIndex, child, reason);
            });
        });
    }

    private ensureLoaded(slotIndex: number, connectorId: string, filePath: string, child: ChildProcess): Promise<void> {
        if (this.slots[slotIndex].loaded.has(connectorId)) {
            return Promise.resolve();
        }
        // a load in flight on a recycled (dead) worker must not fail the new one
        const pending = this.loads.get(connectorId);
        if (pending && pending.child === child) {
            return pending.promise;
        }
        const promise = this.loadConnector(slotIndex, connectorId, filePath, child).finally(() => {
            // a newer load may have replaced this entry while it was in flight
            if (this.loads.get(connectorId)?.promise === promise) {
                this.loads.delete(connectorId);
            }
        });
        this.loads.set(connectorId, { child, promise });
        return promise;
    }

    private loadConnector(slotIndex: number, connectorId: string, filePath: string, child: ChildProcess): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            let pending: PendingLoad;
            const timer = setTimeout(() => {
                // delete only our own entry: a newer load for this connector may
                // have replaced it, and must not be orphaned by a stale timer
                if (this.pendingLoads.get(connectorId) === pending) {
                    this.pendingLoads.delete(connectorId);
                }
                this.syncRef(child);
                if (this.slots[slotIndex].child === child) {
                    this.recycle(slotIndex);
                }
                reject(new Error(`connector "${connectorId}" load timed out after ${this.opTimeoutMs}ms`));
            }, this.opTimeoutMs);
            timer.unref?.();
            pending = { connectorId, child, timer, resolve, reject };
            this.pendingLoads.set(connectorId, pending);
            this.syncRef(child);
            child.send({ type: 'load', connectorId, filePath, userAgent: this.request.userAgent } satisfies ConnectorCommand, error => {
                if (error) {
                    clearTimeout(timer);
                    if (this.pendingLoads.get(connectorId) === pending) {
                        this.pendingLoads.delete(connectorId);
                    }
                    this.syncRef(child);
                    reject(error);
                }
            });
        });
    }

    private onEvent(slotIndex: number, child: ChildProcess, message: ConnectorEvent): void {
        switch (message.type) {
            case 'loaded': {
                const load = this.pendingLoads.get(message.connectorId);
                if (!load || load.child !== child) {
                    return;
                }
                clearTimeout(load.timer);
                this.pendingLoads.delete(message.connectorId);
                this.syncRef(child);
                if (message.ok) {
                    this.slots[slotIndex].loaded.add(message.connectorId);
                    load.resolve();
                } else {
                    load.reject(new Error(message.error));
                }
                return;
            }
            case 'op-result': {
                const cancelling = this.cancellingOps.get(message.opId);
                if (cancelling && cancelling.child === child) {
                    clearTimeout(cancelling.timer);
                    this.cancellingOps.delete(message.opId);
                    return;
                }
                const op = this.pendingOps.get(message.opId);
                if (!op || op.child !== child) {
                    return;
                }
                this.settleOp(op, message.ok, message.ok ? message.value : new Error(message.error));
                return;
            }
            case 'fetch':
                void this.answerFetch(child, message);
                return;
            case 'render':
                void this.answerRender(child, message);
                return;
            default:
                return;
        }
    }

    private async answerFetch(
        child: ChildProcess,
        message: { reqId: number; opId?: number; sandboxed?: boolean; pageUrl?: string; request: WireRequest }
    ): Promise<void> {
        const op = message.opId !== undefined ? this.pendingOps.get(message.opId) : undefined;
        const signal = op && op.child === child ? op.hostAbort.signal : undefined;
        try {
            const wire = message.request;
            if (message.sandboxed) {
                const answer = await this.request.fetchSandboxed(message.pageUrl ?? '', wire, signal);
                this.reply(child, { type: 'fetch-result', reqId: message.reqId, response: answer });
                return;
            }
            const request = {
                url: wire.url,
                method: wire.method,
                headers: new Headers(wire.headers),
                _body: wire.body || wire.bodyB64 ? wireBodyToBuffer(wire) : undefined
            };
            const response = await this.gate.run(wire.url, () => this.request.fetch(request, wire.timeoutMs, signal));
            const body = await readCappedBody(response);
            const answer: WireResponse = { status: response.status, headers: [...response.headers.entries()], body, url: response.url };
            this.reply(child, { type: 'fetch-result', reqId: message.reqId, response: answer });
        } catch (error) {
            this.reply(child, { type: 'fetch-error', reqId: message.reqId, message: errorMessage(error) });
        }
    }

    private async answerRender(child: ChildProcess, message: { reqId: number; opId?: number; url: string; opts: RenderOptions }): Promise<void> {
        if (!this.renderPage) {
            this.reply(child, { type: 'render-error', reqId: message.reqId, message: 'no page renderer configured' });
            return;
        }
        const op = message.opId !== undefined ? this.pendingOps.get(message.opId) : undefined;
        const signal = op && op.child === child ? op.hostAbort.signal : undefined;
        if (signal?.aborted) {
            this.reply(child, { type: 'render-error', reqId: message.reqId, message: errorMessage(abortReason(signal)) });
            return;
        }
        try {
            const renderPromise = this.renderPage(message.url, message.opts);
            const rendered = signal ? await raceAbort(renderPromise, signal) : await renderPromise;
            this.reply(child, { type: 'render-result', reqId: message.reqId, html: rendered.html, finalUrl: rendered.finalUrl });
        } catch (error) {
            this.reply(child, { type: 'render-error', reqId: message.reqId, message: errorMessage(error) });
        }
    }

    private reply(child: ChildProcess, message: ConnectorCommand): void {
        if (!child.connected) {
            return;
        }
        child.send(message, () => undefined);
    }

    private settleOp(op: PendingOp | undefined, ok: boolean, value: unknown): void {
        if (!op) {
            return;
        }
        clearTimeout(op.timer);
        if (!ok) {
            op.hostAbort.abort(value instanceof Error ? value : new Error(String(value)));
        }
        if (op.onAbort && op.signal) {
            op.signal.removeEventListener('abort', op.onAbort);
        }
        this.pendingOps.delete(op.opId);
        if (ok) {
            op.resolve(value);
        } else {
            op.reject(value instanceof Error ? value : new Error(String(value)));
        }
        this.syncRef(op.child);
    }

    /** Workers never pin the host event loop: only an in-flight call does. */
    private syncRef(child: ChildProcess): void {
        const busy = [...this.pendingOps.values()].some(op => op.child === child) || [...this.pendingLoads.values()].some(load => load.child === child);
        if (busy) {
            child.ref();
        } else {
            child.unref();
        }
    }

    /** A crashed or timed-out worker holds no reloadable state: drop it, respawn on next use. */
    private recycle(slotIndex: number): void {
        const slot = this.slots[slotIndex];
        const child = slot.child;
        slot.child = undefined;
        slot.loaded.clear();
        child?.kill('SIGKILL');
    }

    private onWorkerGone(slotIndex: number, child: ChildProcess, reason: string): void {
        const slot = this.slots[slotIndex];
        if (slot.child === child) {
            slot.child = undefined;
            slot.loaded.clear();
        }
        for (const [opId, cancelling] of this.cancellingOps) {
            if (cancelling.child === child) {
                clearTimeout(cancelling.timer);
                this.cancellingOps.delete(opId);
            }
        }
        for (const op of [...this.pendingOps.values()]) {
            if (op.child === child) {
                this.settleOp(op, false, new Error(reason));
            }
        }
        for (const load of [...this.pendingLoads.values()]) {
            if (load.child === child) {
                clearTimeout(load.timer);
                this.pendingLoads.delete(load.connectorId);
                load.reject(new Error(reason));
            }
        }
        this.syncRef(child);
    }
}

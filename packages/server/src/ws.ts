import type { WsEvent } from '@tanko/shared';
import { WebSocket } from 'ws';

const HISTORY_SIZE = 200;
const REPLAY_SIZE = 50;
const PING_INTERVAL_MS = 30_000;
const MAX_CLIENT_BUFFERED_BYTES = 2 * 1024 * 1024;

type LogEvent = Extract<WsEvent, { type: 'log' }>;

export class EventBus {
    private readonly clients = new Set<WebSocket>();
    private readonly alive = new WeakMap<WebSocket, boolean>();
    private readonly history: WsEvent[] = [];
    private readonly pingTimer: ReturnType<typeof setInterval>;
    /** Optional persistence hook: stores a log event and returns its row id. */
    private logSink: ((event: LogEvent) => number | undefined) | undefined;

    constructor() {
        this.pingTimer = setInterval(() => this.sweepClients(), PING_INTERVAL_MS);
        this.pingTimer.unref();
    }

    /** Attach a persistence hook for `log` events (row id is tagged on the
     * broadcast copy so dashboards can dedupe against the REST history). */
    setLogSink(sink: (event: LogEvent) => number | undefined): void {
        this.logSink = sink;
    }

    /** Publish a structured activity log event; `at` defaults to now.
     *  Thin sugar over publish() so emit sites stay one-liners. */
    publishLog(event: Omit<LogEvent, 'type' | 'at'> & { at?: string }): void {
        this.publish({ type: 'log', at: new Date().toISOString(), ...event });
    }

    publish(event: WsEvent): void {
        if (event.type === 'log' && this.logSink) {
            try {
                const id = this.logSink(event);
                if (id !== undefined) {
                    event = { ...event, id };
                }
            } catch {
                /* ignore */
            }
        }
        this.history.push(event);
        if (this.history.length > HISTORY_SIZE) {
            this.history.splice(0, this.history.length - HISTORY_SIZE);
        }
        const data = JSON.stringify(event);
        for (const client of [...this.clients]) {
            this.safeSend(client, data);
        }
    }

    attach(socket: WebSocket): void {
        this.alive.set(socket, true);
        socket.on('pong', () => this.alive.set(socket, true));
        socket.on('close', () => this.clients.delete(socket));
        socket.on('error', () => this.clients.delete(socket));
        this.clients.add(socket);
        if (socket.readyState !== WebSocket.OPEN) {
            return;
        }
        for (const event of this.history.slice(-REPLAY_SIZE)) {
            if (!this.safeSend(socket, JSON.stringify(event))) {
                break;
            }
        }
    }

    close(): void {
        clearInterval(this.pingTimer);
        for (const client of [...this.clients]) {
            this.clients.delete(client);
            try {
                client.terminate();
            } catch {
                /* ignore */
            }
        }
    }

    private safeSend(client: WebSocket, data: string): boolean {
        if (client.readyState !== WebSocket.OPEN) {
            this.clients.delete(client);
            return false;
        }
        if (client.bufferedAmount > MAX_CLIENT_BUFFERED_BYTES) {
            this.clients.delete(client);
            try {
                client.terminate();
            } catch {
                /* ignore */
            }
            return false;
        }
        try {
            client.send(data, err => {
                if (err) {
                    this.clients.delete(client);
                }
            });
            return true;
        } catch {
            this.clients.delete(client);
            return false;
        }
    }

    private sweepClients(): void {
        for (const client of [...this.clients]) {
            if (client.readyState !== WebSocket.OPEN) {
                this.clients.delete(client);
                continue;
            }
            if (this.alive.get(client) === false) {
                this.clients.delete(client);
                try {
                    client.terminate();
                } catch {
                    /* ignore */
                }
                continue;
            }
            this.alive.set(client, false);
            try {
                client.ping();
            } catch {
                this.clients.delete(client);
            }
        }
    }
}

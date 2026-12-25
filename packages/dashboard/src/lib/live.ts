/**
 * Live state from the WebSocket event bus + REST snapshots.
 * Keeps library / schedule / queue status / logs in sync with the server.
 */

import type { ActivityLogDto, DownloadJobDto, LibraryEntryDto, QueueStatusDto, ScheduleStatusDto, WsEvent } from '@tanko/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, getBootToken, invalidateSourcesCache, resetBootToken } from './api.js';
import { safeStorage } from './storage.js';

/** One Activity tab line - structured event (WS `log` + REST history). */
export type LogLine = ActivityLogDto;

export type JobWsEvent = { type: 'job.updated'; job: DownloadJobDto } | { type: 'job.removed'; jobId: number };

const jobEventListeners = new Set<(event: JobWsEvent) => void>();

export function subscribeJobEvents(listener: (event: JobWsEvent) => void): () => void {
    jobEventListeners.add(listener);
    return () => {
        jobEventListeners.delete(listener);
    };
}

const SEEN_LOG_IDS_MAX = 1000;
const ACTIVITY_SEEN_KEY = 'tanko.activitySeenAt';

interface LiveState {
    connected: boolean;
    library: LibraryEntryDto[];
    libraryLoaded: boolean;
    libraryError: string;
    /** Authoritative queue counters, pushed over WS (null before the first snapshot). */
    queueStatus: QueueStatusDto | null;
    schedule: ScheduleStatusDto | null;
    logs: LogLine[];
    /** error-level events since the last Activity visit (sidebar badge). */
    unreadErrors: number;
    /** Bumped on every WS sources.updated - Discover refetches source health when it changes. */
    sourcesVersion: number;
    markActivitySeen: () => void;
    refreshLibrary: () => Promise<void>;
}

/** Insert-or-replace by id; prepend controls where new items appear. */
function upsert<T extends { id: number }>(list: T[], item: T, prepend = false): T[] {
    const index = list.findIndex(current => current.id === item.id);
    if (index === -1) {
        return prepend ? [item, ...list] : [...list, item];
    }
    const next = [...list];
    next[index] = item;
    return next;
}

function rememberLogId(set: Set<number>, id: number): void {
    set.add(id);
    while (set.size > SEEN_LOG_IDS_MAX) {
        const oldest = set.values().next().value;
        if (oldest === undefined) {
            break;
        }
        set.delete(oldest);
    }
}

export function useLiveState(activityVisible = false): LiveState {
    const [connected, setConnected] = useState(false);
    const [library, setLibrary] = useState<LibraryEntryDto[]>([]);
    const [libraryLoaded, setLibraryLoaded] = useState(false);
    const [libraryError, setLibraryError] = useState('');
    const [schedule, setSchedule] = useState<ScheduleStatusDto | null>(null);
    const [queueStatus, setQueueStatus] = useState<QueueStatusDto | null>(null);
    const [logs, setLogs] = useState<LogLine[]>([]);
    const [sourcesVersion, setSourcesVersion] = useState(0);
    const [unreadErrors, setUnreadErrors] = useState(0);
    const logSeq = useRef(0);
    /** Row ids already known (REST load or previous frames) - WS replay dedupe. */
    const seenLogIds = useRef<Set<number>>(new Set());
    const seenAtRef = useRef<string | null>(safeStorage.get(ACTIVITY_SEEN_KEY));
    /** While the Activity tab is open, incoming errors are seen immediately. */
    const activityVisibleRef = useRef(activityVisible);
    activityVisibleRef.current = activityVisible;

    const refreshLibrary = useCallback(async () => {
        try {
            setLibrary(await api.library());
            setLibraryLoaded(true);
            setLibraryError('');
        } catch (error) {
            setLibraryError((error as Error).message);
            setLibraryLoaded(true);
        }
    }, []);

    const refreshSchedule = useCallback(async () => {
        try {
            const data = await api.schedule();
            setSchedule(data.status);
        } catch {
            /* ignore */
        }
    }, []);

    const refreshQueueStatus = useCallback(async () => {
        try {
            setQueueStatus(await api.downloadStatus());
        } catch {
            /* ignore */
        }
    }, []);

    const refreshActivity = useCallback(async () => {
        try {
            // persisted history (newest first) - replayed WS frames dedupe against these ids
            const fresh = await api.activity().then(result => result.logs);
            const nextSeen = new Set<number>();
            for (const log of fresh) {
                rememberLogId(nextSeen, log.id);
            }
            seenLogIds.current = nextSeen;
            setLogs(fresh);
        } catch {
            /* ignore */
        }
    }, []);

    const refreshUnread = useCallback(async () => {
        const seenAt = safeStorage.get(ACTIVITY_SEEN_KEY);
        seenAtRef.current = seenAt;
        if (!seenAt) {
            return;
        }
        try {
            const stats = await api.activityStats(seenAt);
            setUnreadErrors(stats.errorsSince ?? 0);
        } catch {
            /* ignore */
        }
    }, []);

    const markActivitySeen = useCallback(() => {
        const now = new Date().toISOString();
        seenAtRef.current = now;
        safeStorage.set(ACTIVITY_SEEN_KEY, now);
        setUnreadErrors(0);
    }, []);

    useEffect(() => {
        if (activityVisible) {
            markActivitySeen();
        }
    }, [activityVisible, markActivitySeen]);

    useEffect(() => {
        void refreshLibrary();
        void refreshSchedule();
        void refreshQueueStatus();
        void refreshActivity();
        void refreshUnread();

        let disposed = false;
        let hasOpenedOnce = false;
        let retry: ReturnType<typeof setTimeout> | undefined;
        let socket: WebSocket | null = null;

        const connect = async () => {
            if (disposed) {
                return;
            }
            const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
            const token = await getBootToken();
            if (disposed) {
                return;
            }
            // browsers cannot set custom headers on WebSocket: token goes in the query
            const ws = new WebSocket(`${protocol}://${window.location.host}/ws${token ? `?token=${encodeURIComponent(token)}` : ''}`);
            socket = ws;
            ws.onopen = () => {
                if (disposed) {
                    ws.close();
                    return;
                }
                setConnected(true);
                if (hasOpenedOnce) {
                    void refreshLibrary();
                    void refreshSchedule();
                    void refreshQueueStatus();
                    void refreshActivity();
                    void refreshUnread();
                } else {
                    hasOpenedOnce = true;
                }
            };
            ws.onclose = (event: CloseEvent) => {
                if (disposed) {
                    return;
                }
                setConnected(false);
                if (event.code === 1008) {
                    // stale token (server restarted): refetch before retrying
                    resetBootToken();
                }
                retry = setTimeout(connect, 2500);
            };
            ws.onerror = () => {
                if (!disposed) {
                    ws.close();
                }
            };
            ws.onmessage = event => {
                if (disposed) {
                    return;
                }
                try {
                    const message = JSON.parse(event.data) as WsEvent;
                    switch (message.type) {
                        case 'library.updated':
                            if (message.entry.hidden) {
                                setLibrary(current => current.filter(entry => entry.id !== message.entry.id));
                                break;
                            }
                            // the event may be published without the cover decoration; keep the last known coverUrl
                            setLibrary(current =>
                                upsert(
                                    current,
                                    message.entry.coverUrl
                                        ? message.entry
                                        : { ...message.entry, coverUrl: current.find(entry => entry.id === message.entry.id)?.coverUrl }
                                )
                            );
                            break;
                        case 'queue.status':
                            setQueueStatus(message.status);
                            break;
                        case 'schedule.status':
                            setSchedule(message.status);
                            break;
                        case 'sources.updated':
                            invalidateSourcesCache();
                            setSourcesVersion(version => version + 1);
                            break;
                        case 'job.updated':
                        case 'job.removed':
                            for (const listener of jobEventListeners) {
                                listener(message);
                            }
                            break;
                        case 'log': {
                            // replayed frames (reconnect) carry ids the REST load already
                            // returned - skipping them keeps the unread counter honest
                            if (message.id !== undefined && seenLogIds.current.has(message.id)) {
                                break;
                            }
                            if (message.id !== undefined) {
                                rememberLogId(seenLogIds.current, message.id);
                            }
                            const isAfterSeen = !seenAtRef.current || !message.at || message.at > seenAtRef.current;
                            if ((message.level === 'warn' || message.level === 'error') && isAfterSeen && !activityVisibleRef.current) {
                                setUnreadErrors(current => current + 1);
                            }
                            setLogs(current =>
                                [{ ...message, id: message.id ?? --logSeq.current, category: message.category ?? 'system' }, ...current].slice(0, 300)
                            );
                            break;
                        }
                    }
                } catch {
                    /* non-JSON frame */
                }
            };
        };

        void connect();
        return () => {
            disposed = true;
            clearTimeout(retry);
            if (socket) {
                socket.onopen = null;
                socket.onclose = null;
                socket.onerror = null;
                socket.onmessage = null;
                socket.close();
                socket = null;
            }
        };
    }, [refreshLibrary, refreshSchedule, refreshQueueStatus, refreshActivity, refreshUnread]);

    return {
        connected,
        library,
        libraryLoaded,
        libraryError,
        queueStatus,
        schedule,
        logs,
        unreadErrors,
        sourcesVersion,
        markActivitySeen,
        refreshLibrary
    };
}

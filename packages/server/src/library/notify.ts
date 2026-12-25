/**
 * Lightweight webhook notifications.
 * Supports Discord webhooks (rich payload) and anything accepting a plain
 * text POST body (ntfy, gotify, custom endpoints). Delivery is opt-in per
 * event type (NotificationEventToggles) - by default only new chapters
 * notify, preserving the historical behavior.
 */
import type { NotificationEventToggles } from '@tanko/shared';
import { fetchGuarded } from '../util/net-guard.js';

export interface NotificationSettings {
    enabled: boolean;
    webhookUrl: string;
    events?: Partial<NotificationEventToggles>;
}

/** Event types that can trigger a webhook. */
export type NotificationEvent = keyof NotificationEventToggles;

/** Opt-in defaults: only new chapters notify. */
export const DEFAULT_EVENT_TOGGLES: NotificationEventToggles = { newChapters: true, outages: false, migrations: false, scans: false };

/** Merge notification settings over the defaults: nested `events` merge and
 *  boolean coercion - HTTP clients may send untyped values. */
export function mergeNotificationSettings(base: NotificationSettings, patch?: Partial<NotificationSettings>): NotificationSettings {
    const events = { ...DEFAULT_EVENT_TOGGLES, ...(base.events || {}), ...(patch?.events || {}) };
    for (const key of Object.keys(events) as Array<keyof NotificationEventToggles>) {
        events[key] = events[key] === true;
    }
    return { ...base, ...(patch || {}), events };
}
export function notificationEnabled(settings: NotificationSettings, event: NotificationEvent): boolean {
    return settings.enabled && !!settings.webhookUrl && (settings.events?.[event] ?? DEFAULT_EVENT_TOGGLES[event]);
}

const DISCORD_MAX_CONTENT = 2000;

export async function sendNotification(settings: NotificationSettings, title: string, body: string): Promise<boolean> {
    if (!settings.enabled || !settings.webhookUrl) {
        return false;
    }
    try {
        const isDiscord = /discord(app)?\.com\/api\/webhooks/i.test(settings.webhookUrl);
        let discordContent = `**${title}**\n${body}`;
        if (isDiscord && discordContent.length > DISCORD_MAX_CONTENT) {
            discordContent = `${discordContent.slice(0, DISCORD_MAX_CONTENT - 1)}…`;
        }
        const init: RequestInit = isDiscord
            ? {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ content: discordContent })
              }
            : {
                  method: 'POST',
                  headers: { 'Content-Type': 'text/plain; charset=utf-8', Title: title },
                  body: `${title}\n${body}`
              };
        // the webhook URL is user-configured: still route it through the
        // private-range guard so a mistyped or hostile URL cannot probe the LAN
        const response = await fetchGuarded(settings.webhookUrl, { ...init, signal: AbortSignal.timeout(15000) });
        await response.body?.cancel().catch(() => undefined);
        if (!response.ok) {
            console.warn(`[notify] webhook returned HTTP ${response.status}`);
        }
        return response.ok;
    } catch (error) {
        console.warn('[notify] webhook failed:', (error as Error).message);
        return false;
    }
}

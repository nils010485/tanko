/**
 * Scheduler notifications: the new-chapters webhook and the failover log
 * messages. Extracted from Scheduler, which delegates.
 */
import { type NotificationSettings, notificationEnabled, sendNotification } from '../library/notify.js';

type FailoverOutcome = 'migrated' | 'suggested' | 'none';

const OUTCOME_TEXT: Record<FailoverOutcome, { message: string; detail: string; download: string }> = {
    migrated: {
        message: 'migré automatiquement vers une autre source',
        detail: 'migré vers une nouvelle source',
        download: 'migré vers une autre source, reprise du téléchargement'
    },
    suggested: {
        message: 'migration de source suggérée (à confirmer)',
        detail: 'migration suggérée (à confirmer)',
        download: 'migration de source suggérée (à confirmer)'
    },
    none: {
        message: 'aucune source de rechange trouvée',
        detail: 'aucune source de rechange',
        download: 'aucune source de rechange trouvée'
    }
};

export function failoverMessage(title: string, outcome: FailoverOutcome): string {
    return `"${title}"${outcome === 'migrated' ? ' ' : ' : '}${OUTCOME_TEXT[outcome].message}`;
}

export function failoverDetail(outcome: FailoverOutcome): string {
    return OUTCOME_TEXT[outcome].detail;
}

export function failoverDownloadMessage(title: string, failures: number, outcome: FailoverOutcome): string {
    return `"${title}" : ${failures} téléchargements en échec - ${OUTCOME_TEXT[outcome].download}`;
}

/** Send the new-chapters webhook notification. */
export async function notifyNewChapters(notifications: NotificationSettings, newBySeries: Array<{ title: string; chapters: string[] }>): Promise<void> {
    if (!notificationEnabled(notifications, 'newChapters')) {
        return;
    }
    const body = newBySeries.map(item => `• ${item.title}: ${item.chapters.slice(0, 5).join(', ')}${item.chapters.length > 5 ? '…' : ''}`).join('\n');
    await sendNotification(notifications, 'New chapters available', body);
}

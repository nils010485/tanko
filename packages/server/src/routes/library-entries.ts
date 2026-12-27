import type { LibraryAlternativeDto, LibraryBulkAction, LibraryEntryDto, SourceAlternativesResponseDto } from '@tanko/shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { fetchTitleAliases } from '../library/anilist.js';
import type { AlternativeRow, LibraryStore } from '../library/store.js';
import type { LibraryRouteDeps } from './library.js';

/** Row → DTO of a recorded alternative provenance. */
function toAlternativeDto(row: AlternativeRow): LibraryAlternativeDto {
    return {
        id: row.id,
        entryId: row.entry_id,
        sourceId: row.source_id,
        sourceLabel: row.source_label,
        mangaId: row.manga_id,
        title: row.title,
        url: row.url,
        addedAt: row.added_at
    };
}

/** Load an entry or reply 404; undefined means the reply has already been sent. */
export function requireEntry(reply: FastifyReply, store: LibraryStore, entryId: number): LibraryEntryDto | undefined {
    const entry = store.getEntry(entryId);
    if (!entry) {
        reply.code(404).send({ error: 'Entry not found' });
    }
    return entry;
}

export function requireFailover(reply: FastifyReply): FastifyReply {
    return reply.code(501).send({ error: 'Failover non disponible' });
}

/** Migrating under running downloads would orphan their files and
 *  double-queue the requeued chapters - let the jobs settle first. */
export function assertNoRunningDownloads(reply: FastifyReply): FastifyReply {
    return reply.code(409).send({ error: 'Des téléchargements sont encore en cours pour cette série - réessayez quand ils sont terminés' });
}

/** Cooldown between two automatic AniList lookups for the same entry (the
 *  manual fetch button is never throttled). */
const ANILIST_RETRY_MS = 24 * 60 * 60 * 1000;
const anilistTriedAt = new Map<number, number>();

/** Actions accepted by POST /api/library/bulk (library selection mode). */
const BULK_ACTIONS: readonly LibraryBulkAction[] = ['pause', 'resume', 'hide', 'unhide', 'check', 'downloadNew', 'rematch', 'delete'];

export function registerLibraryEntriesRoutes(app: FastifyInstance, deps: LibraryRouteDeps): void {
    const { store, queue, events, failover, covers, jobs } = deps;
    const publishEntry = deps.publishEntry;

    /** Merge fetched alias names into the stored list (re-read first: a
     *  concurrent edit may have landed during the fetch). */
    const mergeAliases = (entryId: number, names: string[]): { fresh: string[]; merged: string[] } => {
        const fresh = store.getEntry(entryId)?.aliases ?? [];
        return { fresh, merged: store.setAliases(entryId, [...fresh, ...names]) };
    };

    /** Entries with their cached cover URL when the first-chapter cover cache is enabled. */
    const listDecorated = async (hidden?: boolean): Promise<LibraryEntryDto[]> => {
        const entries = await store.listEntries(hidden ? 'hidden' : 'visible');
        if (!covers?.isEnabled()) {
            return entries;
        }
        const covered = covers.coveredEntryIds();
        return entries.map(entry => (covered.has(entry.id) ? { ...entry, coverUrl: `/api/library/${entry.id}/cover` } : entry));
    };

    app.get('/api/library/discovery-links', async () => store.discoveryLinks());

    app.get<{ Querystring: { hidden?: string } }>('/api/library', async request =>
        listDecorated(request.query.hidden === '1' || request.query.hidden === 'true' ? true : undefined)
    );

    app.post<{
        Body: {
            sourceId: string;
            mangaId: string;
            title: string;
            url?: string;
            thumbnail?: string;
            autoDownload?: boolean;
            backlog?: 'ignore' | 'grab';
            force?: boolean;
        };
    }>('/api/library', async (request, reply) => {
        const body = request.body;
        if (!body?.sourceId || !body?.mangaId || typeof body.title !== 'string' || !body.title.trim()) {
            return reply.code(400).send({ error: 'Body must contain sourceId, mangaId and title' });
        }
        // duplicate guard: the same series already tracked under another
        // source (or another id on the same source) - refuse unless forced;
        // the dashboard surfaces the message so the user can decide
        const existing = store.findEntryByTitle(body.title);
        if (existing && body.force !== true) {
            return reply.code(409).send({
                error: `Série déjà suivie via ${existing.source_label} (#${existing.id})`,
                existingEntry: { id: existing.id, title: existing.title, sourceId: existing.source_id, sourceLabel: existing.source_label }
            });
        }
        // the exact provenance is already tracked: forcing would hit the
        // (source, manga) upsert and silently change nothing - there is no
        // "separate series" to create for one provenance
        const sameProvenance = store.findEntryByManga(body.sourceId, body.mangaId);
        if (sameProvenance) {
            return reply.code(409).send({
                error: `Cette série est déjà suivie via cette même source (#${sameProvenance.id})`,
                existingEntry: {
                    id: sameProvenance.id,
                    title: sameProvenance.title,
                    sourceId: sameProvenance.source_id,
                    sourceLabel: sameProvenance.source_label
                }
            });
        }
        try {
            const backlog = body.backlog === 'ignore' || body.backlog === 'grab' ? body.backlog : undefined;
            const result = await store.addEntry({ ...body, backlog });
            // explicit grab: queue the freshly snapshotted backlog right away;
            // a queueing failure must not fail the request - the entry exists
            let queued: number | undefined;
            if (backlog === 'grab') {
                try {
                    queued = store.enqueueNewChapters(result.entry.id, queue);
                } catch (error) {
                    console.warn(`[library] backlog grab failed for "${body.title}":`, (error as Error).message);
                    queued = 0;
                }
            }
            events.publish({ type: 'library.updated', entry: store.getEntry(result.entry.id) ?? result.entry });
            return reply.code(201).send({ ...result, queued });
        } catch (error) {
            return reply.code(400).send({ error: (error as Error).message });
        }
    });

    app.delete<{ Params: { entryId: string }; Querystring: { disk?: string } }>('/api/library/:entryId', async (request, reply) => {
        const { entryId } = request.params;
        const disk = request.query.disk === '1' || request.query.disk === 'true';
        const result = store.removeEntry(Number(entryId), { disk });
        if (!result.ok) {
            return reply.code(404).send({ error: 'Entry not found' });
        }
        return { ok: true, deletedPath: result.deletedPath ?? null };
    });

    // Disk sync: re-attach local files to their chapters (by number), then
    // list entries whose files disappeared from the library folder (dry-run).
    // Local Activity job + feed lines: a resync on a large library can block
    // for a while and must stay visible while it runs.
    let rescanRunning = false;
    app.post('/api/library/rescan', async (_request, reply) => {
        if (rescanRunning) {
            return reply.code(409).send({ error: 'Une resynchronisation disque est déjà en cours' });
        }
        rescanRunning = true;
        let cancelled = false;
        const handle = jobs.begin('library.rescan', 'Resynchronisation disque', 1, {
            onCancel: () => {
                cancelled = true;
            }
        });
        events.publishLog({
            level: 'info',
            category: 'scan',
            code: 'scan.rescan.started',
            message: 'Resynchronisation disque lancée : rattachement des fichiers locaux'
        });
        try {
            const resync = await store.resyncLocalFiles(() => cancelled);
            const dead = store.findDeadEntries();
            if (!cancelled) {
                handle?.update({ done: 1 });
            }
            events.publishLog({
                level: 'info',
                category: 'scan',
                code: cancelled ? 'scan.rescan.cancelled' : 'scan.rescan.finished',
                params: { attached: resync.attached, entries: resync.entries, checked: resync.checked, dead: dead.length },
                message: cancelled
                    ? `Resynchronisation annulée : ${resync.attached} chapitre(s) rattaché(s) sur ${resync.entries} série(s)`
                    : `Resynchronisation terminée : ${resync.attached} chapitre(s) rattaché(s) sur ${resync.entries} série(s), ${dead.length} série(s) sans fichiers`
            });
            return { dead, ...resync };
        } catch (error) {
            events.publishLog({
                level: 'error',
                category: 'scan',
                code: 'scan.rescan.failed',
                params: { error: (error as Error).message },
                message: `Resynchronisation échouée : ${(error as Error).message}`
            });
            throw error;
        } finally {
            rescanRunning = false;
            handle?.finish(cancelled);
        }
    });

    // Apply a rescan: drop the dead entries listed by a previous /rescan
    app.post<{ Body: { ids?: number[] } }>('/api/library/prune', async request => {
        const ids = Array.isArray(request.body?.ids) ? request.body.ids.filter(id => Number.isInteger(id)) : [];
        return { removed: store.pruneEntries(ids) };
    });

    app.get<{ Params: { entryId: string } }>('/api/library/:entryId/disk-path', async (request, reply) => {
        const { entryId } = request.params;
        if (!requireEntry(reply, store, Number(entryId))) {
            return reply;
        }
        return { path: store.seriesDirectory(Number(entryId)) };
    });

    app.patch<{ Params: { entryId: string }; Body: { autoDownload?: boolean; hidden?: boolean; paused?: boolean } }>(
        '/api/library/:entryId',
        async (request, reply) => {
            const { entryId } = request.params;
            const body = request.body;
            // every recognized boolean is applied (PATCH semantics: no field
            // is silently dropped when several ride along)
            if (typeof body?.autoDownload === 'boolean') {
                if (!store.setAutoDownload(Number(entryId), body.autoDownload)) {
                    return reply.code(404).send({ error: 'Entry not found' });
                }
            }
            if (typeof body?.hidden === 'boolean') {
                if (!store.setHidden(Number(entryId), body.hidden)) {
                    return reply.code(404).send({ error: 'Entry not found' });
                }
            }
            if (typeof body?.paused === 'boolean') {
                if (!store.setPaused(Number(entryId), body.paused)) {
                    return reply.code(404).send({ error: 'Entry not found' });
                }
            }
            if (typeof body?.autoDownload !== 'boolean' && typeof body?.hidden !== 'boolean' && typeof body?.paused !== 'boolean') {
                return reply.code(400).send({ error: 'Body must contain boolean "autoDownload", "hidden" or "paused"' });
            }
            return publishEntry(Number(entryId));
        }
    );

    // Bulk operations for the library selection mode: same actions as the
    // per-entry routes, applied sequentially; individual failures are counted
    // and never abort the run.
    app.post<{ Body: { ids?: number[]; action?: LibraryBulkAction; disk?: boolean } }>('/api/library/bulk', async (request, reply) => {
        const action = request.body?.action;
        const disk = request.body?.disk === true;
        const ids = Array.isArray(request.body?.ids) ? request.body.ids.filter(id => Number.isInteger(id)) : [];
        if (!action || !BULK_ACTIONS.includes(action)) {
            return reply.code(400).send({ error: `action must be one of: ${BULK_ACTIONS.join(', ')}` });
        }
        if (ids.length === 0) {
            return reply.code(400).send({ error: 'ids must be a non-empty array of integers' });
        }
        if (action === 'rematch' && !failover) {
            return requireFailover(reply);
        }
        const summary = { processed: 0, failed: 0, skipped: 0, newChapters: 0, queued: 0, deleted: 0 };
        for (const id of ids) {
            let outcome: 'ok' | 'skip' | 'fail' = 'fail';
            try {
                const entry = store.getEntry(id);
                if (!entry && action !== 'delete') {
                    summary.failed += 1; // vanished since the selection
                    continue;
                }
                switch (action) {
                    case 'pause':
                    case 'resume':
                        outcome = store.setPaused(id, action === 'pause') ? 'ok' : 'fail';
                        publishEntry(id);
                        break;
                    case 'hide':
                    case 'unhide':
                        outcome = store.setHidden(id, action === 'hide') ? 'ok' : 'fail';
                        publishEntry(id);
                        break;
                    case 'check': {
                        // unlike the single /check, no starved-source probe: a
                        // large selection would hammer every source at once
                        const { fresh } = await store.checkForNewChapters(id);
                        summary.newChapters += fresh.length;
                        outcome = 'ok';
                        publishEntry(id);
                        break;
                    }
                    case 'downloadNew': {
                        const queued = store.enqueueNewChapters(id, queue);
                        summary.queued += queued;
                        outcome = 'ok';
                        if (queued > 0) {
                            publishEntry(id);
                        }
                        break;
                    }
                    case 'rematch': {
                        if (!entry || !failover) {
                            break; // vanished or failover unavailable - failed
                        }
                        // skip: the next rematch run picks the entry up again
                        if (queue.hasPendingJobs(id) || !failover.tryBeginProbe(id)) {
                            outcome = 'skip';
                            break;
                        }
                        try {
                            await failover.maybeMigrate({ id, sourceId: entry.sourceId, title: entry.title });
                            outcome = 'ok';
                            publishEntry(id);
                        } finally {
                            failover.endProbe(id);
                        }
                        break;
                    }
                    case 'delete': {
                        const result = store.removeEntry(id, { disk });
                        outcome = result.ok ? 'ok' : 'fail';
                        summary.deleted += result.ok ? 1 : 0;
                        break;
                    }
                }
            } catch (error) {
                console.warn(`[library] bulk ${action} on entry ${id} failed:`, (error as Error).message);
                outcome = 'fail';
            }
            if (outcome === 'ok') {
                summary.processed += 1;
            } else if (outcome === 'skip') {
                summary.skipped += 1;
            } else {
                summary.failed += 1;
            }
        }
        events.publishLog({
            level: 'info',
            category: 'system',
            code: 'system.bulk',
            params: { action, processed: summary.processed, skipped: summary.skipped, failed: summary.failed },
            message: `Action groupée « ${action} » : ${summary.processed} traitée(s), ${summary.skipped} ignorée(s), ${summary.failed} échec(s)`
        });
        return summary;
    });

    // Manual source picker: same series on other sources with their chapter counts
    app.get<{ Params: { entryId: string } }>('/api/library/:entryId/alternatives', async (request, reply) => {
        if (!failover) {
            return requireFailover(reply);
        }
        const entry = requireEntry(reply, store, Number(request.params.entryId));
        if (!entry) {
            return reply;
        }
        try {
            const alternatives = await failover.listAlternatives({ id: entry.id, sourceId: entry.sourceId, title: entry.title });
            const payload: SourceAlternativesResponseDto = {
                current: { sourceId: entry.sourceId, sourceLabel: entry.sourceLabel, chapterCount: entry.chapterCount },
                alternatives
            };
            return payload;
        } catch (error) {
            return reply.code(502).send({ error: (error as Error).message });
        }
    });

    // Same picker with the AniList alias migration: the only variant allowed to write
    app.post<{ Params: { entryId: string } }>('/api/library/:entryId/alternatives', async (request, reply) => {
        if (!failover) {
            return requireFailover(reply);
        }
        const entry = requireEntry(reply, store, Number(request.params.entryId));
        if (!entry) {
            return reply;
        }
        try {
            let alternatives = await failover.listAlternatives({ id: entry.id, sourceId: entry.sourceId, title: entry.title });
            let autoAliases: string[] | undefined;
            if (alternatives.length === 0 && Date.now() - (anilistTriedAt.get(entry.id) ?? 0) > ANILIST_RETRY_MS) {
                try {
                    const names = await fetchTitleAliases(entry.title);
                    anilistTriedAt.set(entry.id, Date.now());
                    const { fresh, merged } = mergeAliases(entry.id, names);
                    if (merged.length > fresh.length) {
                        autoAliases = merged;
                        publishEntry(entry.id);
                        alternatives = await failover.listAlternatives({ id: entry.id, sourceId: entry.sourceId, title: entry.title });
                    }
                } catch {
                    // AniList being unreachable must not fail the picker
                }
            }
            const payload: SourceAlternativesResponseDto = {
                current: { sourceId: entry.sourceId, sourceLabel: entry.sourceLabel, chapterCount: entry.chapterCount },
                alternatives
            };
            return autoAliases ? { ...payload, autoAliases } : payload;
        } catch (error) {
            return reply.code(502).send({ error: (error as Error).message });
        }
    });

    // Alias titles the failover also searches (manual editor): replaces the list
    app.put<{ Params: { entryId: string }; Body: { aliases?: string[] } }>('/api/library/:entryId/aliases', async (request, reply) => {
        const entry = requireEntry(reply, store, Number(request.params.entryId));
        if (!entry) {
            return reply;
        }
        const aliases = request.body?.aliases;
        if (!Array.isArray(aliases) || aliases.some(alias => typeof alias !== 'string')) {
            return reply.code(400).send({ error: 'Body must contain an aliases string array' });
        }
        store.setAliases(entry.id, aliases);
        return { entry: publishEntry(entry.id) };
    });

    // Recorded alternative provenance of the same work (linked from the
    // duplicate guard): preferred failover candidates and manual migration targets
    app.get<{ Params: { entryId: string } }>('/api/library/:entryId/linked-sources', async (request, reply) => {
        const entry = requireEntry(reply, store, Number(request.params.entryId));
        if (!entry) {
            return reply;
        }
        return store.listAlternatives(entry.id).map(toAlternativeDto);
    });

    app.post<{ Params: { entryId: string }; Body: { sourceId?: string; mangaId?: string; title?: string; url?: string } }>(
        '/api/library/:entryId/linked-sources',
        async (request, reply) => {
            const entry = requireEntry(reply, store, Number(request.params.entryId));
            if (!entry) {
                return reply;
            }
            const body = request.body;
            if (!body?.sourceId || !body?.mangaId || !body?.title) {
                return reply.code(400).send({ error: 'Body must contain sourceId, mangaId and title' });
            }
            try {
                const alternative = await store.addAlternative(entry.id, { sourceId: body.sourceId, mangaId: body.mangaId, title: body.title, url: body.url });
                if (!alternative) {
                    return reply.code(404).send({ error: 'Entry not found' });
                }
                return reply.code(201).send({ alternative: toAlternativeDto(alternative) });
            } catch (error) {
                return reply.code(400).send({ error: (error as Error).message });
            }
        }
    );

    app.delete<{ Params: { entryId: string; alternativeId: string } }>('/api/library/:entryId/linked-sources/:alternativeId', async (request, reply) => {
        const entry = requireEntry(reply, store, Number(request.params.entryId));
        if (!entry) {
            return reply;
        }
        return { ok: store.removeAlternative(entry.id, Number(request.params.alternativeId)) };
    });

    // AniList lookup: merge the official + alternative titles into the aliases
    app.post<{ Params: { entryId: string } }>('/api/library/:entryId/aliases/fetch', async (request, reply) => {
        const entry = requireEntry(reply, store, Number(request.params.entryId));
        if (!entry) {
            return reply;
        }
        try {
            const names = await fetchTitleAliases(entry.title);
            const { fresh, merged } = mergeAliases(entry.id, names);
            const fetched = merged.filter(name => !fresh.includes(name));
            return { entry: publishEntry(entry.id), fetched };
        } catch (error) {
            return reply.code(502).send({ error: (error as Error).message });
        }
    });
}

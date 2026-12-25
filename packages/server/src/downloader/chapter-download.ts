/**
 * Chapter page download loop: every page to the output folder (or in-memory
 * zip), with cancel/pause checks, the chapter deadline, signed-URL refresh
 * recovery and the CBZ memory spill. Extracted from DownloadQueue so the
 * queue class only orchestrates (claim, schedule, persist).
 */

import fs from 'node:fs';
import path from 'node:path';
import type { SourceAdapter } from '@tanko/core';
import type JSZip from 'jszip';
import type { EventBus } from '../ws.js';
import { CBZ_MEMORY_GUARD_BYTES, StreamingCbzWriter, spillArchiveToDirectory } from './archive.js';
import { fetchPageWithRetries, getPageListWithRetries, PAGE_LIST_REFRESHES } from './pages.js';
import { type ChapterPaths, pageFileName } from './paths.js';
import type { JobRow } from './queue.js';
import type { DomainGate } from './rate-limiter.js';

/** Hard budget for one chapter's pages (excludes paused time). */
const CHAPTER_DEADLINE_MS = 20 * 60 * 1000;

/** Everything the loop needs from the queue - explicit, so the download
 *  logic stays testable and free of queue invariants. */
export interface ChapterDownloadContext {
    events: EventBus;
    gate: DomainGate;
    /** throws Error('cancelled') - the tested abort contract */
    checkCancel: (jobId: number) => void;
    signal?: AbortSignal;
    waitWhilePaused: (jobId: number) => Promise<void>;
    update: (jobId: number, patch: Partial<Pick<JobRow, 'status' | 'progress' | 'pages_total' | 'pages_done' | 'error' | 'path'>>) => void;
}

export async function downloadChapterPages(
    row: JobRow,
    pages: string[],
    source: SourceAdapter,
    paths: ChapterPaths,
    zip: StreamingCbzWriter | JSZip | undefined,
    ctx: ChapterDownloadContext
): Promise<{ mode: 'cbz' | 'img'; pageCount: number }> {
    const leadingZeroes = String(pages.length).length;
    const startedAt = Date.now();
    let pausedMs = 0;
    const streaming = zip instanceof StreamingCbzWriter ? zip : undefined;
    let archive: JSZip | undefined = zip instanceof StreamingCbzWriter ? undefined : zip;
    let archiveBytes = 0;
    let refreshesLeft = PAGE_LIST_REFRESHES;
    for (let index = 0; index < pages.length; index++) {
        ctx.checkCancel(row.id);
        const pauseStart = Date.now();
        await ctx.waitWhilePaused(row.id);
        pausedMs += Date.now() - pauseStart;
        ctx.checkCancel(row.id);
        if (Date.now() - startedAt - pausedMs > CHAPTER_DEADLINE_MS) {
            throw new Error(`chapter download timed out after ${Math.round(CHAPTER_DEADLINE_MS / 60000)}min (${index}/${pages.length} pages)`);
        }

        let page: { mime: string; data: Uint8Array };
        try {
            page = await fetchPageWithRetries(pages[index], source, ctx.gate, ctx.signal);
        } catch (error) {
            if ((error as Error)?.message === 'cancelled' || ctx.signal?.aborted) {
                throw new Error('cancelled');
            }
            // Signed image URLs (connector:// payloads carrying ?acc=…&expires=…)
            // go stale while the chapter downloads: the CDN then answers with a
            // tiny HTML error page that retrying the same URL can never fix.
            // Refresh the page list for a fresh set of URLs and retry once.
            if (refreshesLeft <= 0) {
                throw error;
            }
            refreshesLeft--;
            let fresh: string[];
            try {
                fresh = await getPageListWithRetries(source, row, () => ctx.checkCancel(row.id));
            } catch (refreshError) {
                if ((refreshError as Error)?.message === 'cancelled') {
                    throw refreshError;
                }
                throw new Error(`${(error as Error).message} (page-list refresh failed: ${(refreshError as Error).message})`);
            }
            if (index >= fresh.length) {
                throw error; // the chapter shrank server-side: don't guess a mapping
            }
            if (fresh.length !== pages.length) {
                ctx.update(row.id, { pages_total: fresh.length });
            }
            pages = fresh;
            page = await fetchPageWithRetries(pages[index], source, ctx.gate, ctx.signal);
        }
        const { mime, data } = page;
        const fileName = pageFileName(index + 1, mime, leadingZeroes);
        if (streaming) {
            await streaming.appendFile(fileName, data);
        } else {
            if (archive) {
                archiveBytes += data.length;
                if (archiveBytes > CBZ_MEMORY_GUARD_BYTES) {
                    await spillArchiveToDirectory(ctx.events, archive, paths, row.id);
                    archive = undefined;
                }
            }
            if (archive) {
                archive.file(fileName, data);
            } else {
                await fs.promises.writeFile(path.join(paths.directory, fileName), data);
            }
        }

        ctx.update(row.id, {
            pages_done: index + 1,
            progress: Math.round(((index + 1) / pages.length) * 100)
        });
    }
    return { mode: streaming || archive ? 'cbz' : 'img', pageCount: pages.length };
}

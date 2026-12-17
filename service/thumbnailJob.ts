import * as fs from 'node:fs/promises';
import { getMediaNeedingThumbnail } from '../repository/media';
import { getHydrusConnection } from '../repository/hydrus';
import { HydrusClientFactory } from './hydrusClient';
import { hydrusFileLoader } from './hydrusFilesService';
import { IDLE_STATUS, JobStatus } from './jobStatus';
import { ThumbnailError, ThumbnailService } from './thumbnailService';
import { THUMBNAIL_SIZE, THUMBNAIL_TYPES } from './thumbnailSettings';
import { UNHASHABLE } from './perceptualHashSettings';

/* The background job that makes thumbnails ahead of requests (specs/10-thumbnails). */
interface ThumbnailJob {
    /* Starts a pass over the mounted media, or asks the running one for another pass when it finishes. */
    trigger(): void;
    status(): JobStatus;
    /* Resolves when no pass is running or pending. For tests and shutdown. */
    whenIdle(): Promise<void>;
}

type ThumbnailJobOptions = {
    /* Called after each pass, with the number of thumbnails it needed to make. For tests. */
    onPassEnd?: (handled: number) => void,
    /*
     * Makes Hydrus clients, so the job also covers loaned images while a connection exists (specs/19-hydrus-mirror).
     * Without it the job covers local files only.
     */
    hydrusClientFactory?: HydrusClientFactory,
};

const PROGRESS_INTERVAL: number = 100;
/* How many thumbnail files are checked for at once. */
const STAT_BATCH_SIZE: number = 50;

/* Whether a file exists. Any error counts as missing, so the job just tries to make it. */
const exists = async (file: string): Promise<boolean> => {
    try {
        return (await fs.stat(file)).isFile();
    } catch {
        return false;
    }
}

/**
 * The background job that warms the thumbnail cache (specs/10-thumbnails). Each pass looks up the Media rows that could
 * have a thumbnail (mounted ones, and loaned images while a Hydrus connection exists: specs/19-hydrus-mirror), checks
 * which thumbnail files are missing (the file existing is the record, so deleting the cache folder rebuilds it), and
 * makes those through `thumbnails`, at background priority so requests jump ahead. A loaned image is downloaded whole
 * from Hydrus; one that can't be decoded is skipped until restart, so each pass doesn't download it again.
 * bin/www.ts triggers it when the perceptual hash job goes idle, and app.ts after a Hydrus sync. `db` may be the
 * connection or the promise for one.
 */
const createThumbnailJob = (db, thumbnails: ThumbnailService, { onPassEnd, hydrusClientFactory }: ThumbnailJobOptions = {}): ThumbnailJob => {
    let status: JobStatus = { ...IDLE_STATUS };
    let pending = false;
    let loop: Promise<void> | null = null;
    // loaned images that couldn't be decoded, by hash. In memory only: a restart tries them once more
    const undecodable = new Set<string>();

    /* Makes every missing thumbnail. Returns how many were missing. */
    const runPass = async (): Promise<number> => {
        const connection = await db;
        const hydrus = hydrusClientFactory ? await getHydrusConnection(connection) : undefined;
        const client = hydrus && hydrusClientFactory ? hydrusClientFactory(hydrus) : null;
        const rows = await getMediaNeedingThumbnail(connection, THUMBNAIL_TYPES, UNHASHABLE, { includeLoaned: client !== null });
        const wanted = rows
            .filter(row => row.source !== null || !undecodable.has(row.imageHash))
            .map(row => ({ hex: row.imageHash, source: row.source ?? hydrusFileLoader(client!, row.imageHash), loaned: row.source === null }));

        const missing: typeof wanted = [];
        for (let i = 0; i < wanted.length; i += STAT_BATCH_SIZE) {
            const batch = wanted.slice(i, i + STAT_BATCH_SIZE);
            const found = await Promise.all(batch.map(item => exists(thumbnails.pathFor(item.hex, THUMBNAIL_SIZE))));
            missing.push(...batch.filter((_, index) => !found[index]));
        }
        if (missing.length === 0) {
            status = { ...IDLE_STATUS };
            return 0;
        }
        status = { state: 'running', done: 0, total: missing.length };
        console.log(`Making ${missing.length} thumbnails`);

        // all at once: the service's limiter queues them, and a request for one of them shares its in-flight promise
        let failed = 0;
        await Promise.all(missing.map(async ({ hex, source, loaned }) => {
            try {
                await thumbnails.ensure(hex, THUMBNAIL_SIZE, source, 'background');
            } catch (err) {
                // 'removed': deleted during the pass (specs/17-media-deletion), so nothing to make and nothing failed
                if (!(err instanceof ThumbnailError && err.kind === 'removed')) {
                    failed++;
                    // read and decode failures are left for the next pass (a loaned image's decode failure, until
                    // restart); anything else is the cache folder
                    const kind = err instanceof ThumbnailError ? err.kind : 'write';
                    if (loaned && kind === 'decode') {
                        undecodable.add(hex);
                    }
                    console.warn(`Could not make a thumbnail for ${loaned ? `Hydrus file ${hex}` : source} (${kind}): ${err.message}`);
                }
            }
            status.done++;
            if (status.done % PROGRESS_INTERVAL === 0 || status.done === status.total) {
                console.log(`Made ${status.done}/${status.total} thumbnails (${failed} failed)`);
            }
        }));
        status = { ...status, state: 'idle' };
        return missing.length;
    };

    // The trigger, pending and loop handling below is the same as in createPerceptualHashJob. It's about 30 lines, so
    // it's copied instead of being pulled into a shared helper that would change a working job.
    const runLoop = async () => {
        do {
            pending = false;
            const handled = await runPass();
            onPassEnd?.(handled);
        } while (pending);
    };

    const trigger = () => {
        if (loop) {
            pending = true;
            return;
        }
        loop = runLoop()
            .catch(err => {
                console.error('Thumbnail job failed:', err);
                status = { ...status, state: 'failed' };
                pending = false;
            })
            .finally(() => {
                loop = null;
                // a trigger that arrived after the last pass checked `pending` still gets its pass
                if (pending) {
                    pending = false;
                    trigger();
                }
            });
    };

    return {
        trigger,
        status: () => ({ ...status }),
        whenIdle: async () => {
            while (loop) {
                await loop;
            }
        },
    };
}

export { createThumbnailJob, ThumbnailJob, ThumbnailJobOptions };

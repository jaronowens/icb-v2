import createError from 'http-errors';
import { HydrusConnection } from '../repository/hydrus';
import { HydrusClient } from './hydrusClient';
import { IDLE_STATUS, JobStatus } from './jobStatus';
import { runSync, newReport, SyncReport, SyncOptions } from './hydrusSync';

/*
 * What the job needs from outside (specs/19-hydrus-mirror). `thumbnails` removes the thumbnails of rows a sync prunes.
 * `onFinish` runs after a sync that wasn't a dry run and didn't fail: the app starts the thumbnail job, which makes
 * thumbnails for the new loaned images.
 */
type HydrusSyncJobOptions = {
    thumbnails?: { remove(hex: string): Promise<void>, allow(hex: string): void } | null;
    onFinish?: () => void;
};

/* The background Hydrus sync (specs/16-hydrus-integration). One runs at a time; only the last report is kept, in memory. */
interface HydrusSyncJob {
    /* Starts a sync and returns at once. Throws a 409 if one is already running. */
    start(client: HydrusClient, connection: HydrusConnection, options: SyncOptions): void;
    status(): JobStatus;
    /* The running sync's report so far, or the last one's. null before the first sync. */
    report(): SyncReport | null;
    /* Resolves when no sync is running. For tests and shutdown. */
    whenIdle(): Promise<void>;
}

/* `db` may be the connection or the promise for one. */
const createHydrusSyncJob = (db, { thumbnails = null, onFinish }: HydrusSyncJobOptions = {}): HydrusSyncJob => {
    let status: JobStatus = { ...IDLE_STATUS };
    let report: SyncReport | null = null;
    let running: Promise<void> | null = null;

    const start = (client: HydrusClient, connection: HydrusConnection, options: SyncOptions) => {
        if (running) {
            throw createError(409, 'A Hydrus sync is already running');
        }
        const current = newReport(options.dryRun);
        report = current;
        status = { state: 'running', done: 0, total: 0 };
        running = (async () => {
            try {
                await runSync(await db, client, connection, options, current, (done, total) => {
                    status = { state: 'running', done, total };
                }, {
                    // a pruned row isn't blacklisted: if its file comes back, its new row may make thumbnails again
                    pruned: async (hashes) => {
                        for (const hex of hashes) {
                            await thumbnails?.remove(hex);
                            thumbnails?.allow(hex);
                        }
                    },
                });
                current.state = 'done';
                status = { ...status, state: 'idle' };
                if (!options.dryRun) {
                    onFinish?.();
                }
            } catch (err) {
                console.error('Hydrus sync failed:', err);
                current.state = 'failed';
                current.error = (err as Error)?.message ?? String(err);
                status = { ...status, state: 'failed' };
            } finally {
                current.finishedAt = Date.now();
                running = null;
            }
        })();
    };

    return {
        start,
        status: () => ({ ...status }),
        report: () => report,
        whenIdle: async () => {
            while (running) {
                await running;
            }
        },
    };
}

export { createHydrusSyncJob, HydrusSyncJob, HydrusSyncJobOptions };

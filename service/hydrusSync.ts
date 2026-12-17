/*
 * Runs a Hydrus sync (specs/16-hydrus-integration, "Sync"). Each batch of media is one transaction: read Mimi and the
 * record, plan with hydrusPlanner, send Hydrus its writes, re-read what Hydrus stored, apply Mimi's changes and write
 * the record. A full sync also mirrors the connection's file domains (specs/19-hydrus-mirror): it lists their files
 * first, prunes rows that only mirrored Hydrus once their file has left, and ends by making rows for the new files. Every write in the app queues behind withTransaction, so an edit made during a sync waits for the batch
 * instead of being lost. A Hydrus error rolls the batch back and stops the sync; the record stays as it was, so the
 * next sync redoes the batch, and the rules do nothing where both sides already agree.
 */
import {
    HydrusConnection, HydrusRecord, Reaction, getHydrusRecords, writeHydrusRecord, getMediaForSync, getTagNamesByMedia,
} from '../repository/hydrus';
import { getUserMediaRows } from '../repository/userMedia';
import { HydrusClient, HydrusFileMetadata, HydrusService, SERVICE_TYPES, TagActions, isInLocalDomain, fileSighting, fileFacts } from './hydrusClient';
import { recordHydrusFiles } from '../repository/hydrusFiles';
import { getMediaByHashes, getPrunableMediaIDs, insertHydrusMedia } from '../repository/media';
import { getExistingMediaIDs } from '../repository/collections';
import { getBlacklistedHashes } from '../repository/deletedMedia';
import { purgeMediaRows } from './mediaDeletionService';
import { HYDRUS_FILETYPE_TERM } from '../util/fileTypes';
import { planItem, mimiForm, ratingFromHydrus, reactionFromHydrus, reactionToHydrus, FieldInput, Plan } from './hydrusPlanner';
import { setMediaTagsInTransaction } from './tagService';
import { writeUserMediaInTransaction } from './userMediaService';
import { withTransaction } from '../util/transaction';
import type { HydrusSyncTotals, HydrusSyncItem, HydrusSyncReport } from '../api-types/hydrus';

const BATCH_SIZE: number = 100;

type SyncOptions = { dryRun: boolean, mediaIDs?: number[] };

/* What a sync tells its caller about besides the report. `pruned` runs after each batch that pruned rows commits. */
type SyncHooks = { pruned?: (hashes: string[]) => Promise<void> };

/* What a sync reports (GET /hydrus/sync): wire types, in api-types/hydrus.ts. */
type SyncTotals = HydrusSyncTotals;
type SyncItem = HydrusSyncItem;
type SyncReport = HydrusSyncReport;

const emptyTotals = (): SyncTotals => ({
    checked: 0, linked: 0, mimiTagsAdded: 0, mimiTagsRemoved: 0, hydrusTagsAdded: 0, hydrusTagsRemoved: 0,
    mimiRatingsChanged: 0, hydrusRatingsChanged: 0, conflicts: 0, skippedItems: 0, created: 0, pruned: 0,
});

const newReport = (dryRun: boolean): SyncReport => ({
    dryRun, state: 'running', startedAt: Date.now(), finishedAt: null, totals: emptyTotals(), items: [], skippedTags: [], displayOnlyTags: 0,
});

type Context = {
    db;
    client: HydrusClient;
    connection: HydrusConnection;
    localFileDomains: Set<string>;
    // the file domains this sync mirrors (specs/19-hydrus-mirror); empty when mirroring is off, which also turns pruning off
    mirror: Set<string>;
    dryRun: boolean;
};

/* Whether Hydrus has this file in a local file domain (not only in the trash, and not deleted). */
const isLinked = isInLocalDomain;

/* Normalized display tags that aren't storage tags, across the synced services. */
const countDisplayOnly = (meta: HydrusFileMetadata, services: string[]): number => {
    const forms = (lists: (string[] | undefined)[]) => new Set(lists.flatMap(list => list ?? []).map(mimiForm).filter(name => name !== null));
    const stored = forms(services.map(key => meta.storageTags.get(key)));
    return [...forms(services.map(key => meta.displayTags.get(key)))].filter(name => !stored.has(name)).length;
}

/* Storage tags of the synced services, without the ones Mimi can't hold (they're never recorded). */
const recordableTags = (meta: HydrusFileMetadata, services: string[]): Map<string, string[]> =>
    new Map(services.map(key => [key, (meta.storageTags.get(key) ?? []).filter(tag => mimiForm(tag) !== null)]));

type BatchResult = { totals: SyncTotals, items: SyncItem[], skippedTags: SyncReport['skippedTags'], displayOnly: number, prunedHashes: string[] };

/* Whether a metadata read shows the file outside every mirrored domain: unknown to Hydrus, or in none of them. */
const outsideMirror = (meta: HydrusFileMetadata | undefined, mirror: Set<string>): boolean =>
    !meta?.known || !meta.currentFileServices.some(key => mirror.has(key));

/*
 * One batch, given its metadata: plans every item and, unless it's a dry run, applies the plans on both sides. Runs inside
 * the caller's transaction (or none, for a dry run) and never opens its own. Rows deleted since the batch was listed are
 * left out. Also records every row's HydrusFiles row and domains (specs/18-hydrus-loaned-media, specs/19-hydrus-mirror),
 * then prunes the rows that only mirrored Hydrus and whose file this read shows outside the mirror. Pruning comes last, so
 * anything Mimi still owed Hydrus for a row has gone to Hydrus first.
 * With `pullOnly`, a plan that would write anything to Hydrus throws instead, which rolls the caller's transaction back.
 * It's for rows the mirror has just made, which have nothing in Mimi to send, and it never prunes.
 */
const syncBatchInTransaction = async (
    ctx: Context, batch: { id: number, imageHash: string }[], metadata: Map<string, HydrusFileMetadata>,
    { pullOnly = false }: { pullOnly?: boolean } = {},
): Promise<BatchResult> => {
    const { db, client, connection } = ctx;
    const services = connection.tagServices;

    const work = async (): Promise<BatchResult> => {
        const totals = emptyTotals();
        const items: SyncItem[] = [];
        const skippedTags: SyncReport['skippedTags'] = [];
        let displayOnly = 0;

        // a row deleted (trashed in Mimi, say) after the sync listed it has nothing left to sync
        const alive = await getExistingMediaIDs(db, batch.map(row => row.id));
        batch = batch.filter(row => alive.has(row.id));
        const ids = batch.map(row => row.id);
        const records = await getHydrusRecords(db, ids);
        const mimiTags = await getTagNamesByMedia(db, ids);
        const userID = connection.userID;
        const userRows = userID === null ? new Map() : new Map((await getUserMediaRows(db, userID, ids)).map(row => [row.mediaID, row]));
        const { ratingService, reactionService } = connection;
        const ratingsSync = userID !== null && ratingService !== null;
        const reactionsSync = userID !== null && reactionService !== null;

        const planned: { row: { id: number, imageHash: string }, plan: Plan, record: HydrusRecord | undefined, item: SyncItem, ratingValid: boolean, reactionValid: boolean }[] = [];
        for (const row of batch) {
            totals.checked++;
            const meta = metadata.get(row.imageHash);
            const record = records.get(row.id);
            if (!meta || !isLinked(meta, ctx.localFileDomains)) {
                if (record) {
                    totals.skippedItems++;
                    items.push({ mediaID: row.id, hash: row.imageHash, skipped: 'the file is no longer in a Hydrus local file domain' });
                }
                continue;
            }
            totals.linked++;
            displayOnly += countDisplayOnly(meta, services);
            const item: SyncItem = { mediaID: row.id, hash: row.imageHash };
            const skips: string[] = [];

            let rating: FieldInput<number> | undefined;
            let ratingValid = false;
            if (ratingsSync) {
                const hydrus = ratingFromHydrus(meta.ratings[ratingService]);
                if (hydrus === undefined) {
                    skips.push(`Hydrus's rating ${JSON.stringify(meta.ratings[ratingService])} isn't a 0-5 rating`);
                } else {
                    ratingValid = true;
                    const matches = record && record.userID === userID && record.ratingService === ratingService;
                    rating = { mimi: userRows.get(row.id)?.rating ?? null, hydrus, ...(matches ? { recorded: { value: record.rating } } : {}) };
                }
            }
            let reaction: FieldInput<Reaction> | undefined;
            let reactionValid = false;
            if (reactionsSync) {
                const hydrus = reactionFromHydrus(meta.ratings[reactionService]);
                if (hydrus === undefined) {
                    skips.push(`Hydrus's like/dislike value ${JSON.stringify(meta.ratings[reactionService])} isn't one`);
                } else {
                    reactionValid = true;
                    const matches = record && record.userID === userID && record.reactionService === reactionService;
                    reaction = { mimi: userRows.get(row.id)?.reaction ?? null, hydrus, ...(matches ? { recorded: { value: record.reaction } } : {}) };
                }
            }

            const plan = planItem({
                mimiTags: mimiTags.get(row.id) ?? [],
                hydrusTags: new Map(services.map(key => [key, meta.storageTags.get(key) ?? []])),
                record: record ? { tagServices: record.tagServices, tags: record.tags } : null,
                pushTagService: connection.pushTagService,
                rating,
                reaction,
            });
            plan.skippedTags.forEach(skip => skippedTags.push({ mediaID: row.id, ...skip }));

            if (plan.mimiTagsAdded.length > 0 || plan.mimiTagsRemoved.length > 0) {
                item.mimi = { tagsAdded: plan.mimiTagsAdded, tagsRemoved: plan.mimiTagsRemoved };
            }
            if (Object.keys(plan.hydrusActions).length > 0) {
                item.hydrus = { tags: plan.hydrusActions };
            }
            for (const field of ['rating', 'reaction'] as const) {
                const fieldPlan = plan[field];
                // a field has a plan only when it had an input
                const input = (field === 'rating' ? rating : reaction)!;
                if (fieldPlan?.mimi) {
                    item.mimi ??= { tagsAdded: [], tagsRemoved: [] };
                    (item.mimi as any)[field] = { from: input.mimi, to: fieldPlan.mimi.value };
                    totals.mimiRatingsChanged++;
                }
                if (fieldPlan?.hydrus) {
                    item.hydrus ??= { tags: {} };
                    (item.hydrus as any)[field] = { from: input.hydrus, to: fieldPlan.hydrus.value };
                    totals.hydrusRatingsChanged++;
                }
            }
            const conflicts = [
                ...plan.tagConflicts.map(tag => `tag:${tag}`),
                ...(plan.rating?.conflict ? ['rating'] : []),
                ...(plan.reaction?.conflict ? ['reaction'] : []),
            ];
            if (conflicts.length > 0) {
                item.conflicts = conflicts;
            }
            if (skips.length > 0) {
                item.skipped = skips.join('; ');
            }
            totals.mimiTagsAdded += plan.mimiTagsAdded.length;
            totals.mimiTagsRemoved += plan.mimiTagsRemoved.length;
            for (const actions of Object.values(plan.hydrusActions)) {
                totals.hydrusTagsAdded += actions.add?.length ?? 0;
                totals.hydrusTagsRemoved += actions.delete?.length ?? 0;
            }
            totals.conflicts += conflicts.length;
            if (item.mimi || item.hydrus || item.conflicts || item.skipped) {
                items.push(item);
            }
            planned.push({ row, plan, record, item, ratingValid, reactionValid });
        }

        if (pullOnly) {
            const pushes = planned.filter(({ plan }) => Object.keys(plan.hydrusActions).length > 0 || plan.rating?.hydrus || plan.reaction?.hydrus);
            if (pushes.length > 0) {
                throw new Error(`A pull-only sync would write to Hydrus for media ${pushes.map(({ row }) => row.id).join(', ')}`);
            }
        }

        if (!ctx.dryRun) {
            const seenAt = Date.now();
            await recordHydrusFiles(db, batch.map(row => fileSighting(row.id, metadata.get(row.imageHash), ctx.localFileDomains, seenAt)));

            // Hydrus first: if it fails, the transaction rolls back and nothing in Mimi or the record changes
            const ratingGroups = new Map<string, { service: string, value: number | boolean | null, hashes: string[] }>();
            const group = (service: string, value: number | boolean | null, hash: string) => {
                const key = `${service}|${JSON.stringify(value)}`;
                const entry = ratingGroups.get(key) ?? { service, value, hashes: [] };
                entry.hashes.push(hash);
                ratingGroups.set(key, entry);
            };
            const written = new Set<string>();
            for (const { row, plan } of planned) {
                if (Object.keys(plan.hydrusActions).length > 0) {
                    await client.addTags(row.imageHash, plan.hydrusActions);
                    written.add(row.imageHash);
                }
                // a rating or reaction plan exists only when that field syncs, so its service is set
                if (plan.rating?.hydrus) {
                    group(ratingService!, plan.rating.hydrus.value, row.imageHash);
                }
                if (plan.reaction?.hydrus) {
                    group(reactionService!, reactionToHydrus(plan.reaction.hydrus.value), row.imageHash);
                }
            }
            for (const { service, value, hashes } of ratingGroups.values()) {
                await client.setRating(hashes, service, value);
            }
            // record what Hydrus actually stored: it cleans tags on the way in
            const fresh = new Map(written.size === 0 ? [] : (await client.getMetadata([...written])).map(meta => [meta.hash, meta]));

            const now = Date.now();
            for (const { row, plan, record, ratingValid, reactionValid } of planned) {
                if (plan.mimiTagsAdded.length > 0 || plan.mimiTagsRemoved.length > 0) {
                    await setMediaTagsInTransaction(db, row.id, plan.mimiTags);
                }
                const fields: { rating?: number | null, reaction?: Reaction | null } = {};
                if (plan.rating?.mimi) {
                    fields.rating = plan.rating.mimi.value;
                }
                if (plan.reaction?.mimi) {
                    fields.reaction = plan.reaction.mimi.value;
                }
                if (Object.keys(fields).length > 0) {
                    // Mimi only takes a rating or reaction when they sync, which needs a linked user
                    await writeUserMediaInTransaction(db, userID!, [{ mediaID: row.id, fields }], now);
                }
                const stored = fresh.get(row.imageHash);
                const next: HydrusRecord = {
                    mediaID: row.id,
                    userID,
                    tagServices: [...services],
                    // every planned row was linked, so it has metadata
                    tags: recordableTags(stored ?? metadata.get(row.imageHash)!, services),
                    // a value that couldn't be read this time keeps its old record
                    // a valid value had an input, so the plan has that field
                    ratingService: ratingValid ? ratingService : (ratingsSync ? record?.ratingService ?? null : null),
                    rating: ratingValid ? plan.rating!.final : (ratingsSync ? record?.rating ?? null : null),
                    reactionService: reactionValid ? reactionService : (reactionsSync ? record?.reactionService ?? null : null),
                    reaction: reactionValid ? plan.reaction!.final : (reactionsSync ? record?.reaction ?? null : null),
                    syncedAt: now,
                };
                await writeHydrusRecord(db, next);
            }
        }

        // pruning (specs/19-hydrus-mirror): checked inside the transaction, so data given to a row while the batch
        // waited for the lock keeps it. A dry run only counts
        const prunedHashes: string[] = [];
        if (!pullOnly && ctx.mirror.size > 0) {
            const outside = batch.filter(row => outsideMirror(metadata.get(row.imageHash), ctx.mirror));
            const prunable = await getPrunableMediaIDs(db, outside.map(row => row.id));
            totals.pruned += prunable.size;
            if (!ctx.dryRun && prunable.size > 0) {
                await purgeMediaRows(db, [...prunable]);
                prunedHashes.push(...outside.filter(row => prunable.has(row.id)).map(row => row.imageHash));
            }
        }
        return { totals, items, skippedTags, displayOnly, prunedHashes };
    };
    return work();
}

/* Adds a batch's result to the report. */
const addToReport = (report: SyncReport, result: BatchResult): void => {
    for (const [key, value] of Object.entries(result.totals)) {
        report.totals[key] += value;
    }
    report.items.push(...result.items);
    report.skippedTags.push(...result.skippedTags);
    report.displayOnlyTags += result.displayOnly;
}

/* Reads the metadata of `hashes`, by hash. */
const readMetadata = async (client: HydrusClient, hashes: string[]): Promise<Map<string, HydrusFileMetadata>> =>
    new Map((await client.getMetadata(hashes)).map(meta => [meta.hash, meta]));

/*
 * One batch: reads its metadata, then syncs it in one transaction (none for a dry run). Adds to `report` only once the
 * batch is done, and tells `hooks.pruned` which hashes it pruned once they're committed.
 */
const runBatch = async (ctx: Context, batch: { id: number, imageHash: string }[], report: SyncReport, hooks: SyncHooks): Promise<void> => {
    const metadata = await readMetadata(ctx.client, batch.map(row => row.imageHash));
    const work = () => syncBatchInTransaction(ctx, batch, metadata);
    const result = ctx.dryRun ? await work() : await withTransaction(ctx.db, work);
    addToReport(report, result);
    if (result.prunedHashes.length > 0) {
        await hooks.pruned?.(result.prunedHashes);
    }
}

/*
 * Step 1 of a full sync (specs/19-hydrus-mirror): the supported files in the mirrored domains that have no Media row and
 * aren't blacklisted, oldest import first, so the rows made for them get ids in import order. Each domain is one search;
 * the order comes from one more search on Hydrus's combined local file domains.
 */
const listNewMirrorHashes = async (ctx: Context, services: HydrusService[]): Promise<string[]> => {
    const tags = ['system:everything', HYDRUS_FILETYPE_TERM];
    const inMirror = new Set<string>();
    for (const key of ctx.mirror) {
        (await ctx.client.searchFiles({ tags, fileServiceKey: key, sort: 'imported' })).forEach(hash => inMirror.add(hash.toLowerCase()));
    }
    const combined = services.find(service => service.type === SERVICE_TYPES.combinedLocalFileDomains);
    // newest first from Hydrus, so reversed
    const ordered = combined
        ? (await ctx.client.searchFiles({ tags, fileServiceKey: combined.key, sort: 'imported' })).map(hash => hash.toLowerCase()).reverse()
        : [...inMirror].reverse();
    const hashes = [...new Set([...ordered.filter(hash => inMirror.has(hash)), ...inMirror])];
    const blacklisted = await getBlacklistedHashes(ctx.db, hashes);
    const existing = await getMediaByHashes(ctx.db, hashes);
    return hashes.filter(hash => !blacklisted.has(hash) && !existing.has(hash));
}

/*
 * Step 3 of a full sync: makes a loaned Media row for each of `hashes` and gives it its first sync, in one transaction
 * per batch, so no row is ever committed without the tags Hydrus has for it. The metadata is read first, outside it.
 * Inside it, a hash that has been blacklisted, or has gained a row since step 1, is skipped, and so is a file Hydrus no
 * longer has or can't describe. Only rows actually made count as `created`.
 */
const createMirroredRows = async (ctx: Context, hashes: string[]): Promise<BatchResult> => {
    const { db, client } = ctx;
    const metadata = await readMetadata(client, hashes);
    return withTransaction(db, async () => {
        const blacklisted = await getBlacklistedHashes(db, hashes);
        const existing = await getMediaByHashes(db, hashes);
        const created: { id: number, imageHash: string }[] = [];
        for (const hash of hashes) {
            const meta = metadata.get(hash);
            if (blacklisted.has(hash) || existing.has(hash) || !fileFacts(meta) || !isInLocalDomain(meta, ctx.localFileDomains)) {
                continue;
            }
            created.push({ id: await insertHydrusMedia(db, hash), imageHash: hash });
        }
        const seenAt = Date.now();
        await recordHydrusFiles(db, created.map(row => fileSighting(row.id, metadata.get(row.imageHash), ctx.localFileDomains, seenAt)));
        const result = await syncNewRowsInTransaction(db, client, ctx.connection, ctx.localFileDomains, created, metadata);
        result.totals.created = created.length;
        return result;
    });
}

/*
 * Checks that the connection's services still exist in Hydrus, given its service list. Returns the keys of Hydrus's
 * local file domains.
 */
const checkServices = (connection: HydrusConnection, services: HydrusService[]): Set<string> => {
    const byKey = new Map(services.map(service => [service.key, service]));
    for (const key of connection.tagServices) {
        if (byKey.get(key)?.type !== SERVICE_TYPES.localTagDomain) {
            throw new Error(`Tag service ${key} is no longer a local tag service in Hydrus: update the connection`);
        }
    }
    for (const key of [connection.ratingService, connection.reactionService]) {
        if (key !== null && !byKey.has(key)) {
            throw new Error(`Rating service ${key} no longer exists in Hydrus: update the connection`);
        }
    }
    // a mirrored domain that's gone would make its files look like they'd left, and prune them (specs/19-hydrus-mirror)
    for (const key of connection.mirrorDomains ?? []) {
        if (byKey.get(key)?.type !== SERVICE_TYPES.localFileDomain) {
            throw new Error(`Mirrored file domain ${key} is no longer a local file domain in Hydrus: update the connection`);
        }
    }
    return new Set(services.filter(service => service.type === SERVICE_TYPES.localFileDomain).map(service => service.key));
}

/* The local file domains the sync mirrors: the connection's list, or every one for null (specs/19-hydrus-mirror). */
const mirroredDomains = (connection: HydrusConnection, localFileDomains: Set<string>): Set<string> =>
    connection.mirrorDomains == null ? new Set(localFileDomains) : new Set(connection.mirrorDomains);

/**
 * Syncs every Media row, or the rows in `mediaIDs`, filling in `report` as batches finish. A full sync (no `mediaIDs`)
 * also mirrors the connection's file domains (specs/19-hydrus-mirror): it lists their new files first, syncs the rows
 * Mimi has (pruning as it goes), then makes rows for the new files. A dry run only counts those. Throws on the first
 * Hydrus error, leaving the batches before it done.
 */
const runSync = async (
    db, client: HydrusClient, connection: HydrusConnection, { dryRun, mediaIDs }: SyncOptions, report: SyncReport,
    onProgress: (done: number, total: number) => void = () => {}, hooks: SyncHooks = {},
): Promise<void> => {
    const services = await client.getServices();
    const localFileDomains = checkServices(connection, services);
    const ctx: Context = { db, client, connection, localFileDomains, mirror: mirroredDomains(connection, localFileDomains), dryRun };

    const newHashes = mediaIDs === undefined && ctx.mirror.size > 0 ? await listNewMirrorHashes(ctx, services) : [];
    const media = await getMediaForSync(db, mediaIDs);
    const total = media.length + newHashes.length;
    onProgress(0, total);
    for (let i = 0; i < media.length; i += BATCH_SIZE) {
        const batch = media.slice(i, i + BATCH_SIZE);
        await runBatch(ctx, batch, report, hooks);
        onProgress(Math.min(i + BATCH_SIZE, media.length), total);
    }
    if (dryRun) {
        report.totals.created += newHashes.length;
        onProgress(total, total);
        return;
    }
    for (let i = 0; i < newHashes.length; i += BATCH_SIZE) {
        addToReport(report, await createMirroredRows(ctx, newHashes.slice(i, i + BATCH_SIZE)));
        onProgress(media.length + Math.min(i + BATCH_SIZE, newHashes.length), total);
    }
}

/**
 * A first sync of Media rows the mirror has just made (createMirroredRows), inside the caller's transaction, with
 * metadata the caller already read. Pull-only: it throws rather than write to Hydrus, and it never prunes. Returns what a
 * sync report would have recorded for them.
 */
const syncNewRowsInTransaction = async (
    db, client: HydrusClient, connection: HydrusConnection, localFileDomains: Set<string>,
    rows: { id: number, imageHash: string }[], metadata: Map<string, HydrusFileMetadata>,
): Promise<BatchResult> => {
    const ctx: Context = { db, client, connection, localFileDomains, mirror: new Set(), dryRun: false };
    return syncBatchInTransaction(ctx, rows, metadata, { pullOnly: true });
}

export { syncNewRowsInTransaction, checkServices, mirroredDomains, runSync, newReport, SyncReport, SyncOptions, SyncHooks, SyncTotals, SyncItem, BATCH_SIZE };

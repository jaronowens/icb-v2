/*
 * Runs a Hydrus sync (specs/16-hydrus-integration, "Sync"). Each batch of media is one transaction: read Mimi and the
 * record, plan with hydrusPlanner, send Hydrus its writes, re-read what Hydrus stored, apply Mimi's changes and write
 * the record. Every write in the app queues behind withTransaction, so an edit made during a sync waits for the batch
 * instead of being lost. A Hydrus error rolls the batch back and stops the sync; the record stays as it was, so the
 * next sync redoes the batch, and the rules do nothing where both sides already agree.
 */
import {
    HydrusConnection, HydrusRecord, Reaction, getHydrusRecords, writeHydrusRecord, getMediaForSync, getTagNamesByMedia,
} from '../repository/hydrus';
import { getUserMediaRows } from '../repository/userMedia';
import { HydrusClient, HydrusFileMetadata, HydrusService, SERVICE_TYPES, TagActions, isInLocalDomain, fileFacts } from './hydrusClient';
import { refreshHydrusFiles } from '../repository/hydrusFiles';
import { planItem, mimiForm, ratingFromHydrus, reactionFromHydrus, reactionToHydrus, FieldInput, Plan } from './hydrusPlanner';
import { setMediaTagsInTransaction } from './tagService';
import { writeUserMediaInTransaction } from './userMediaService';
import { withTransaction } from '../util/transaction';

const BATCH_SIZE: number = 100;

type SyncOptions = { dryRun: boolean, mediaIDs?: number[] };

type SyncTotals = {
    checked: number;
    linked: number;
    mimiTagsAdded: number;
    mimiTagsRemoved: number;
    hydrusTagsAdded: number;
    hydrusTagsRemoved: number;
    mimiRatingsChanged: number; // rating and reaction values Mimi took from Hydrus
    hydrusRatingsChanged: number; // rating and reaction values Hydrus took from Mimi
    conflicts: number;
    skippedItems: number;
};

type ValueChange<T> = { from: T | null, to: T | null };

type SyncItem = {
    mediaID: number;
    hash: string;
    mimi?: { tagsAdded: string[], tagsRemoved: string[], rating?: ValueChange<number>, reaction?: ValueChange<Reaction> };
    hydrus?: { tags: Record<string, TagActions>, rating?: ValueChange<number>, reaction?: ValueChange<Reaction> };
    conflicts?: string[]; // "tag:<name>", "rating" or "reaction"
    skipped?: string; // why the item, or one of its values, wasn't synced
};

type SyncReport = {
    dryRun: boolean;
    state: 'running' | 'done' | 'failed';
    startedAt: number;
    finishedAt: number | null;
    error?: string;
    totals: SyncTotals;
    items: SyncItem[];
    skippedTags: { mediaID: number, serviceKey: string, tag: string }[];
    displayOnlyTags: number;
};

const emptyTotals = (): SyncTotals => ({
    checked: 0, linked: 0, mimiTagsAdded: 0, mimiTagsRemoved: 0, hydrusTagsAdded: 0, hydrusTagsRemoved: 0,
    mimiRatingsChanged: 0, hydrusRatingsChanged: 0, conflicts: 0, skippedItems: 0,
});

const newReport = (dryRun: boolean): SyncReport => ({
    dryRun, state: 'running', startedAt: Date.now(), finishedAt: null, totals: emptyTotals(), items: [], skippedTags: [], displayOnlyTags: 0,
});

type Context = {
    db;
    client: HydrusClient;
    connection: HydrusConnection;
    localFileDomains: Set<string>;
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

type BatchResult = { totals: SyncTotals, items: SyncItem[], skippedTags: SyncReport['skippedTags'], displayOnly: number };

/*
 * One batch, given its metadata: plans every item and, unless it's a dry run, applies the plans on both sides. Runs inside
 * the caller's transaction (or none, for a dry run) and never opens its own. Also refreshes the HydrusFiles rows the
 * batch's media already have (specs/18-hydrus-loaned-media).
 * With `pullOnly`, a plan that would write anything to Hydrus throws instead, which rolls the caller's transaction back.
 * Search uses it for rows it has just made, which have nothing in Mimi to send.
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

        const ids = batch.map(row => row.id);
        const records = await getHydrusRecords(db, ids);
        const mimiTags = await getTagNamesByMedia(db, ids);
        const userID = connection.userID;
        const userRows = userID === null ? new Map() : new Map((await getUserMediaRows(db, userID, ids)).map(row => [row.mediaID, row]));
        const ratingsSync = userID !== null && connection.ratingService !== null;
        const reactionsSync = userID !== null && connection.reactionService !== null;

        const planned: { row: { id: number, imageHash: string }, plan: Plan, record: HydrusRecord | undefined, item: SyncItem, ratingValid: boolean, reactionValid: boolean }[] = [];
        for (const row of batch) {
            totals.checked++;
            const meta = metadata.get(row.imageHash);
            const record = records.get(row.id);
            if (!isLinked(meta, ctx.localFileDomains)) {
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
                const hydrus = ratingFromHydrus(meta.ratings[connection.ratingService]);
                if (hydrus === undefined) {
                    skips.push(`Hydrus's rating ${JSON.stringify(meta.ratings[connection.ratingService])} isn't a 0-5 rating`);
                } else {
                    ratingValid = true;
                    const matches = record && record.userID === userID && record.ratingService === connection.ratingService;
                    rating = { mimi: userRows.get(row.id)?.rating ?? null, hydrus, ...(matches ? { recorded: { value: record.rating } } : {}) };
                }
            }
            let reaction: FieldInput<Reaction> | undefined;
            let reactionValid = false;
            if (reactionsSync) {
                const hydrus = reactionFromHydrus(meta.ratings[connection.reactionService]);
                if (hydrus === undefined) {
                    skips.push(`Hydrus's like/dislike value ${JSON.stringify(meta.ratings[connection.reactionService])} isn't one`);
                } else {
                    reactionValid = true;
                    const matches = record && record.userID === userID && record.reactionService === connection.reactionService;
                    reaction = { mimi: userRows.get(row.id)?.reaction ?? null, hydrus, ...(matches ? { recorded: { value: record.reaction } } : {}) };
                }
            }

            const plan = planItem({
                mimiTags: mimiTags.get(row.id),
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
                const input = field === 'rating' ? rating : reaction;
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
            await refreshHydrusFiles(db, batch.map(row => {
                const meta = metadata.get(row.imageHash);
                return { mediaID: row.id, facts: fileFacts(meta), inHydrus: isLinked(meta, ctx.localFileDomains), seenAt };
            }));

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
                if (plan.rating?.hydrus) {
                    group(connection.ratingService, plan.rating.hydrus.value, row.imageHash);
                }
                if (plan.reaction?.hydrus) {
                    group(connection.reactionService, reactionToHydrus(plan.reaction.hydrus.value), row.imageHash);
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
                    await writeUserMediaInTransaction(db, userID, [{ mediaID: row.id, fields }], now);
                }
                const stored = fresh.get(row.imageHash);
                const next: HydrusRecord = {
                    mediaID: row.id,
                    userID,
                    tagServices: [...services],
                    tags: stored ? recordableTags(stored, services) : recordableTags(metadata.get(row.imageHash), services),
                    // a value that couldn't be read this time keeps its old record
                    ratingService: ratingValid ? connection.ratingService : (ratingsSync ? record?.ratingService ?? null : null),
                    rating: ratingValid ? plan.rating.final : (ratingsSync ? record?.rating ?? null : null),
                    reactionService: reactionValid ? connection.reactionService : (reactionsSync ? record?.reactionService ?? null : null),
                    reaction: reactionValid ? plan.reaction.final : (reactionsSync ? record?.reaction ?? null : null),
                    syncedAt: now,
                };
                await writeHydrusRecord(db, next);
            }
        }
        return { totals, items, skippedTags, displayOnly };
    };
    return work();
}

/* One batch: reads its metadata, then syncs it in one transaction (none for a dry run). Adds to `report` only once the batch is done. */
const runBatch = async (ctx: Context, batch: { id: number, imageHash: string }[], report: SyncReport): Promise<void> => {
    const metadata = new Map((await ctx.client.getMetadata(batch.map(row => row.imageHash))).map(meta => [meta.hash, meta]));
    const work = () => syncBatchInTransaction(ctx, batch, metadata);
    const result = ctx.dryRun ? await work() : await withTransaction(ctx.db, work);
    for (const [key, value] of Object.entries(result.totals)) {
        report.totals[key] += value;
    }
    report.items.push(...result.items);
    report.skippedTags.push(...result.skippedTags);
    report.displayOnlyTags += result.displayOnly;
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
    return new Set(services.filter(service => service.type === SERVICE_TYPES.localFileDomain).map(service => service.key));
}

/**
 * Syncs every Media row, or the rows in `mediaIDs`, filling in `report` as batches finish. Throws on the first Hydrus
 * error, leaving the batches before it done.
 */
const runSync = async (
    db, client: HydrusClient, connection: HydrusConnection, { dryRun, mediaIDs }: SyncOptions, report: SyncReport,
    onProgress: (done: number, total: number) => void = () => {},
): Promise<void> => {
    const localFileDomains = checkServices(connection, await client.getServices());
    const ctx: Context = { db, client, connection, localFileDomains, dryRun };

    const media = await getMediaForSync(db, mediaIDs);
    onProgress(0, media.length);
    for (let i = 0; i < media.length; i += BATCH_SIZE) {
        const batch = media.slice(i, i + BATCH_SIZE);
        await runBatch(ctx, batch, report);
        onProgress(Math.min(i + BATCH_SIZE, media.length), media.length);
    }
}

/**
 * A first sync of Media rows a Hydrus search has just made (specs/18-hydrus-loaned-media, "Search"), inside the caller's
 * transaction, with metadata the caller already read. Pull-only: it throws rather than write to Hydrus. Returns what a
 * sync report would have recorded for them.
 */
const syncNewRowsInTransaction = async (
    db, client: HydrusClient, connection: HydrusConnection, localFileDomains: Set<string>,
    rows: { id: number, imageHash: string }[], metadata: Map<string, HydrusFileMetadata>,
): Promise<BatchResult> => {
    const ctx: Context = { db, client, connection, localFileDomains, dryRun: false };
    return syncBatchInTransaction(ctx, rows, metadata, { pullOnly: true });
}

export { syncNewRowsInTransaction, checkServices, runSync, newReport, SyncReport, SyncOptions, SyncTotals, SyncItem, BATCH_SIZE };

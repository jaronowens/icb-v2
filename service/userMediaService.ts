/*
 * A user's core data per media node: rating, reaction, views, chances and picks (specs/13-user-data, specs/14-chances).
 * Every function that acts for a user takes the caller, which the authenticate middleware puts on res.locals.user.
 */
import createError from 'http-errors';
import { CurrentUser } from '../entity/user';
import { Reaction, UserMediaChange, UserMediaData } from '../entity/userData';
import { getExistingMediaIDs } from '../repository/collections';
import { getUserMediaRows, upsertUserMedia, deleteUserMediaForMedia, deleteUserMediaForUser, UserMediaFields } from '../repository/userMedia';
import { deleteAppMediaDataForMedia, deleteAppMediaDataForUser, deleteUserAppsForUser, deleteAppDocumentsForUser } from '../repository/apps';
import { deleteSavedSearchesForUser } from '../repository/savedSearches';
import { deleteHydrusRecordForMedia, unlinkHydrusUser } from '../repository/hydrus';
import { onMediaDeleted, deleteRankDataForUser } from './rankService';
import { withTransaction } from '../util/transaction';

const MAX_BATCH = 5000;
const MAX_INC = 10000;
const MAX_REPORTED_BAD_ENTRIES = 20;
const MAX_REPORTED_BAD_IDS = 20;
const ENTRY_KEYS = ['mediaID', 'rating', 'reaction', 'inc'];
const INC_KEYS = ['views', 'chances', 'picks'];

/* What a media node reads as for a user with no row for it. */
const defaultData = (mediaID: number): UserMediaData => ({ mediaID, rating: null, reaction: null, views: 0, chances: 0, picks: 0 });

const toData = (row: { mediaID: number, rating: number | null, reaction: Reaction | null, views: number, chances: number, picks: number }): UserMediaData => ({
    mediaID: row.mediaID,
    rating: row.rating,
    reaction: row.reaction,
    views: row.views,
    chances: row.chances,
    picks: row.picks
});

/* The data for each of `mediaIDs`, in that order, with the defaults for media the user hasn't touched. */
const readInOrder = async (db, user: CurrentUser, mediaIDs: number[]): Promise<UserMediaData[]> => {
    const byID = new Map<number, UserMediaData>(
        (await getUserMediaRows(db, user.id, mediaIDs)).map(row => [row.mediaID, toData(row)])
    );
    return mediaIDs.map(id => byID.get(id) ?? defaultData(id));
}

/**
 * The caller's data for each of `ids`, in the order given. Media they haven't touched read as unrated, no reaction,
 * and 0 for every counter. Throws a 400 if an id names no Media row (mounted or not).
 */
const getUserMedia = async (db, user: CurrentUser, ids: number[]): Promise<UserMediaData[]> => {
    const existing = await getExistingMediaIDs(db, ids);
    const missing = ids.filter(id => !existing.has(id));
    if (missing.length > 0) {
        const shown = missing.slice(0, MAX_REPORTED_BAD_IDS).join(', ');
        throw createError(400, `ids contains media that doesn't exist: ${shown}${missing.length > MAX_REPORTED_BAD_IDS ? ', ...' : ''}`);
    }
    return readInOrder(db, user, ids);
}

type BadEntry = { index: number, mediaID: unknown, error: string };

/* One entry's problems, or its change fields if it is valid. */
const parseEntry = (entry: unknown, index: number): { mediaID: number, fields: UserMediaFields } | BadEntry => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        return { index, mediaID: null, error: 'must be an object' };
    }
    const raw = entry as Record<string, unknown>;
    const mediaID = raw.mediaID;
    const bad = (error: string): BadEntry => ({ index, mediaID: mediaID ?? null, error });

    for (const key of Object.keys(raw)) {
        if (!ENTRY_KEYS.includes(key)) {
            return bad(`unknown key "${key}"; allowed keys: ${ENTRY_KEYS.join(', ')}`);
        }
    }
    if (typeof mediaID !== 'number' || !Number.isSafeInteger(mediaID) || mediaID < 1) {
        return bad('mediaID must be a positive whole number');
    }

    const fields: UserMediaFields = {};
    if (raw.rating !== undefined) {
        if (raw.rating !== null && (typeof raw.rating !== 'number' || !Number.isInteger(raw.rating) || raw.rating < 0 || raw.rating > 5)) {
            return bad('rating must be a whole number from 0 to 5, or null');
        }
        fields.rating = raw.rating as number | null;
    }
    if (raw.reaction !== undefined) {
        if (raw.reaction !== null && raw.reaction !== 'like' && raw.reaction !== 'dislike') {
            return bad('reaction must be "like", "dislike" or null');
        }
        fields.reaction = raw.reaction as Reaction | null;
    }
    if (raw.inc !== undefined) {
        if (typeof raw.inc !== 'object' || raw.inc === null || Array.isArray(raw.inc)) {
            return bad('inc must be an object with views, chances and/or picks');
        }
        const inc = raw.inc as Record<string, unknown>;
        for (const [key, value] of Object.entries(inc)) {
            if (!INC_KEYS.includes(key)) {
                return bad(`unknown inc key "${key}"; allowed keys: ${INC_KEYS.join(', ')}`);
            }
            if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_INC) {
                return bad(`inc.${key} must be a whole number from 1 to ${MAX_INC.toLocaleString('en-US')}`);
            }
        }
        if (inc.views !== undefined) {
            fields.incViews = inc.views as number;
        }
        if (inc.chances !== undefined) {
            fields.incChances = inc.chances as number;
        }
        if (inc.picks !== undefined) {
            fields.incPicks = inc.picks as number;
        }
    }
    if (Object.keys(fields).length === 0) {
        return bad('nothing to change: give rating, reaction or inc');
    }
    return { mediaID, fields };
}

/* The 400 for a failed batch. The error handler in app.ts sends only the message, so the list goes in the text. */
const badEntriesError = (bad: BadEntry[]) => {
    const shown = bad.slice(0, MAX_REPORTED_BAD_ENTRIES);
    const more = bad.length > shown.length ? ` (${bad.length - shown.length} more not shown)` : '';
    const error = createError(400, `${bad.length} invalid ${bad.length === 1 ? 'entry' : 'entries'}, nothing was saved${more}: ${JSON.stringify(shown)}`);
    // for anything that handles the error before it is serialized
    (error as any).errors = shown;
    return error;
}

/**
 * PATCH /user/media: applies a batch of changes to the caller's data and returns the updated rows in batch order.
 *
 * Together with writeUserMediaInTransaction, this is the only code that writes UserMedia. Anything that has to react to
 * rating, reaction or counter changes goes in writeUserMediaInTransaction, not in a route. (The Hydrus sync reads
 * changes by comparing against its record instead, so it needs no hook here.)
 *
 * `body` is a bare JSON array of at most 5,000 entries, `{ mediaID, rating?, reaction?, inc?: { views?, chances?, picks? } }`.
 * A field that's left out is unchanged, and null clears rating or reaction. Every entry is checked before anything is
 * written, and the writes share one transaction, so a bad batch changes nothing. Throws a 400 for a bad batch.
 */
const applyUserMediaChanges = async (db, user: CurrentUser, body: unknown): Promise<UserMediaData[]> => {
    if (!Array.isArray(body)) {
        throw createError(400, 'The request body must be a JSON array of changes');
    }
    if (body.length > MAX_BATCH) {
        throw createError(400, `A batch can have at most ${MAX_BATCH} entries`);
    }

    const bad: BadEntry[] = [];
    const changes: { mediaID: number, fields: UserMediaFields }[] = [];
    const firstIndex = new Map<number, number>();
    body.forEach((entry, index) => {
        // duplicates are reported even when the first entry was itself bad
        const id = (entry as { mediaID?: unknown } | null)?.mediaID;
        if (typeof id === 'number' && firstIndex.has(id)) {
            bad.push({ index, mediaID: id, error: `mediaID appears more than once in the batch (first at index ${firstIndex.get(id)})` });
            return;
        }
        const parsed = parseEntry(entry, index);
        if (typeof id === 'number') {
            firstIndex.set(id, index);
        }
        if ('error' in parsed) {
            bad.push(parsed);
            return;
        }
        changes.push(parsed);
    });

    const existing = await getExistingMediaIDs(db, changes.map(change => change.mediaID));
    for (const change of changes) {
        if (!existing.has(change.mediaID)) {
            // every change's ID was recorded in the loop above
            bad.push({ index: firstIndex.get(change.mediaID)!, mediaID: change.mediaID, error: 'no media with this ID' });
        }
    }
    if (bad.length > 0) {
        throw badEntriesError(bad.sort((a, b) => a.index - b.index));
    }

    const now = Date.now();
    return withTransaction(db, async () => {
        await writeUserMediaInTransaction(db, user.id, changes, now);
        return readInOrder(db, user, changes.map(change => change.mediaID));
    });
}

/**
 * Writes checked changes for one user inside the caller's transaction. applyUserMediaChanges uses it, and so does the
 * Hydrus sync (service/hydrusSync.ts), whose rating and reaction values come from its own mapping. Every UserMedia
 * write goes through here.
 */
const writeUserMediaInTransaction = async (db, userID: number, changes: { mediaID: number, fields: UserMediaFields }[], now: number): Promise<void> => {
    for (const { mediaID, fields } of changes) {
        await upsertUserMedia(db, userID, mediaID, fields, now);
    }
}

/**
 * Removes every user's core and app data for a media node. purgeMediaRows (service/mediaDeletionService.ts) calls this
 * for each Media row it deletes, before the row itself: these tables have no ON DELETE action, so the foreign keys
 * would refuse the delete otherwise. Runs inside the caller's transaction (withTransaction calls don't nest), so the
 * Media row and its user data go together, alongside the collection cleanup.
 */
const deleteUserDataForMedia = async (db, mediaID: number): Promise<void> => {
    await deleteUserMediaForMedia(db, mediaID);
    await deleteAppMediaDataForMedia(db, mediaID);
    // the Hydrus sync record goes too; Hydrus itself isn't touched (specs/16-hydrus-integration)
    await deleteHydrusRecordForMedia(db, mediaID);
    // tag-ranking comparisons are kept, so history isn't rewritten; their users rebuild without them
    await onMediaDeleted(db, mediaID);
}

/**
 * Removes everything a user owns in the user-data tables: core data, installed apps, app data, documents, saved
 * searches and tag-ranking data. If they're the user linked to Hydrus, the link is cleared. Whoever deletes a user
 * (service/userService.ts has no such function yet) must call this for them. Collections belong to the collections
 * code, which has to clear its own rows. Runs inside the caller's transaction, like deleteUserDataForMedia.
 */
const deleteUserDataForUser = async (db, userID: number): Promise<void> => {
    await deleteUserMediaForUser(db, userID);
    await deleteAppMediaDataForUser(db, userID);
    await deleteUserAppsForUser(db, userID);
    await deleteAppDocumentsForUser(db, userID);
    await deleteSavedSearchesForUser(db, userID);
    await deleteRankDataForUser(db, userID);
    await unlinkHydrusUser(db, userID);
}

export { getUserMedia, applyUserMediaChanges, writeUserMediaInTransaction, deleteUserDataForMedia, deleteUserDataForUser, MAX_BATCH };

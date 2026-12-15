/*
 * Deleting media, the blacklist of deleted hashes, and restoring (specs/17-media-deletion).
 *
 * Deleting removes a Media row and everything that hangs off it, then puts its hash on the blacklist (DeletedMedia), so a
 * file still on disk gets a Local row but never a Media row again. Files on disk and Hydrus are never touched.
 * purgeMediaRows is the same cleanup without the blacklist, for merging near-match duplicates.
 */
import createError from 'http-errors';
import { getExistingMediaIDs, deleteCollectionLinksForMedia, clearCoversForMedia } from '../repository/collections';
import { getDeletionSnapshots, deleteMediaTagsForMedia, deleteMediaRows, getMediaByHash, insertMedia, mountMedia } from '../repository/media';
import { insertDeletedMedia, listDeletedMedia, deleteDeletedMedia } from '../repository/deletedMedia';
import { getLocalNodesByHash, linkLocalNodesByHash } from '../repository/local';
import { deleteUserDataForMedia } from './userMediaService';
import { withTransaction } from '../util/transaction';
import { absoluteURL } from '../util/requestURL';
import { parseHash } from '../util/queryParams';
import { parseBody } from '../util/body';

/* Most IDs one DELETE /media takes. */
const MAX_DELETE_BATCH: number = 500;
const MAX_REPORTED_BAD_IDS: number = 20;

/* The parts of the thumbnail service deleting and restoring use (see service/thumbnailService.ts). */
type ThumbnailCache = {
    remove(hex: string): Promise<void>;
    allow(hex: string): void;
};

type DeletedEntry = {
    imageHash: string,
    deletedAt: number,
    name: string | null,
    extension: string | null,
    tags: string[],
    files: { imageURL: string }[],
};

/**
 * Removes Media rows and every row that depends on them: collection links and covers, tag links, every user's data,
 * app data and the Hydrus record. Comparisons are kept (specs/15-tag-ranking), and their users are marked stale.
 * Local.mediaID becomes NULL through ON DELETE SET NULL. Doesn't blacklist anything: merges call this directly.
 * Runs inside the caller's transaction and never opens its own (withTransaction calls queue rather than nest).
 * Every ID must name a Media row; deleteMedia filters out the ones that don't.
 */
const purgeMediaRows = async (db, ids: number[], now: number = Date.now()): Promise<void> => {
    if (ids.length === 0) {
        return;
    }
    await deleteCollectionLinksForMedia(db, ids, now);
    await clearCoversForMedia(db, ids, now);
    await deleteMediaTagsForMedia(db, ids);
    for (const id of ids) {
        await deleteUserDataForMedia(db, id);
    }
    await deleteMediaRows(db, ids);
}

/**
 * Deletes media and blacklists their hashes, in one transaction. IDs with no Media row are skipped and returned in
 * `notFound`, in the order given; `deleted` keeps that order too. After the commit, each deleted row's thumbnails are
 * removed from the cache; a failure there is logged and doesn't fail the delete. `thumbnails` may be null (no cache).
 */
const deleteMedia = async (db, thumbnails: ThumbnailCache | null, ids: number[]): Promise<{ deleted: number[], notFound: number[] }> => {
    const unique = [...new Set(ids)];
    const { deleted, notFound, hashes } = await withTransaction(db, async () => {
        const existing = await getExistingMediaIDs(db, unique);
        const deleted = unique.filter(id => existing.has(id));
        const notFound = unique.filter(id => !existing.has(id));
        const snapshots = await getDeletionSnapshots(db, deleted);
        const now = Date.now();
        await purgeMediaRows(db, deleted, now);
        await insertDeletedMedia(db, snapshots.map(row => ({
            imageHash: row.imageHash,
            deletedAt: now,
            name: row.name,
            extension: row.extension,
            tags: row.tags,
        })));
        return { deleted, notFound, hashes: snapshots.map(row => row.imageHash) };
    });
    if (thumbnails) {
        for (const hash of hashes) {
            try {
                await thumbnails.remove(hash);
            } catch (err) {
                console.warn(`Could not delete the thumbnails for ${hash}: ${err.message}`);
            }
        }
    }
    return { deleted, notFound };
}

/**
 * The body of DELETE /media: `{ "media": number[] }`, 1 to MAX_DELETE_BATCH positive integers. Returns them without
 * duplicates, in the order given. Throws a 400 for anything else.
 */
const parseDeleteBody = (raw: unknown): number[] => {
    const body = parseBody(raw, ['media']);
    const media = body.media;
    if (!Array.isArray(media) || media.length === 0) {
        throw createError(400, 'media must be a non-empty array of media IDs');
    }
    if (media.length > MAX_DELETE_BATCH) {
        throw createError(400, `media can list at most ${MAX_DELETE_BATCH} IDs; got ${media.length}`);
    }
    const bad = media.filter(id => typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1);
    if (bad.length > 0) {
        const shown = bad.slice(0, MAX_REPORTED_BAD_IDS).map(id => JSON.stringify(id)).join(', ');
        throw createError(400, `media IDs must be positive integers; got ${shown}${bad.length > MAX_REPORTED_BAD_IDS ? ', ...' : ''}`);
    }
    return [...new Set(media as number[])];
}

/* The blacklist, newest first, each entry with its snapshot and the files with its hash still on disk. */
const listDeleted = async (db): Promise<DeletedEntry[]> => {
    const rows = await listDeletedMedia(db);
    const files = new Map<string, { imageURL: string }[]>();
    for (const file of await getLocalNodesByHash(db, rows.map(row => row.imageHash))) {
        if (!files.has(file.imageHash)) {
            files.set(file.imageHash, []);
        }
        files.get(file.imageHash).push({ imageURL: absoluteURL(file.imageURL) });
    }
    return rows.map(row => ({
        imageHash: row.imageHash,
        deletedAt: row.deletedAt,
        name: row.name,
        extension: row.extension,
        tags: JSON.parse(row.tags),
        files: files.get(row.imageHash) ?? [],
    }));
}

/**
 * Takes a hash off the blacklist. `rawHash` is 64 hex digits, any case, optionally prefixed with sha256: (a 400
 * otherwise). If files with that hash are on disk, a new mounted Media row is made for them, with no tags or user data,
 * and every one of them is linked to it. Returns its ID as `mediaID`, or null when no file has the hash (a row is made
 * when one appears). `created` says a row was made, so the caller can start the perceptual hash job.
 * Throws a 404 if the hash isn't on the blacklist.
 */
const restoreHash = async (db, thumbnails: ThumbnailCache | null, rawHash: string): Promise<{ imageHash: string, mediaID: number | null, created: boolean }> => {
    const imageHash = parseHash(rawHash);
    const result = await withTransaction(db, async () => {
        if (!(await deleteDeletedMedia(db, imageHash))) {
            throw createError(404, `${imageHash} is not on the deleted list`);
        }
        const files = await getLocalNodesByHash(db, [imageHash]);
        if (files.length === 0) {
            return { imageHash, mediaID: null, created: false };
        }
        // nothing makes a row for a blacklisted hash, but if something did, link the files to it rather than fail
        const existing = await getMediaByHash(db, imageHash);
        const mediaID = existing ? existing.id : await insertMedia(db, imageHash, files[0].id);
        await linkLocalNodesByHash(db, imageHash, mediaID);
        if (existing && !existing.isMounted) {
            await mountMedia(db, mediaID);
        }
        return { imageHash, mediaID, created: !existing };
    });
    thumbnails?.allow(imageHash);
    return result;
}

export { purgeMediaRows, deleteMedia, parseDeleteBody, listDeleted, restoreHash, MAX_DELETE_BATCH, ThumbnailCache, DeletedEntry };

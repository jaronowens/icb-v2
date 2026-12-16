/*
 * Collections (specs/12-collections; decisions are in specs/12-collections/implementation.md).
 * Every function takes the caller, which the authenticate middleware puts on res.locals.user.
 */
import createError from 'http-errors';
import { CollectionBase, CollectionDetail, CollectionSummary } from '../entity/collection';
import { MediaNode } from '../entity/mediaNode';
import { CurrentUser } from '../entity/user';
import {
    CollectionRow, getCollectionByID, getCollectionsForUser, insertCollection, updateCollectionRow, deleteCollectionRow,
    getMediaIDsForCollection, getMediaLinksForCollections, replaceCollectionMedia, deleteCollectionMedia,
    getExistingMediaIDs, getNextCollectionPosition, getCollectionNames, getCollectionIDsForUser, setCollectionPositions,
} from '../repository/collections';
import { getMediaPreviewRowsByIds } from '../repository/media';
import { parseBody } from '../util/body';
import { withTransaction } from '../util/transaction';
import { getMediaNodesByIds } from './mediaService';
import { resolveFile, isHydrusActive } from './fileSource';

const NAME_MAX_LENGTH = 128;
const DESCRIPTION_MAX_LENGTH = 2000;
const TAG_MAX_LENGTH = 64;
const MAX_TAGS = 20;
const MAX_MEDIA = 10000;
const MAX_REPORTED_BAD_IDS = 20;
const MAX_THUMBNAILS = 3;
const FIELDS = ['name', 'description', 'coverMediaID', 'tags', 'media', 'isPublic'];

/* The parts of a media node that thumbnails and covers need, so the list can build them from a lighter query. */
type ThumbnailSource = Pick<MediaNode, 'id' | 'imageURL' | 'previewURL'>;

/* Validators. Each returns the cleaned value, or throws a 400 that names the field. */

/* Trimmed, 1 to 128 code points, no control characters. Not unique: two collections may share a name. */
const parseName = (raw: unknown): string => {
    if (typeof raw !== 'string') {
        throw createError(400, 'name must be a string');
    }
    const name = raw.trim();
    const length = [...name].length;
    if (length < 1 || length > NAME_MAX_LENGTH) {
        throw createError(400, `name must be 1 to ${NAME_MAX_LENGTH} characters`);
    }
    if (/\p{Cc}/u.test(name)) {
        throw createError(400, 'name can\'t contain control characters');
    }
    return name;
}

/* Trimmed, at most 2,000 code points. null and "" both mean no description. */
const parseDescription = (raw: unknown): string | null => {
    if (raw === null) {
        return null;
    }
    if (typeof raw !== 'string') {
        throw createError(400, 'description must be a string or null');
    }
    const description = raw.trim();
    if ([...description].length > DESCRIPTION_MAX_LENGTH) {
        throw createError(400, `description can be at most ${DESCRIPTION_MAX_LENGTH} characters`);
    }
    return description === '' ? null : description;
}

/**
 * An array of free-text tags, unrelated to the Tags table. Each is trimmed, 1 to 64 code points, no control characters;
 * ones that are empty after trimming are dropped. Duplicates are removed ignoring case, keeping the first spelling and
 * the input order. Commas are fine because tags are stored as JSON.
 */
const parseTags = (raw: unknown): string[] => {
    if (!Array.isArray(raw)) {
        throw createError(400, 'tags must be an array of strings');
    }
    const seen = new Set<string>();
    const tags: string[] = [];
    for (const item of raw) {
        if (typeof item !== 'string') {
            throw createError(400, 'tags must be an array of strings');
        }
        const tag = item.trim();
        if (tag === '') {
            continue;
        }
        if ([...tag].length > TAG_MAX_LENGTH) {
            throw createError(400, `Each tag can be at most ${TAG_MAX_LENGTH} characters`);
        }
        if (/\p{Cc}/u.test(tag)) {
            throw createError(400, 'A tag can\'t contain control characters');
        }
        const key = tag.toLowerCase();
        if (!seen.has(key)) {
            seen.add(key);
            tags.push(tag);
        }
    }
    if (tags.length > MAX_TAGS) {
        throw createError(400, `A collection can have at most ${MAX_TAGS} tags`);
    }
    return tags;
}

/* A positive integer id, as a number: anything else (a string, 1.5, 0) is a 400 naming `field`. */
const parseID = (raw: unknown, field: string): number => {
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0) {
        throw createError(400, `${field} must be a positive integer`);
    }
    return raw;
}

/* The ordered list of Media IDs: positive integers, no repeats, at most 10,000. Whether they exist is checked later. */
const parseMediaIDs = (raw: unknown): number[] => {
    if (!Array.isArray(raw)) {
        throw createError(400, 'media must be an array of Media IDs');
    }
    if (raw.length > MAX_MEDIA) {
        throw createError(400, `A collection can have at most ${MAX_MEDIA} media`);
    }
    const ids = raw.map(id => parseID(id, 'media: each ID'));
    // a Set, not indexOf: a quadratic scan of 10,000 ids is 50 million comparisons
    const seen = new Set<number>();
    for (const id of ids) {
        if (seen.has(id)) {
            throw createError(400, `media lists Media ${id} more than once`);
        }
        seen.add(id);
    }
    return ids;
}

const parseCoverMediaID = (raw: unknown): number | null => raw === null ? null : parseID(raw, 'coverMediaID');

const parseIsPublic = (raw: unknown): boolean => {
    if (typeof raw !== 'boolean') {
        throw createError(400, 'isPublic must be true or false');
    }
    return raw;
}

/* ?thumbnails=true|false. Anything else, including other parameters, is a 400, like /media's query parsing. */
const parseThumbnailsQuery = (query: unknown): boolean => {
    const params = (query ?? {}) as Record<string, unknown>;
    for (const key of Object.keys(params)) {
        if (key !== 'thumbnails') {
            throw createError(400, `Unknown parameter: ${key}. Allowed: thumbnails`);
        }
    }
    if (params.thumbnails === undefined) {
        return false;
    }
    if (params.thumbnails !== 'true' && params.thumbnails !== 'false') {
        throw createError(400, 'thumbnails must be true or false');
    }
    return params.thumbnails === 'true';
}

/* "Collection <x>" for the lowest x >= 1 that isn't already a name, ignoring case. */
const pickDefaultName = (existingNames: string[]): string => {
    const taken = new Set(existingNames.map(name => name.toLowerCase()));
    let x = 1;
    while (taken.has(`Collection ${x}`.toLowerCase())) {
        x++;
    }
    return `Collection ${x}`;
}

/* True if the preview is a real thumbnail: GIFs, videos and unmounted media have none (their preview is the file or null). */
const hasThumbnail = (node: ThumbnailSource): node is ThumbnailSource & { previewURL: string } => node.previewURL !== null && node.previewURL !== node.imageURL;

/**
 * Up to three thumbnail URLs. The cover comes first if it has a real thumbnail; the rest are drawn at random, without
 * repeats, from the other media that have one. `random` returns [0, 1) and is injectable so tests can fix the draw.
 */
const selectThumbnails = (cover: ThumbnailSource | null, media: ThumbnailSource[], random: () => number = Math.random): string[] => {
    const urls: string[] = [];
    if (cover && hasThumbnail(cover)) {
        urls.push(cover.previewURL);
    }
    const pool = media.filter(hasThumbnail).filter(node => node.id !== cover?.id);
    // partial Fisher-Yates: each pick swaps a random remaining item to the front, so nothing repeats
    for (let i = 0; i < pool.length && urls.length < MAX_THUMBNAILS; i++) {
        const j = Math.min(pool.length - 1, i + Math.floor(random() * (pool.length - i)));
        [pool[i], pool[j]] = [pool[j], pool[i]];
        urls.push(pool[i].previewURL);
    }
    return urls;
}

/**
 * The collection if the caller may see it, else a 404 (a private collection of someone else's is never confirmed to
 * exist). With `forWrite`, someone else's public collection is a 403 instead: they can already see it.
 */
const findCollection = async (db, user: CurrentUser, id: number, forWrite: boolean): Promise<CollectionRow> => {
    const row = await getCollectionByID(db, id);
    if (!row || (row.userID !== user.id && !row.isPublic)) {
        throw createError(404, `Collection ${id} not found`);
    }
    if (forWrite && row.userID !== user.id) {
        throw createError(403, `Collection ${id} belongs to another user`);
    }
    return row;
}

/* Throws a 400 listing up to 20 of the IDs that name no Media row. Mounted or not, any Media row will do. */
const assertMediaExist = async (db, mediaIDs: number[]): Promise<void> => {
    const existing = await getExistingMediaIDs(db, mediaIDs);
    const missing = mediaIDs.filter(id => !existing.has(id));
    if (missing.length > 0) {
        const shown = missing.slice(0, MAX_REPORTED_BAD_IDS).join(', ');
        throw createError(400, `media contains IDs that don't exist: ${shown}${missing.length > MAX_REPORTED_BAD_IDS ? ', ...' : ''}`);
    }
}

const toBase = (row: CollectionRow, coverImage: string | null, mediaCount: number): CollectionBase => ({
    id: row.id,
    name: row.name,
    description: row.description,
    coverMediaID: row.coverMediaID,
    coverImage,
    tags: JSON.parse(row.tags),
    // SQLite stores booleans as 1/0; the API answers with a real boolean
    isPublic: !!row.isPublic,
    owner: { username: row.ownerUsername, displayName: row.ownerDisplayName },
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    mediaCount,
});

/* The full response for one collection, with its media as nodes in collection order. */
const buildDetail = async (db, row: CollectionRow, withThumbnails: boolean): Promise<CollectionDetail> => {
    const media = await getMediaNodesByIds(db, await getMediaIDsForCollection(db, row.id));
    const cover = media.find(node => node.id === row.coverMediaID) ?? null;
    const detail: CollectionDetail = { ...toBase(row, cover?.previewURL ?? null, media.length), media };
    if (withThumbnails) {
        detail.thumbnails = selectThumbnails(cover, media);
    }
    return detail;
}

/* The caller's own collections in their order. The media lookups are one query per chunk, not one per collection. */
const listCollections = async (db, user: CurrentUser, query: unknown): Promise<CollectionSummary[]> => {
    const withThumbnails = parseThumbnailsQuery(query);
    const rows = await getCollectionsForUser(db, user.id);
    const links = await getMediaLinksForCollections(db, rows.map(row => row.id));
    const mediaIDsByCollection = new Map<number, number[]>();
    for (const { collectionID, mediaID } of links) {
        const ids = mediaIDsByCollection.get(collectionID);
        if (ids) {
            ids.push(mediaID);
        } else {
            mediaIDsByCollection.set(collectionID, [mediaID]);
        }
    }
    // covers always need a preview; thumbnails need one for every media in the collections
    const neededIDs = withThumbnails
        ? [...new Set(links.map(link => link.mediaID))]
        : [...new Set(rows.map(row => row.coverMediaID).filter(id => id !== null))];
    const hydrusActive = await isHydrusActive(db);
    const sources = new Map<number, ThumbnailSource>(
        (await getMediaPreviewRowsByIds(db, neededIDs)).map(row => {
            // the file-source rule, as for nodes: media with no file anywhere have no preview
            const { imageURL, previewURL } = resolveFile(row, hydrusActive);
            return [row.id, { id: row.id, imageURL, previewURL }];
        })
    );
    return rows.map(row => {
        const mediaIDs = mediaIDsByCollection.get(row.id) ?? [];
        const cover = (row.coverMediaID !== null ? sources.get(row.coverMediaID) : undefined) ?? null;
        const summary: CollectionSummary = { ...toBase(row, cover?.previewURL ?? null, mediaIDs.length), mediaIDs };
        if (withThumbnails) {
            const media = mediaIDs.map(id => sources.get(id)).filter(source => source !== undefined);
            summary.thumbnails = selectThumbnails(cover, media);
        }
        return summary;
    });
}

/* One collection the caller may see: their own, or someone else's public one. */
const getCollection = async (db, user: CurrentUser, id: number, query: unknown): Promise<CollectionDetail> => {
    const withThumbnails = parseThumbnailsQuery(query);
    return buildDetail(db, await findCollection(db, user, id, false), withThumbnails);
}

/* Creates a collection at the end of the caller's list. Private, with a default name, unless the body says otherwise. */
const createCollection = async (db, user: CurrentUser, body: unknown): Promise<CollectionDetail> => {
    // no body at all is a blank collection
    const fields = parseBody(body ?? {}, FIELDS);
    const name = fields.name === undefined ? undefined : parseName(fields.name);
    const description = fields.description === undefined ? null : parseDescription(fields.description);
    const mediaIDs = fields.media === undefined ? [] : parseMediaIDs(fields.media);
    const coverMediaID = fields.coverMediaID === undefined ? null : parseCoverMediaID(fields.coverMediaID);
    const tags = fields.tags === undefined ? [] : parseTags(fields.tags);
    const isPublic = fields.isPublic === undefined ? false : parseIsPublic(fields.isPublic);
    if (coverMediaID !== null && !mediaIDs.includes(coverMediaID)) {
        throw createError(400, `coverMediaID ${coverMediaID} must be one of the collection's media`);
    }
    const id = await withTransaction(db, async () => {
        await assertMediaExist(db, mediaIDs);
        // picked inside the lock, so two blank creates at once can't both take "Collection 1"
        const collectionID = await insertCollection(db, {
            userID: user.id,
            name: name ?? pickDefaultName(await getCollectionNames(db, user.id)),
            description,
            coverMediaID,
            tags: JSON.stringify(tags),
            isPublic,
            position: await getNextCollectionPosition(db, user.id),
            now: Date.now(),
        });
        await replaceCollectionMedia(db, collectionID, mediaIDs);
        return collectionID;
    });
    // just written above
    return buildDetail(db, (await getCollectionByID(db, id))!, false);
}

/**
 * Changes the fields present in the body and leaves the rest. `media` replaces the whole ordered list and `tags` all the
 * tags. If the new list drops the cover's media and the body doesn't set a cover, the cover is cleared.
 */
const updateCollection = async (db, user: CurrentUser, id: number, body: unknown): Promise<CollectionDetail> => {
    const fields = parseBody(body, FIELDS);
    if (Object.keys(fields).length === 0) {
        throw createError(400, `Provide at least one of: ${FIELDS.join(', ')}`);
    }
    const name = fields.name === undefined ? undefined : parseName(fields.name);
    const description = fields.description === undefined ? undefined : parseDescription(fields.description);
    const mediaIDs = fields.media === undefined ? undefined : parseMediaIDs(fields.media);
    const requestedCover = fields.coverMediaID === undefined ? undefined : parseCoverMediaID(fields.coverMediaID);
    const tags = fields.tags === undefined ? undefined : parseTags(fields.tags);
    const isPublic = fields.isPublic === undefined ? undefined : parseIsPublic(fields.isPublic);
    await withTransaction(db, async () => {
        const row = await findCollection(db, user, id, true);
        if (mediaIDs !== undefined) {
            await assertMediaExist(db, mediaIDs);
        }
        const finalMediaIDs = mediaIDs ?? await getMediaIDsForCollection(db, id);
        let coverMediaID = requestedCover === undefined ? row.coverMediaID : requestedCover;
        if (coverMediaID !== null && !finalMediaIDs.includes(coverMediaID)) {
            if (requestedCover !== undefined) {
                throw createError(400, `coverMediaID ${coverMediaID} must be one of the collection's media`);
            }
            coverMediaID = null;
        }
        if (mediaIDs !== undefined) {
            await replaceCollectionMedia(db, id, mediaIDs);
        }
        await updateCollectionRow(db, id, {
            name,
            description,
            coverMediaID,
            tags: tags === undefined ? undefined : JSON.stringify(tags),
            isPublic,
            // always moves forward, so two edits in the same millisecond still change it
            updatedAt: Math.max(Date.now(), row.updatedAt + 1),
        });
    });
    // just written above
    return buildDetail(db, (await getCollectionByID(db, id))!, false);
}

/* Sets the order of the caller's list. `order` must be exactly their collection IDs, each once. */
const reorderCollections = async (db, user: CurrentUser, body: unknown): Promise<void> => {
    const fields = parseBody(body, ['order']);
    if (!Array.isArray(fields.order)) {
        throw createError(400, 'order must be an array of collection IDs');
    }
    const order = fields.order.map(id => parseID(id, 'order: each ID'));
    await withTransaction(db, async () => {
        const owned = await getCollectionIDsForUser(db, user.id);
        const ownedSet = new Set(owned);
        if (new Set(order).size !== order.length) {
            throw createError(400, 'order lists a collection more than once');
        }
        const unknown = order.filter(id => !ownedSet.has(id));
        if (unknown.length > 0) {
            throw createError(400, `order contains IDs that aren't your collections: ${unknown.slice(0, MAX_REPORTED_BAD_IDS).join(', ')}`);
        }
        if (order.length !== owned.length) {
            throw createError(400, 'order must include every one of your collections');
        }
        await setCollectionPositions(db, order);
    });
}

/* Deletes a collection and its media links. Others' collections: 403 if public, 404 if private. */
const deleteCollection = async (db, user: CurrentUser, id: number): Promise<void> => {
    await withTransaction(db, async () => {
        await findCollection(db, user, id, true);
        await deleteCollectionMedia(db, id);
        await deleteCollectionRow(db, id);
    });
}

export {
    listCollections,
    getCollection,
    createCollection,
    updateCollection,
    reorderCollections,
    deleteCollection,
    pickDefaultName,
    parseName,
    parseDescription,
    parseID,
    parseTags,
    selectThumbnails,
};

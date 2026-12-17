import * as path from 'node:path';
import { stat } from 'node:fs/promises';
import createError from 'http-errors';
import { MediaNode, MediaFile, MediaDetail, MediaPage, UnmountedMediaNode } from "../entity/mediaNode";
import { localFileNode } from "../entity/localFileNode";
import { getMedia, countMedia, getMediaById, getMediaRowsByIds, getUnmountedMedia, countUnmountedMedia, getMediaByHash, insertMedia, mountMedia } from "../repository/media";
import { insertLocalNodes, getLocalNodesForMedia, getLocalNodeBySource, linkLocalNode } from "../repository/local";
import { getHydrusSyncedAt } from "../repository/hydrus";
import { getHydrusFilesForMedia } from "../repository/hydrusFiles";
import { initializeLocalNode } from "./localFileService";
import { inspectFile } from "./fileCheck";
import { isValidFile, getFileExtension } from "../util/fileTypes";
import { absoluteURL } from "../util/requestURL";
import { hashLocalNodes } from "./hashService";
import { withTransaction } from "../util/transaction";
import { parseJsonStringArray, parseMediaSearch, INCLUDE_PARAMS, DEFAULT_COUNT } from "../util/queryParams";
import { setMediaTags } from "./tagService";
import { Directory } from "./startupService";
import { previewURL } from "./thumbnailSettings";
import { resolveFile, isHydrusActive } from "./fileSource";
import { getUserMedia } from "./userMediaService";
import { getAppMediaDataForApps } from "../repository/apps";
import { isBlacklisted } from "../repository/deletedMedia";
import { CurrentUser } from "../entity/user";
import { ensureFresh } from "./rankService";
import { getRankScores } from "../repository/rank";

/*
 * A row from the media repository as a media node, with its file from wherever the file-source rule says
 * (service/fileSource.ts): a local file, Hydrus when `hydrusActive`, or nothing, when every file field is null. Keeps
 * the key order GET /media has always had, with fileSource last.
 */
const toNode = (row, hydrusActive: boolean): MediaNode => {
    const file = resolveFile(row, hydrusActive);
    return {
        id: row.id,
        name: file.name,
        width: file.width,
        height: file.height,
        extension: file.extension,
        isVideo: file.isVideo,
        source: file.source,
        tags: JSON.parse(row.tags),
        imageURL: file.imageURL,
        imageHash: row.imageHash,
        previewURL: file.previewURL,
        fileSource: file.fileSource,
    };
}

/**
 * Adds `apps` to each of `nodes` for include `apps=`: the caller's AppMediaData in one bulk query (chunked by media ID),
 * not one per node. For a listed set every listed app appears, as {} where the node has no data; for '*' only the
 * apps that have data for the node appear.
 */
const attachApps = async (db, user: CurrentUser, nodes: { id: number, apps?: Record<string, unknown> }[], apps: string[] | '*'): Promise<void> => {
    const rows = await getAppMediaDataForApps(db, user.id, apps === '*' ? null : apps, nodes.map(node => node.id));
    const byMedia = new Map<number, Record<string, unknown>>();
    for (const node of nodes) {
        const entry: Record<string, unknown> = {};
        if (apps !== '*') {
            apps.forEach(appID => { entry[appID] = {}; });
        }
        byMedia.set(node.id, entry);
    }
    for (const row of rows) {
        // rows are only for these nodes, each in the map from the loop above
        byMedia.get(row.mediaID)![row.appID] = JSON.parse(row.data);
    }
    for (const node of nodes) {
        node.apps = byMedia.get(node.id);
    }
}

/* One page of a list (specs/19-hydrus-mirror). */
type Page<T> = MediaPage<T>;

/**
 * GET /media: the media with a file (local, or loaned from Hydrus while a connection exists; specs/19-hydrus-mirror)
 * matching the query parameters in `rawQuery` (see parseMediaSearch), in the order of `sort` (id by default), as one page:
 * `count` items (100 by default) from `offset`, with `total` counting every match. `include=user` adds the caller's
 * rating, reaction, views, chances and picks to each node, `include=rank` their rank score, and `apps=` their app data.
 * `sort=rank` and `include=rank` first rebuild the caller's tag affinities if they're stale. Throws a 400 for a malformed
 * query, and a 404 for a hash that no Media row with a file has. A hash that exists but is ruled out by another filter
 * gives no items. Never calls Hydrus.
 */
const searchMediaNodes = async (db, user: CurrentUser, rawQuery: Record<string, unknown>): Promise<Page<MediaNode>> => {
    const { search, includes, offset } = parseMediaSearch(rawQuery, { allowIncludes: true });
    search.count ??= DEFAULT_COUNT;
    if (includes.rank || search.sort === 'rank') {
        await ensureFresh(db, user);
    }
    const hydrusActive = await isHydrusActive(db);
    const options = { userID: user.id, withUserColumns: includes.user, withRank: includes.rank, hydrusActive, offset };
    const rows = await getMedia(db, search, options);
    const total = rows.length < search.count && (rows.length > 0 || offset === 0)
        ? offset + rows.length
        : await countMedia(db, search, options);
    if (search.hash !== undefined && total === 0 && !(await hasFile(db, search.hash, hydrusActive))) {
        throw createError(404, `No media with a file has hash ${search.hash}`);
    }
    const nodes = rows.map(row => {
        const node = toNode(row, hydrusActive);
        if (includes.user) {
            node.user = { rating: row.userRating, reaction: row.userReaction, views: row.userViews, chances: row.userChances,
                picks: row.userPicks };
        }
        if (includes.rank) {
            node.rankScore = row.rankScore;
        }
        return node;
    });
    if (includes.apps !== null) {
        await attachApps(db, user, nodes, includes.apps);
    }
    return { total, items: nodes };
}

/* Whether the Media row with `hash` has a file under the file-source rule: mounted, or in Hydrus with a connection. */
const hasFile = async (db, hash: string, hydrusActive: boolean): Promise<boolean> => {
    const media = await getMediaByHash(db, hash);
    if (!media) {
        return false;
    }
    if (media.isMounted) {
        return true;
    }
    return hydrusActive && (await getHydrusFilesForMedia(db, [media.id])).get(media.id)?.inHydrus === true;
}

/**
 * The nodes for `ids`, in the order given, each with its file from the file-source rule. An id with no Media row is
 * skipped. One lookup per chunk of ids, so collections of any size stay cheap.
 */
const getMediaNodesByIds = async (db, ids: number[]): Promise<MediaNode[]> => {
    const rows = await getMediaRowsByIds(db, ids);
    const hydrusActive = await isHydrusActive(db);
    const byID = new Map<number, MediaNode>(
        rows.map(row => [row.id, toNode(row, hydrusActive)])
    );
    return ids.flatMap(id => byID.get(id) ?? []);
}

/**
 * One Media row with every file behind it, or null if there's no such row. `rawQuery` takes only `include` and `apps`:
 * `include=user` adds the caller's data, `include=rank` their rank score and `apps=` their app data, as on GET /media.
 * Anything else is a 400.
 * Internal callers that want neither pass a null user and no query.
 */
const getMediaDetail = async (db, user: CurrentUser | null, id: number, rawQuery: Record<string, unknown> = {}): Promise<MediaDetail | null> => {
    for (const key of Object.keys(rawQuery)) {
        if (!INCLUDE_PARAMS.includes(key)) {
            throw createError(400, `Unknown parameter: ${key}. Allowed: ${INCLUDE_PARAMS.join(', ')}`);
        }
    }
    const { includes } = parseMediaSearch(rawQuery, { allowIncludes: true });
    if ((includes.user || includes.rank || includes.apps !== null) && !user) {
        throw new Error('getMediaDetail needs a user to attach user data');
    }

    const row = await getMediaById(db, id);
    if (!row) {
        return null;
    }
    const syncedAt = await getHydrusSyncedAt(db, id);
    const hydrus = syncedAt === null ? null : { syncedAt };
    let detail: MediaDetail;
    if (!row.isMounted) {
        // a loaned row (specs/18-hydrus-loaned-media) still has no local files
        detail = { ...toNode(row, await isHydrusActive(db)), isMounted: false, files: [], hydrus };
    } else {
        // each file's preview uses its own imageHash, which getLocalNodesForMedia selects only for this
        const files: MediaFile[] = (await getLocalNodesForMedia(db, id)).map(file => ({
            id: file.id,
            name: file.name,
            extension: file.extension,
            isVideo: !!file.isVideo,
            imageURL: absoluteURL(file.imageURL),
            previewURL: previewURL(file.imageURL, file.imageHash, file.extension),
            source: file.source
        }));
        detail = { ...toNode(row, false), isMounted: true, files, hydrus };
    }
    if (includes.user) {
        // user was checked above: every include needs one
        const [data] = await getUserMedia(db, user!, [id]);
        detail.user = { rating: data.rating, reaction: data.reaction, views: data.views, chances: data.chances, picks: data.picks };
    }
    if (includes.rank) {
        await ensureFresh(db, user!);
        detail.rankScore = (await getRankScores(db, user!.id, [id])).get(id) ?? null;
    }
    if (includes.apps !== null) {
        await attachApps(db, user!, [detail], includes.apps);
    }
    return detail;
}

/**
 * The nodes for `ids`, in that order, with the includes in `rawIncludes` (`include` and `apps`, as on GET /media),
 * for GET /rank/matchup. Throws a 400 for anything else in `rawIncludes`.
 */
const getNodesWithIncludes = async (db, user: CurrentUser, ids: number[], rawIncludes: Record<string, unknown>): Promise<MediaNode[]> => {
    for (const key of Object.keys(rawIncludes)) {
        if (!INCLUDE_PARAMS.includes(key)) {
            throw createError(400, `Unknown parameter: ${key}. Allowed: ${INCLUDE_PARAMS.join(', ')}`);
        }
    }
    const { includes } = parseMediaSearch(rawIncludes, { allowIncludes: true });
    const nodes = await getMediaNodesByIds(db, ids);
    if (includes.user) {
        const data = await getUserMedia(db, user, nodes.map(node => node.id));
        nodes.forEach((node, i) => {
            const { rating, reaction, views, chances, picks } = data[i];
            node.user = { rating, reaction, views, chances, picks };
        });
    }
    if (includes.rank) {
        await ensureFresh(db, user);
        const scores = await getRankScores(db, user.id, nodes.map(node => node.id));
        nodes.forEach(node => { node.rankScore = scores.get(node.id) ?? null; });
    }
    if (includes.apps !== null) {
        await attachApps(db, user, nodes, includes.apps);
    }
    return nodes;
}

/*
 * GET /media/unmounted: one page of the unmounted media, by id. Takes only `count` (100 by default, at most 500) and
 * `offset`; anything else is a 400 (specs/19-hydrus-mirror).
 */
const getUnmountedMediaNodes = async (db, rawQuery: Record<string, unknown> = {}): Promise<Page<UnmountedMediaNode>> => {
    for (const key of Object.keys(rawQuery)) {
        if (!['count', 'offset'].includes(key)) {
            throw createError(400, `Unknown parameter: ${key}. Allowed: count, offset`);
        }
    }
    const { search, offset } = parseMediaSearch(rawQuery, { allowIncludes: true });
    const rows = await getUnmountedMedia(db, { count: search.count ?? DEFAULT_COUNT, offset });
    // none of these rows has a file anywhere, so the rule always gives nothing
    return { total: await countUnmountedMedia(db), items: rows.map(row => ({ ...toNode(row, false), isMounted: false })) };
}

/* Windows paths are case-insensitive, so compare them that way there. */
const samePath = (a: string, b: string): boolean => {
    const resolvedA = path.resolve(a);
    const resolvedB = path.resolve(b);
    return process.platform === 'win32'
        ? resolvedA.toLowerCase() === resolvedB.toLowerCase()
        : resolvedA === resolvedB;
}

/* What addLocalFile returns: the file's Media row, or a marker that its hash is on the blacklist. */
type AddLocalFileResult = { id: number, created: boolean, blacklisted?: false } | { blacklisted: true, imageHash: string };

/* A file already in Local: its Media row, or the blacklist marker if it has none because its hash was deleted. */
const registeredResult = async (db, file: { mediaID: number | null, imageHash: string }): Promise<AddLocalFileResult> => {
    if (file.mediaID === null && await isBlacklisted(db, file.imageHash)) {
        return { blacklisted: true, imageHash: file.imageHash };
    }
    // startup sync links every file whose hash isn't blacklisted, and /media waits for it, so this shouldn't happen
    if (file.mediaID === null) {
        throw new Error(`File with hash ${file.imageHash} has no media row, but its hash isn't blacklisted`);
    }
    return { id: file.mediaID, created: false };
}

/**
 * Registers a file that sits directly inside one of the mounted directories, without waiting for the next startup sync.
 * Builds the Local row the same way startup sync does, so the next sync sees it as an unchanged file.
 *
 * Returns the Media id the file belongs to, and whether that Media row was created (a new image)
 * or already existed (a duplicate of a known image, or a file that was already registered).
 * A file whose hash is on the blacklist (specs/17-media-deletion) is still added to Local, so startup sync sees it as
 * known, but gets no Media row: that returns `{ blacklisted: true, imageHash }` instead, and so does registering it
 * again. The caller answers 409 after the transaction commits, so the Local row is kept.
 * Throws a 400 if the path or file isn't valid.
 */
const addLocalFile = async (db, directories: Directory[], filepath: unknown): Promise<AddLocalFileResult> => {
    if (typeof filepath !== 'string' || filepath.trim() === '') {
        throw createError(400, 'filepath is required');
    }
    const directory = directories.find(directory => samePath(directory.path, path.dirname(filepath)));
    if (!directory) {
        throw createError(400, `File must be directly inside a directory in directories.json: ${filepath}`);
    }
    const fileName = path.basename(filepath);
    if (!isValidFile(fileName)) {
        throw createError(400, `Unsupported file type: .${getFileExtension(fileName)}`);
    }

    let fileStat;
    try {
        fileStat = await stat(filepath);
    } catch (err) {
        if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
            throw createError(400, `File not found: ${filepath}`);
        }
        throw err;
    }
    if (!fileStat.isFile()) {
        throw createError(400, `Not a file: ${filepath}`);
    }

    // the same values startup sync would build for this file, so `source` matches its format exactly
    const node: localFileNode = initializeLocalNode(
        directory.name, directory.path, fileName, fileStat.size, Math.floor(fileStat.mtimeMs)
    );
    // skip the checks and hashing for a file that's already registered (checked again inside the lock)
    const registered = await getLocalNodeBySource(db, node.source);
    if (registered) {
        return registeredResult(db, registered);
    }
    // the same check startup sync makes, so a file sync would skip is never added (specs/cleanup)
    const check = await inspectFile(node.source, node.extension);
    if (check.status === 'invalid') {
        throw createError(400, `Not a valid .${node.extension} file: ${filepath} (${check.reason})`);
    }
    if (check.status === 'unreadable') {
        throw createError(400, `Could not read file: ${filepath}`);
    }
    node.width = check.width;
    node.height = check.height;
    // hashing is slow, so it happens before taking the write lock
    const [hashed] = await hashLocalNodes([node]);
    if (!hashed) {
        throw createError(400, `Could not read file: ${filepath}`);
    }

    return withTransaction(db, async () => {
        // checked inside the lock, so two requests for the same file can't both insert it
        const existingFile = await getLocalNodeBySource(db, node.source);
        if (existingFile) {
            return registeredResult(db, existingFile);
        }

        await insertLocalNodes(db, [node]);
        const { id: localID } = await getLocalNodeBySource(db, node.source);
        if (await isBlacklisted(db, node.imageHash)) {
            return { blacklisted: true as const, imageHash: node.imageHash };
        }

        const existingMedia = await getMediaByHash(db, node.imageHash);
        if (existingMedia) {
            await linkLocalNode(db, localID, existingMedia.id);
            if (!existingMedia.isMounted) {
                await mountMedia(db, existingMedia.id);
            }
            return { id: existingMedia.id, created: false };
        }

        const mediaID = await insertMedia(db, node.imageHash, localID);
        await linkLocalNode(db, localID, mediaID);
        return { id: mediaID, created: true };
    });
}

/**
 * PUT /media/:id: makes the JSON-URL-encoded array in `rawTags` the Media row's complete set of tags, then returns
 * the row as GET /media/:id does. Throws a 400 for a malformed array and a 404 if there's no such row.
 */
const updateMediaTags = async (db, id: number, rawTags: unknown): Promise<MediaDetail> => {
    await setMediaTags(db, id, parseJsonStringArray(rawTags, 'tags'));
    const detail = await getMediaDetail(db, null, id);
    if (!detail) {
        throw createError(404, `Media ${id} not found`);
    }
    return detail;
}

export { AddLocalFileResult, Page, searchMediaNodes, getMediaNodesByIds, getNodesWithIncludes, getMediaDetail, getUnmountedMediaNodes, addLocalFile, updateMediaTags };

/*
 * Loaned media (specs/18-hydrus-loaned-media): searching Hydrus, serving its files, buying them, and moving or trashing
 * them in Hydrus. A loaned item is an ordinary Media row whose file comes from Hydrus: see service/fileSource.ts.
 */
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import createError from 'http-errors';
import { CurrentUser } from '../entity/user';
import { MediaNode } from '../entity/mediaNode';
import {
    HydrusAuthError, HydrusRequestError, HydrusUnreachableError,
    HydrusClient, HydrusClientFactory, HydrusFileMetadata, HydrusService, FileSort, SERVICE_TYPES, fileFacts, isInLocalDomain,
} from './hydrusClient';
import { requireConnection, requireLinkedUser, callHydrus, missingPermissions, ACTION_PERMISSIONS } from './hydrusService';
import { deleteMedia, ThumbnailCache } from './mediaDeletionService';
import { checkServices, syncNewRowsInTransaction } from './hydrusSync';
import { getNodesWithIncludes, addLocalFile } from './mediaService';
import { Directory } from './startupService';
import { getBlacklistedHashes } from '../repository/deletedMedia';
import { getMediaByHashes, insertHydrusMedia } from '../repository/media';
import { upsertHydrusFiles, refreshHydrusFiles, getHydrusFileByHash, getLoanStates, HydrusFileFacts, LoanState } from '../repository/hydrusFiles';
import { parseBody, parseMediaIDList } from '../util/body';
import { getHydrusConnection } from '../repository/hydrus';
import { HYDRUS_FILETYPE_TERM } from '../util/fileTypes';
import { parseJsonStringArray, parseMediaSearch, INCLUDE_PARAMS } from '../util/queryParams';
import { withTransaction } from '../util/transaction';
import { chunk } from '../util/chunk';
import type { HydrusFileSearch, HydrusItemStatus } from '../api-types/hydrus';

const SEARCH_KEYS: string[] = ['domain', 'tags', 'sort', 'count', ...INCLUDE_PARAMS];
const DEFAULT_COUNT: number = 100;
const MAX_COUNT: number = 500;
const MAX_TERMS: number = 100;
/* Hashes per metadata read: the sync's batch size, which keeps the GET URL a sensible length. */
const METADATA_CHUNK: number = 100;
const SORTS: FileSort[] = ['imported', 'random'];

type SearchQuery = { domain: string, tags: string[], sort: FileSort, count: number, includes: Record<string, unknown> };
/* GET /hydrus/files: a wire type, in api-types/hydrus.ts. */
type SearchResult = HydrusFileSearch;

/* GET /hydrus/files's query. Throws a 400 for anything malformed or unknown. */
const parseSearchQuery = (raw: Record<string, unknown>): SearchQuery => {
    for (const key of Object.keys(raw)) {
        if (!SEARCH_KEYS.includes(key)) {
            throw createError(400, `Unknown parameter: ${key}. Allowed: ${SEARCH_KEYS.join(', ')}`);
        }
        // the extended query parser turns ?name[]=a or ?name=a&name=b into arrays or objects
        if (typeof raw[key] !== 'string' || raw[key] === '') {
            throw createError(400, `${key} must be a single non-empty string`);
        }
    }
    const tags = raw.tags === undefined ? [] : parseJsonStringArray(raw.tags, 'tags');
    if (tags.length > MAX_TERMS) {
        throw createError(400, `tags can have at most ${MAX_TERMS} terms`);
    }
    if (tags.some(tag => tag.trim() === '')) {
        throw createError(400, 'tags can\'t contain empty terms');
    }
    const sort = (raw.sort ?? 'imported') as FileSort;
    if (!SORTS.includes(sort)) {
        throw createError(400, `sort must be one of ${SORTS.join(', ')}`);
    }
    let count = DEFAULT_COUNT;
    if (raw.count !== undefined) {
        count = /^[1-9]\d*$/.test(raw.count as string) ? Number(raw.count) : NaN;
        if (!(count >= 1 && count <= MAX_COUNT)) {
            throw createError(400, `count must be a whole number from 1 to ${MAX_COUNT}`);
        }
    }
    const includes: Record<string, unknown> = {};
    for (const key of INCLUDE_PARAMS) {
        if (raw[key] !== undefined) {
            includes[key] = raw[key];
        }
    }
    // checked now, so a bad include fails before the search makes any rows
    parseMediaSearch(includes, { allowIncludes: true });
    return { domain: (raw.domain as string) ?? 'all', tags, sort, count, includes };
}

/* The keys of Hydrus's local file domains (type 2). */
const localDomainKeys = (services: HydrusService[]): Set<string> =>
    new Set(services.filter(service => service.type === SERVICE_TYPES.localFileDomain).map(service => service.key));

/* The services, with the connection's own services checked as the sync checks them (a 409 if they've gone). */
const readServices = async (client: HydrusClient, connection): Promise<{ services: HydrusService[], localDomains: Set<string> }> => {
    const services = await callHydrus(() => client.getServices());
    try {
        checkServices(connection, services);
    } catch (err) {
        throw createError(409, (err as Error).message);
    }
    return { services, localDomains: localDomainKeys(services) };
}

/* Metadata for `hashes`, read METADATA_CHUNK at a time, by hash. */
const readMetadata = async (client: HydrusClient, hashes: string[]): Promise<Map<string, HydrusFileMetadata>> => {
    const result = new Map<string, HydrusFileMetadata>();
    for (const part of chunk(hashes, METADATA_CHUNK)) {
        for (const meta of await callHydrus(() => client.getMetadata(part))) {
            result.set(meta.hash, meta);
        }
    }
    return result;
}

/**
 * GET /hydrus/files: searches Hydrus and answers with media nodes, making a loaned row (and its first sync) for each new
 * hash (specs/18-hydrus-loaned-media, "Search"). Existing rows, local ones included, are reused and not synced.
 */
const searchHydrusFiles = async (db, factory: HydrusClientFactory, user: CurrentUser, rawQuery: Record<string, unknown>): Promise<SearchResult> => {
    const query = parseSearchQuery(rawQuery);
    const connection = await requireConnection(db);
    const client = factory(connection);
    const { services, localDomains } = await readServices(client, connection);

    let fileServiceKey: string | undefined;
    if (query.domain === 'all') {
        // every local file domain, not the trash. Hydrus's default is the same set if it has no such service
        fileServiceKey = services.find(service => service.type === SERVICE_TYPES.combinedLocalFileDomains)?.key;
    } else if (localDomains.has(query.domain)) {
        fileServiceKey = query.domain;
    } else {
        throw createError(400, `${query.domain} isn't a local file domain in Hydrus`);
    }

    // Hydrus finds nothing for an empty search, and leaves out the types Mimi can't use with the filetype term
    const tags = [...(query.tags.length > 0 ? query.tags : ['system:everything']), HYDRUS_FILETYPE_TERM];
    const found = await callHydrus(() => client.searchFiles({ tags, fileServiceKey, sort: query.sort }));
    const page = [...new Set(found.slice(0, query.count).map(hash => hash.toLowerCase()))];

    const blacklisted = await getBlacklistedHashes(db, page);
    let deleted = blacklisted.size;
    const metadata = await readMetadata(client, page.filter(hash => !blacklisted.has(hash)));
    const facts = new Map<string, HydrusFileFacts>();
    let unsupported = 0;
    for (const hash of page) {
        if (blacklisted.has(hash)) {
            continue;
        }
        const meta = metadata.get(hash);
        const fileFact = fileFacts(meta);
        if (fileFact && isInLocalDomain(meta, localDomains)) {
            facts.set(hash, fileFact);
        } else {
            // an unsupported type the filter let through, or a file that left Hydrus since the search
            unsupported++;
        }
    }

    const ids = await withTransaction(db, async () => {
        // checked again inside the lock: a hash deleted since the first check gets no row
        const deletedSince = await getBlacklistedHashes(db, [...facts.keys()]);
        deleted += deletedSince.size;
        const usable = [...facts.keys()].filter(hash => !deletedSince.has(hash));
        const existing = await getMediaByHashes(db, usable);
        const idByHash = new Map<string, number>();
        const created: { id: number, imageHash: string }[] = [];
        for (const hash of usable) {
            let id = existing.get(hash)?.id;
            if (id === undefined) {
                id = await insertHydrusMedia(db, hash);
                created.push({ id, imageHash: hash });
            }
            idByHash.set(hash, id);
        }
        const seenAt = Date.now();
        // usable comes from facts' keys, and the loop above gave each of them an ID
        await upsertHydrusFiles(db, usable.map(hash => ({ mediaID: idByHash.get(hash)!, ...facts.get(hash)!, inHydrus: true, seenAt })));
        if (created.length > 0) {
            // new rows have nothing in Mimi yet, so their first sync only copies Hydrus's tags and ratings in
            await syncNewRowsInTransaction(db, client, connection, localDomains, created, metadata);
        }
        return usable.map(hash => idByHash.get(hash)!);
    });

    // built after the commit, so include=rank sees the tags the first syncs brought in
    const items = await getNodesWithIncludes(db, user, ids, query.includes);
    return { total: found.length, unsupported, deleted, items };
}

/* How long a thumbnail's file download may take in all, headers and body: it's an image, read whole into memory. */
const THUMBNAIL_DOWNLOAD_TIMEOUT_MS: number = 30_000;

const IDENTITY_HASH: RegExp = /^[0-9a-f]{64}$/;

/* Any failure to get a file out of Hydrus, as a 502: unreachable, refused, or the file has left Hydrus. */
const fileError = (err: unknown) => {
    if (err instanceof HydrusUnreachableError || err instanceof HydrusAuthError || err instanceof HydrusRequestError) {
        return createError(502, err.message);
    }
    return err;
}

/**
 * GET /hydrus/files/:hash: Hydrus's answer for a loaned file, to pass through. Only hashes with a HydrusFiles row are
 * served, so this can't read arbitrary files out of Hydrus: anything else, and no connection, is a 404. `range` is
 * forwarded; `signal` aborts the download (the client went away). Hydrus failing in any way is a 502.
 */
const openHydrusFile = async (db, factory: HydrusClientFactory, rawHash: string, range: string | undefined, signal: AbortSignal): Promise<Response> => {
    const hash = rawHash.toLowerCase();
    const connection = await getHydrusConnection(db);
    if (!IDENTITY_HASH.test(hash) || !connection || !(await getHydrusFileByHash(db, hash))) {
        throw createError(404, `Not found: /hydrus/files/${rawHash}`);
    }
    try {
        return await factory(connection).getFile(hash, { range, signal });
    } catch (err) {
        throw fileError(err);
    }
}

/*
 * A loader for a loaned image's thumbnail (see ThumbnailSource in service/thumbnailService.ts), or null when the
 * file-source rule doesn't make this row loaned: it has a local file, Hydrus no longer has it, or there's no connection.
 */
const hydrusThumbnailLoader = async (db, factory: HydrusClientFactory, row: { isMounted: number, hfInHydrus: number | null }, hash: string): Promise<(() => Promise<Buffer>) | null> => {
    if (row.isMounted || row.hfInHydrus !== 1) {
        return null;
    }
    const connection = await getHydrusConnection(db);
    if (!connection) {
        return null;
    }
    return async () => {
        const res = await factory(connection).getFile(hash, { signal: AbortSignal.timeout(THUMBNAIL_DOWNLOAD_TIMEOUT_MS) });
        return Buffer.from(await res.arrayBuffer());
    };
}

/* Most IDs one buy takes: it runs while the request waits. */
const MAX_BUY_BATCH: number = 100;
/* A download that sends nothing for this long is given up. */
const DOWNLOAD_IDLE_TIMEOUT_MS: number = 30_000;
/* The ending of a file being downloaded. Not a supported type, so startup sync never picks one up. */
const DOWNLOAD_SUFFIX: string = '.mimi-download';

/* What happened to one item of a buy, domain change or trash: a wire type, in api-types/hydrus.ts. */
type ItemStatus = HydrusItemStatus;

/* Whether a row is loaned: no local file, and Hydrus had the file when last read. The connection is checked by the caller. */
const isLoaned = (state: LoanState | undefined): state is LoanState => !!state && !state.isMounted && state.inHydrus && state.extension !== null;

/* Each ID's status, in the order given. Every ID must have one: a missing one is a bug, not a result. */
const resultsInOrder = (ids: number[], status: Map<number, ItemStatus>): ItemStatus[] => ids.map(id => {
    const result = status.get(id);
    if (!result) {
        throw new Error(`No status for media ${id}`);
    }
    return result;
});

/* Whether something is at `file`. */
const exists = async (file: string): Promise<boolean> => {
    try {
        await fs.stat(file);
        return true;
    } catch {
        return false;
    }
}

/*
 * Downloads a Hydrus file to `temp`, hashing it on the way. Gives up if Hydrus sends nothing for DOWNLOAD_IDLE_TIMEOUT_MS.
 * Returns the hex sha256 of what was written.
 */
const download = async (client: HydrusClient, hash: string, temp: string): Promise<string> => {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const resetTimer = () => {
        clearTimeout(timer);
        timer = setTimeout(() => controller.abort(new Error(`Hydrus sent nothing for ${DOWNLOAD_IDLE_TIMEOUT_MS}ms`)), DOWNLOAD_IDLE_TIMEOUT_MS);
    };
    resetTimer();
    try {
        const res = await client.getFile(hash, { signal: controller.signal });
        if (!res.body) {
            throw new Error('Hydrus sent no file');
        }
        const sha = createHash('sha256');
        const hashing = new Transform({
            transform(chunk, _encoding, callback) {
                sha.update(chunk);
                resetTimer();
                callback(null, chunk);
            },
        });
        // wx: never overwrite; the name is random anyway
        await pipeline(Readable.fromWeb(res.body as any), hashing, createWriteStream(temp, { flags: 'wx' }), { signal: controller.signal });
        return sha.digest('hex');
    } finally {
        clearTimeout(timer);
    }
}

/*
 * Buys one loaned file: downloads it into the import directory under a temporary name, checks its hash, renames it to
 * <hash>.<extension> and registers it as POST /media does, which mounts the existing row. The temporary file never
 * outlives this call. Returns the item's status.
 */
const buyOne = async (db, client: HydrusClient, directories: Directory[], directory: Directory, state: LoanState): Promise<ItemStatus> => {
    const { mediaID: id, imageHash: hash } = state;
    const temp = path.join(directory.path, `.${hash}.${randomUUID()}${DOWNLOAD_SUFFIX}`);
    const final = path.join(directory.path, `${hash}.${state.extension}`);
    try {
        let downloaded: string;
        try {
            downloaded = await download(client, hash, temp);
        } catch (err) {
            return { id, status: 'failed', reason: `Could not download it from Hydrus: ${(err as Error).message}` };
        }
        if (downloaded !== hash) {
            return { id, status: 'failed', reason: `The file Hydrus sent has hash ${downloaded}, not ${hash}` };
        }
        // a file already at the final name is kept: registering it below says whether it's this one
        const placed = !(await exists(final));
        if (placed) {
            await fs.rename(temp, final);
        }
        const result = await addLocalFile(db, directories, final);
        if (result.blacklisted === true) {
            // deleted in Mimi during the download: the user doesn't want it, so don't leave the copy behind
            if (placed) {
                await fs.rm(final, { force: true });
            }
            return { id, status: 'failed', reason: 'It was deleted while it was being bought' };
        }
        if (result.id !== id) {
            return { id, status: 'failed', reason: `A different file is already at ${final}` };
        }
        return { id, status: 'bought' };
    } catch (err) {
        return { id, status: 'failed', reason: (err as Error)?.message ?? String(err) };
    } finally {
        await fs.rm(temp, { force: true }).catch(err => console.warn(`Could not delete ${temp}: ${err.message}`));
    }
}

/**
 * POST /hydrus/files/buy { media }: copies loaned files into the connection's import directory, one at a time, and
 * makes them local (specs/18-hydrus-loaned-media, "Buying"). Answers each ID with bought, already local, not loaned or
 * failed (with a reason); one failure doesn't stop the others. `bought` lists the IDs that were, so the caller can
 * start the perceptual hash job. 400 without a usable import directory.
 */
const buyMedia = async (db, factory: HydrusClientFactory, directories: Directory[], body: unknown): Promise<{ results: ItemStatus[], bought: number[] }> => {
    const ids = parseMediaIDList(parseBody(body, ['media']).media, MAX_BUY_BATCH);
    const connection = await requireConnection(db);
    if (!connection.importDirectory) {
        throw createError(400, 'Set importDirectory on the Hydrus connection (PUT /hydrus) before buying');
    }
    const directory = directories.find(item => item.name === connection.importDirectory);
    if (!directory) {
        throw createError(400, `The import directory ${connection.importDirectory} is no longer in directories.json`);
    }
    const client = factory(connection);
    const states = await getLoanStates(db, ids);
    const results: ItemStatus[] = [];
    for (const id of ids) {
        const state = states.get(id);
        if (!state) {
            results.push({ id, status: 'not loaned', reason: 'There is no media with this ID' });
        } else if (state.isMounted) {
            results.push({ id, status: 'already local' });
        } else if (!isLoaned(state)) {
            results.push({ id, status: 'not loaned' });
        } else {
            results.push(await buyOne(db, client, directories, directory, state));
        }
    }
    return { results, bought: results.filter(item => item.status === 'bought').map(item => item.id) };
}

/* Most IDs one domain or trash action takes. */
const MAX_ACTION_BATCH: number = 500;
const MAX_REASON_LENGTH: number = 500;
const DEFAULT_TRASH_REASON: string = 'Trashed from Mimi';

/* The linked user's connection and a client, with the key's file-action permission checked (400 without it). */
const actionClient = async (db, factory: HydrusClientFactory, user: CurrentUser) => {
    const connection = await requireLinkedUser(db, user);
    const client = factory(connection);
    const missing = missingPermissions(await callHydrus(() => client.verifyAccessKey()), ACTION_PERMISSIONS);
    if (missing.length > 0) {
        throw createError(400, `The Hydrus access key is missing permissions: ${missing.join(', ')}`);
    }
    return { connection, client };
}

/* Stores what a fresh metadata read says about each row that has a HydrusFiles row. */
const refreshFromMetadata = async (db, states: LoanState[], metadata: Map<string, HydrusFileMetadata>, localDomains: Set<string>): Promise<void> => {
    const seenAt = Date.now();
    await withTransaction(db, () => refreshHydrusFiles(db, states.map(state => {
        const meta = metadata.get(state.imageHash);
        return { mediaID: state.mediaID, facts: fileFacts(meta), inHydrus: isInLocalDomain(meta, localDomains), seenAt };
    })));
}

/* A list of local file domain keys from a body field, or [] if it's left out. 400 for anything that isn't one. */
const parseDomainList = (value: unknown, field: string, localDomains: Set<string>): string[] => {
    if (value === undefined) {
        return [];
    }
    if (!Array.isArray(value) || !value.every(key => typeof key === 'string')) {
        throw createError(400, `${field} must be an array of file domain service keys`);
    }
    const bad = value.filter(key => !localDomains.has(key));
    if (bad.length > 0) {
        throw createError(400, `${field}: not local file domains in Hydrus: ${bad.join(', ')}`);
    }
    return [...new Set(value as string[])];
}

/**
 * POST /hydrus/files/domains { media, add?, remove? }: copies files into local file domains and takes them out of others,
 * for rows Hydrus has (loaned, or local and linked). Adding runs first, so a move never passes through "no domain". A
 * removal that would leave a file in no local domain would send it to Hydrus's trash, so that file is refused as `use
 * trash` and left alone. Answers each ID with done, use trash, not in Hydrus or failed (with a reason), and reads the
 * files' metadata again afterwards to keep HydrusFiles current. Linked user only.
 */
const changeDomains = async (db, factory: HydrusClientFactory, user: CurrentUser, body: unknown): Promise<{ results: ItemStatus[] }> => {
    const input = parseBody(body, ['media', 'add', 'remove']);
    const ids = parseMediaIDList(input.media, MAX_ACTION_BATCH);
    const { connection, client } = await actionClient(db, factory, user);
    const { localDomains } = await readServices(client, connection);
    const add = parseDomainList(input.add, 'add', localDomains);
    const remove = parseDomainList(input.remove, 'remove', localDomains);
    if (add.length === 0 && remove.length === 0) {
        throw createError(400, 'Give at least one domain to add or remove');
    }
    const both = add.filter(key => remove.includes(key));
    if (both.length > 0) {
        throw createError(400, `A domain can't be both added and removed: ${both.join(', ')}`);
    }

    const states = await getLoanStates(db, ids);
    const status = new Map<number, ItemStatus>();
    const candidates: LoanState[] = [];
    for (const id of ids) {
        const state = states.get(id);
        if (state?.inHydrus) {
            candidates.push(state);
        } else {
            status.set(id, { id, status: 'not in Hydrus' });
        }
    }
    const metadata = await readMetadata(client, candidates.map(state => state.imageHash));

    // what each file's domains will be, and which files go ahead
    const going: { state: LoanState, current: Set<string> }[] = [];
    for (const state of candidates) {
        const meta = metadata.get(state.imageHash);
        if (!meta || !isInLocalDomain(meta, localDomains)) {
            status.set(state.mediaID, { id: state.mediaID, status: 'not in Hydrus' });
            continue;
        }
        const current = new Set(meta.currentFileServices.filter(key => localDomains.has(key)));
        const after = new Set([...current, ...add].filter(key => !remove.includes(key)));
        if (after.size === 0) {
            status.set(state.mediaID, { id: state.mediaID, status: 'use trash', reason: 'This would leave the file in no local file domain, which sends it to Hydrus\'s trash' });
            continue;
        }
        going.push({ state, current });
    }

    const failed = new Map<number, string>();
    const run = async (domain: string, items: typeof going, call: (hashes: string[]) => Promise<void>) => {
        const todo = items.filter(item => !failed.has(item.state.mediaID));
        if (todo.length === 0) {
            return;
        }
        try {
            await call(todo.map(item => item.state.imageHash));
        } catch (err) {
            todo.forEach(item => failed.set(item.state.mediaID, `Hydrus refused the change to ${domain}: ${(err as Error).message}`));
        }
    };
    for (const domain of add) {
        await run(domain, going.filter(item => !item.current.has(domain)), hashes => client.migrateFiles(hashes, domain));
    }
    // a file whose copy failed isn't taken out of anywhere: it might be left in no domain
    for (const domain of remove) {
        await run(domain, going.filter(item => item.current.has(domain)), hashes => client.deleteFiles(hashes, domain, 'Removed from this domain by Mimi'));
    }
    for (const { state } of going) {
        const reason = failed.get(state.mediaID);
        status.set(state.mediaID, reason ? { id: state.mediaID, status: 'failed', reason } : { id: state.mediaID, status: 'done' });
    }

    if (candidates.length > 0) {
        await refreshFromMetadata(db, candidates, await readMetadata(client, candidates.map(state => state.imageHash)), localDomains);
    }
    return { results: resultsInOrder(ids, status) };
}

/**
 * POST /hydrus/files/trash { media, reason? }: sends loaned files to Hydrus's trash, then deletes the rows Hydrus trashed
 * in Mimi (deleteMedia: blacklisted, thumbnails removed). Hydrus goes first, so a failure there deletes nothing. Rows
 * with a local file are never touched (`local`), checked again inside the delete. Answers each ID with deleted, local,
 * not loaned or failed (with a reason). Linked user only.
 */
const trashMedia = async (db, factory: HydrusClientFactory, thumbnails: ThumbnailCache | null, user: CurrentUser, body: unknown): Promise<{ results: ItemStatus[] }> => {
    const input = parseBody(body, ['media', 'reason']);
    const ids = parseMediaIDList(input.media, MAX_ACTION_BATCH);
    if (input.reason !== undefined && (typeof input.reason !== 'string' || input.reason.trim() === '' || input.reason.length > MAX_REASON_LENGTH)) {
        throw createError(400, `reason must be a non-empty string of at most ${MAX_REASON_LENGTH} characters`);
    }
    const reason = (input.reason as string | undefined) ?? DEFAULT_TRASH_REASON;
    const { connection, client } = await actionClient(db, factory, user);
    const { services, localDomains } = await readServices(client, connection);

    const states = await getLoanStates(db, ids);
    const status = new Map<number, ItemStatus>();
    const loaned: LoanState[] = [];
    for (const id of ids) {
        const state = states.get(id);
        if (state?.isMounted) {
            status.set(id, { id, status: 'local' });
        } else if (isLoaned(state)) {
            loaned.push(state);
        } else {
            status.set(id, { id, status: 'not loaned' });
        }
    }

    if (loaned.length > 0) {
        // every local file domain at once; without that service, Hydrus's default for delete_files is the same set
        const everywhere = services.find(service => service.type === SERVICE_TYPES.combinedLocalFileDomains)?.key ?? null;
        let trashedIDs: number[] = [];
        try {
            await client.deleteFiles(loaned.map(state => state.imageHash), everywhere, reason);
            const metadata = await readMetadata(client, loaned.map(state => state.imageHash));
            const trashed = loaned.filter(state => !isInLocalDomain(metadata.get(state.imageHash), localDomains));
            const kept = loaned.filter(state => isInLocalDomain(metadata.get(state.imageHash), localDomains));
            kept.forEach(state => status.set(state.mediaID, { id: state.mediaID, status: 'failed', reason: 'Hydrus still has the file in a local file domain' }));
            await refreshFromMetadata(db, kept, metadata, localDomains);
            trashedIDs = trashed.map(state => state.mediaID);
        } catch (err) {
            const message = (err as Error)?.message ?? String(err);
            loaned.forEach(state => status.set(state.mediaID, { id: state.mediaID, status: 'failed', reason: `Hydrus didn't trash it: ${message}` }));
        }
        if (trashedIDs.length > 0) {
            const { deleted, notFound, skipped } = await deleteMedia(db, thumbnails, trashedIDs, { skipMounted: true });
            deleted.forEach(id => status.set(id, { id, status: 'deleted' }));
            // bought while Hydrus trashed it: the user owns it now, so the row stays
            skipped.forEach(id => status.set(id, { id, status: 'local' }));
            notFound.forEach(id => status.set(id, { id, status: 'failed', reason: 'It was already deleted in Mimi' }));
        }
    }
    return { results: resultsInOrder(ids, status) };
}

export { changeDomains, trashMedia, MAX_ACTION_BATCH, DEFAULT_TRASH_REASON, buyMedia, isLoaned, ItemStatus, MAX_BUY_BATCH, DOWNLOAD_SUFFIX, openHydrusFile, hydrusThumbnailLoader, searchHydrusFiles, parseSearchQuery, localDomainKeys, readServices, readMetadata, METADATA_CHUNK };

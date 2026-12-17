/*
 * The Hydrus connection (specs/16-hydrus-integration, "Connection" and "Routes"): saving and checking it, listing
 * Hydrus's services, and starting syncs. The linked user acts as the admin: once a connection exists, only they can
 * change it, delete it, list services or sync.
 */
import createError from 'http-errors';
import { CurrentUser } from '../entity/user';
import {
    HydrusConnection, getHydrusConnection, setHydrusConnection, deleteHydrusConnection, deleteHydrusRecordForTagServices,
    deleteAllHydrusRecords,
} from '../repository/hydrus';
import { getUserByID } from '../repository/users';
import { getExistingMediaIDs } from '../repository/collections';
import {
    HydrusClient, HydrusClientFactory, HydrusService, HydrusAccess, HydrusAuthError, HydrusUnreachableError, PERMISSIONS, SERVICE_TYPES,
} from './hydrusClient';
import { HydrusSyncJob } from './hydrusSyncJob';
import { withTransaction } from '../util/transaction';
import type { HydrusConnectionStatus, HydrusSyncResponse } from '../api-types/hydrus';

const DEFAULT_URL: string = 'http://localhost:45869';
/* `my tags` has this key in every Hydrus. */
const MY_TAGS_KEY: string = '6c6f63616c2074616773';
/* GET /hydrus checks the connection live; it shouldn't hang on a Hydrus that's gone. */
const STATUS_TIMEOUT_MS: number = 5000;
const BODY_KEYS = ['url', 'accessKey', 'userID', 'tagServices', 'pushTagService', 'ratingService', 'reactionService', 'importDirectory', 'mirrorDomains'];
const SYNC_KEYS = ['dryRun', 'media'];

type Permission = { id: number, name: string };

/* What the sync needs. Searching, serving and buying loaned files need only 'search for and fetch files', among these. */
const REQUIRED_PERMISSIONS: Permission[] = [
    { id: PERMISSIONS.editFileTags, name: 'edit file tags' },
    { id: PERMISSIONS.searchAndFetchFiles, name: 'search for and fetch files' },
    { id: PERMISSIONS.editFileRatings, name: 'edit file ratings' },
];

/* What the Hydrus file actions need (specs/18-hydrus-loaned-media): moving files between domains and trashing them. */
const ACTION_PERMISSIONS: Permission[] = [
    { id: PERMISSIONS.importAndDeleteFiles, name: 'import and delete files' },
];

/* The connection as clients see it: no access key, and importDirectory always present (null when unset). */
type ConnectionView = Omit<HydrusConnection, 'accessKey' | 'importDirectory' | 'mirrorDomains'> & { importDirectory: string | null, mirrorDomains: string[] | null, hasAccessKey: true };
type ConnectionState = HydrusConnectionStatus['state'];
/* GET and PUT /hydrus: a wire type, in api-types/hydrus.ts. */
type ConnectionStatus = HydrusConnectionStatus;

/* The connection without its access key. Nothing else of the connection leaves the server. */
const toView = ({ accessKey, ...rest }: HydrusConnection): ConnectionView => ({ ...rest, importDirectory: rest.importDirectory ?? null, mirrorDomains: rest.mirrorDomains ?? null, hasAccessKey: true });

/* The permissions in `wanted` the key lacks. By default, everything Mimi can use, as GET /hydrus reports it. */
const missingPermissions = (access: HydrusAccess, wanted: Permission[] = [...REQUIRED_PERMISSIONS, ...ACTION_PERMISSIONS]): string[] => access.permitsEverything
    ? []
    : wanted.filter(({ id }) => !access.permissions.includes(id)).map(({ name }) => name);

/* The connection, or a 404 with none. */
const requireConnection = async (db): Promise<HydrusConnection> => {
    const connection = await getHydrusConnection(db);
    if (!connection) {
        throw createError(404, 'There is no Hydrus connection');
    }
    return connection;
}

/* 404 with no connection; 403 unless the caller is the linked user. */
const requireLinkedUser = async (db, user: CurrentUser): Promise<HydrusConnection> => {
    const connection = await requireConnection(db);
    if (connection.userID !== user.id) {
        throw createError(403, 'Only the user linked to Hydrus can do this');
    }
    return connection;
}

/* Hydrus errors as HTTP errors: 502 when Hydrus can't be reached or refuses the key, the error itself otherwise. */
const asHttpError = (err: unknown) => {
    if (err instanceof HydrusUnreachableError) {
        return createError(502, err.message);
    }
    if (err instanceof HydrusAuthError) {
        return createError(502, err.message);
    }
    return err;
}

const callHydrus = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
        return await call();
    } catch (err) {
        throw asHttpError(err);
    }
}

/* GET /hydrus: the connection without its key, and whether Hydrus answers. Any logged-in user may read it. */
const getConnectionStatus = async (db, factory: HydrusClientFactory): Promise<ConnectionStatus> => {
    const connection = await getHydrusConnection(db);
    if (!connection) {
        throw createError(404, 'There is no Hydrus connection');
    }
    const view = toView(connection);
    try {
        const access = await factory(connection).verifyAccessKey({ timeoutMs: STATUS_TIMEOUT_MS });
        return { ...view, state: 'connected', hydrusVersion: access.hydrusVersion, apiVersion: access.apiVersion, missingPermissions: missingPermissions(access) };
    } catch (err) {
        const state: ConnectionState = err instanceof HydrusAuthError ? 'unauthorized' : 'unreachable';
        return { ...view, state, error: (err as Error).message, hydrusVersion: null, apiVersion: null, missingPermissions: [] };
    }
}

const isServiceKey = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256;

/* Checks the shape of a PUT /hydrus body. Values are checked against Hydrus afterwards. */
const parseConnectionBody = (body: unknown): Partial<HydrusConnection> => {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        throw createError(400, 'The request body must be a JSON object');
    }
    const unknown = Object.keys(body).filter(key => !BODY_KEYS.includes(key));
    if (unknown.length > 0) {
        throw createError(400, `Unknown keys: ${unknown.join(', ')}`);
    }
    const input = body as Record<string, unknown>;
    const result: Partial<HydrusConnection> = {};
    if (input.url !== undefined) {
        let url: URL;
        try {
            url = new URL(input.url as string);
        } catch {
            throw createError(400, 'url must be an http or https URL');
        }
        if (typeof input.url !== 'string' || !['http:', 'https:'].includes(url.protocol)) {
            throw createError(400, 'url must be an http or https URL');
        }
        result.url = input.url.replace(/\/+$/, '');
    }
    if (input.accessKey !== undefined) {
        if (typeof input.accessKey !== 'string' || !/^[0-9a-fA-F]{64}$/.test(input.accessKey)) {
            throw createError(400, 'accessKey must be 64 hexadecimal characters');
        }
        result.accessKey = input.accessKey.toLowerCase();
    }
    if (input.userID !== undefined) {
        if (!Number.isSafeInteger(input.userID) || (input.userID as number) < 1) {
            throw createError(400, 'userID must be a user ID');
        }
        result.userID = input.userID as number;
    }
    if (input.tagServices !== undefined) {
        if (!Array.isArray(input.tagServices) || input.tagServices.length === 0 || !input.tagServices.every(isServiceKey)) {
            throw createError(400, 'tagServices must be a non-empty array of service keys');
        }
        result.tagServices = [...new Set(input.tagServices as string[])];
    }
    if (input.pushTagService !== undefined) {
        if (!isServiceKey(input.pushTagService)) {
            throw createError(400, 'pushTagService must be a service key');
        }
        result.pushTagService = input.pushTagService;
    }
    if (input.importDirectory !== undefined) {
        if (input.importDirectory !== null && (typeof input.importDirectory !== 'string' || input.importDirectory === '')) {
            throw createError(400, 'importDirectory must be the name of a directory in directories.json, or null');
        }
        result.importDirectory = input.importDirectory as string | null;
    }
    if (input.mirrorDomains !== undefined) {
        if (input.mirrorDomains !== null && (!Array.isArray(input.mirrorDomains) || !input.mirrorDomains.every(isServiceKey))) {
            throw createError(400, 'mirrorDomains must be an array of file domain service keys, or null for every local file domain');
        }
        result.mirrorDomains = input.mirrorDomains === null ? null : [...new Set(input.mirrorDomains as string[])];
    }
    for (const key of ['ratingService', 'reactionService'] as const) {
        if (input[key] !== undefined) {
            if (input[key] !== null && !isServiceKey(input[key])) {
                throw createError(400, `${key} must be a service key or null`);
            }
            result[key] = input[key] as string | null;
        }
    }
    return result;
}

const isValidRatingService = (service: HydrusService | undefined): boolean => !!service
    && service.type === SERVICE_TYPES.numericalRating
    && service.maxStars === 5
    && (service.allowsZero === true || service.minStars === 0);

const isValidReactionService = (service: HydrusService | undefined): boolean => !!service && service.type === SERVICE_TYPES.likeDislikeRating;

/* The only valid service of a kind, or null if there are none or several. */
const onlyOne = (services: HydrusService[], valid: (service: HydrusService) => boolean): string | null => {
    const matches = services.filter(valid);
    return matches.length === 1 ? matches[0].key : null;
}

/**
 * PUT /hydrus: saves the connection after checking it against Hydrus. Settings left out keep their values, or get the
 * defaults on the first save. Returns the connection's status and whether it was created.
 */
const saveConnection = async (
    db, factory: HydrusClientFactory, job: HydrusSyncJob, user: CurrentUser, body: unknown, directories: { name: string }[] = [],
): Promise<{ status: ConnectionStatus, created: boolean }> => {
    const existing = await getHydrusConnection(db);
    if (existing && existing.userID !== null && existing.userID !== user.id) {
        throw createError(403, 'Only the user linked to Hydrus can change the connection');
    }
    const input = parseConnectionBody(body);
    if (input.importDirectory && !directories.some(directory => directory.name === input.importDirectory)) {
        throw createError(400, `importDirectory: there's no directory named ${input.importDirectory} in directories.json`);
    }
    if (job.status().state === 'running') {
        throw createError(409, 'A Hydrus sync is running: wait for it to finish');
    }
    const accessKey = input.accessKey ?? existing?.accessKey;
    if (!accessKey) {
        throw createError(400, 'accessKey is required to connect to Hydrus');
    }
    const url = input.url ?? existing?.url ?? DEFAULT_URL;
    const client = factory({ url, accessKey });
    let access: HydrusAccess;
    let services: HydrusService[];
    try {
        access = await client.verifyAccessKey();
        services = await client.getServices();
    } catch (err) {
        if (err instanceof HydrusAuthError) {
            throw createError(400, err.message);
        }
        throw asHttpError(err);
    }
    const byKey = new Map(services.map(service => [service.key, service]));
    const tagServiceKeys = services.filter(service => service.type === SERVICE_TYPES.localTagDomain).map(service => service.key);

    const tagServices = input.tagServices ?? existing?.tagServices ?? tagServiceKeys;
    const badTag = tagServices.find(key => byKey.get(key)?.type !== SERVICE_TYPES.localTagDomain);
    if (badTag !== undefined) {
        throw createError(400, `${badTag} isn't a local tag service in Hydrus`);
    }
    if (tagServices.length === 0) {
        throw createError(400, 'Hydrus has no local tag services to sync');
    }
    const pushTagService = input.pushTagService
        ?? (existing && tagServices.includes(existing.pushTagService) ? existing.pushTagService : null)
        ?? (tagServices.includes(MY_TAGS_KEY) ? MY_TAGS_KEY : tagServices[0]);
    if (!tagServices.includes(pushTagService)) {
        throw createError(400, 'pushTagService must be one of tagServices');
    }
    const ratingService = input.ratingService !== undefined ? input.ratingService
        : existing ? existing.ratingService : onlyOne(services, isValidRatingService);
    if (ratingService !== null && !isValidRatingService(byKey.get(ratingService))) {
        throw createError(400, `${ratingService} isn't a numerical rating service with 0 to 5 stars`);
    }
    const reactionService = input.reactionService !== undefined ? input.reactionService
        : existing ? existing.reactionService : onlyOne(services, isValidReactionService);
    if (reactionService !== null && !isValidReactionService(byKey.get(reactionService))) {
        throw createError(400, `${reactionService} isn't a like/dislike rating service`);
    }
    const userID = input.userID ?? existing?.userID ?? user.id;
    if (!(await getUserByID(db, userID))) {
        throw createError(400, `There is no user ${userID}`);
    }

    const importDirectory = input.importDirectory !== undefined ? input.importDirectory : existing?.importDirectory ?? null;
    // null (or never set) mirrors every local file domain, worked out at each sync (specs/19-hydrus-mirror)
    const mirrorDomains = input.mirrorDomains !== undefined ? input.mirrorDomains : existing?.mirrorDomains ?? null;
    const badDomain = mirrorDomains?.find(key => byKey.get(key)?.type !== SERVICE_TYPES.localFileDomain);
    if (badDomain !== undefined) {
        throw createError(400, `mirrorDomains: ${badDomain} isn't a local file domain in Hydrus`);
    }
    const connection: HydrusConnection = { url, accessKey, userID, tagServices, pushTagService, ratingService, reactionService, importDirectory, mirrorDomains };
    await withTransaction(db, async () => {
        const removed = (existing?.tagServices ?? []).filter(key => !tagServices.includes(key));
        await deleteHydrusRecordForTagServices(db, removed);
        await setHydrusConnection(db, connection);
    });
    return {
        status: { ...toView(connection), state: 'connected', hydrusVersion: access.hydrusVersion, apiVersion: access.apiVersion, missingPermissions: missingPermissions(access) },
        created: !existing,
    };
}

/* DELETE /hydrus: removes the connection and the record. Mimi's tags and user data stay; Hydrus isn't contacted. */
const deleteConnection = async (db, job: HydrusSyncJob, user: CurrentUser): Promise<void> => {
    await requireLinkedUser(db, user);
    if (job.status().state === 'running') {
        throw createError(409, 'A Hydrus sync is running: wait for it to finish');
    }
    await withTransaction(db, async () => {
        await deleteAllHydrusRecords(db);
        await deleteHydrusConnection(db);
    });
}

/* GET /hydrus/services: Hydrus's services, for choosing settings. */
const listServices = async (db, factory: HydrusClientFactory, user: CurrentUser): Promise<HydrusService[]> => {
    const connection = await requireLinkedUser(db, user);
    return callHydrus(() => factory(connection).getServices());
}

const parseSyncBody = (body: unknown): { dryRun: boolean, media?: number[] } => {
    if (body === undefined || body === null) {
        return { dryRun: false };
    }
    if (typeof body !== 'object' || Array.isArray(body)) {
        throw createError(400, 'The request body must be a JSON object');
    }
    const unknown = Object.keys(body).filter(key => !SYNC_KEYS.includes(key));
    if (unknown.length > 0) {
        throw createError(400, `Unknown keys: ${unknown.join(', ')}`);
    }
    const { dryRun, media } = body as { dryRun?: unknown, media?: unknown };
    if (dryRun !== undefined && typeof dryRun !== 'boolean') {
        throw createError(400, 'dryRun must be true or false');
    }
    if (media !== undefined && (!Array.isArray(media) || !media.every(id => Number.isSafeInteger(id) && id > 0))) {
        throw createError(400, 'media must be an array of media IDs');
    }
    return { dryRun: dryRun === true, ...(media !== undefined ? { media: [...new Set(media as number[])] } : {}) };
}

/* POST /hydrus/sync: checks the request and Hydrus, then starts the job. */
const startSync = async (db, factory: HydrusClientFactory, job: HydrusSyncJob, user: CurrentUser, body: unknown): Promise<HydrusSyncResponse> => {
    const connection = await requireLinkedUser(db, user);
    const { dryRun, media } = parseSyncBody(body);
    if (media) {
        const existing = await getExistingMediaIDs(db, media);
        const missing = media.filter(id => !existing.has(id));
        if (missing.length > 0) {
            throw createError(400, `media contains IDs with no media: ${missing.slice(0, 20).join(', ')}`);
        }
    }
    if (job.status().state === 'running') {
        throw createError(409, 'A Hydrus sync is already running');
    }
    const client: HydrusClient = factory(connection);
    const access = await callHydrus(() => client.verifyAccessKey());
    const missing = missingPermissions(access, REQUIRED_PERMISSIONS);
    if (missing.length > 0) {
        throw createError(400, `The Hydrus access key is missing permissions: ${missing.join(', ')}`);
    }
    job.start(client, connection, { dryRun, mediaIDs: media });
    return { status: job.status(), report: job.report() };
}

/* GET /hydrus/sync: the job's status and the last report. */
const getSync = async (db, job: HydrusSyncJob, user: CurrentUser): Promise<HydrusSyncResponse> => {
    await requireLinkedUser(db, user);
    return { status: job.status(), report: job.report() };
}

export {
    requireConnection, requireLinkedUser, callHydrus, asHttpError, missingPermissions,
    getConnectionStatus, saveConnection, deleteConnection, listServices, startSync, getSync,
    ConnectionStatus, ConnectionView, DEFAULT_URL, REQUIRED_PERMISSIONS, ACTION_PERMISSIONS,
};

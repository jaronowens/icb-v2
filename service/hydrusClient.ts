/*
 * A small client for the Hydrus Client API (https://hydrusnetwork.github.io/hydrus/developer_api.html): only the calls
 * the Hydrus sync (specs/16-hydrus-integration) and loaned media (specs/18-hydrus-loaned-media) need. Uses Node's
 * global fetch.
 */
import { HydrusFileFacts, HydrusFileSighting } from '../repository/hydrusFiles';
import { HYDRUS_MIME_TYPES, isVideoType } from '../util/fileTypes';
import type { HydrusService as HydrusServiceView } from '../api-types/hydrus';

/* Service types from the Hydrus API docs, for the ones Mimi cares about. */
const SERVICE_TYPES = {
    localFileDomain: 2,
    localTagDomain: 5,
    numericalRating: 6,
    likeDislikeRating: 7,
    trash: 14,
    combinedLocalFileDomains: 21, // every local file domain, without the trash
} as const;

/* basic_permissions identifiers Mimi needs. */
const PERMISSIONS = {
    importAndDeleteFiles: 1,
    editFileTags: 2,
    searchAndFetchFiles: 3,
    editFileRatings: 9,
} as const;

const DEFAULT_TIMEOUT_MS: number = 30_000;
/* How long getFile waits for Hydrus to start answering. The body itself has no time limit, so a long video isn't cut off. */
const FILE_HEADER_TIMEOUT_MS: number = 5000;

/* One service in Hydrus, as GET /hydrus/services lists it: a wire type, in api-types/hydrus.ts. */
type HydrusService = HydrusServiceView;

interface HydrusAccess {
    name: string;
    permitsEverything: boolean;
    permissions: number[];
    apiVersion: number | null;
    hydrusVersion: number | null;
}

interface HydrusFileMetadata {
    hash: string;
    known: boolean; // false when Hydrus has never seen the hash (file_id null)
    currentFileServices: string[]; // keys of the file services the file is currently in
    importTimes: Record<string, number>; // time_imported (seconds) by current file service key, where Hydrus gives one
    storageTags: Map<string, string[]>; // current storage tags, by tag service key
    displayTags: Map<string, string[]>; // current display tags (siblings and parents applied), by tag service key
    ratings: Record<string, number | boolean | null>; // by rating service key
    mime: string | null; // null when Hydrus has never seen the file
    size: number | null;
    width: number | null;
    height: number | null;
}

type FileSort = 'imported' | 'random';

type SearchOptions = {
    tags: string[]; // Hydrus search terms, as Hydrus takes them
    fileServiceKey?: string; // the domain to search; Hydrus's default when left out
    sort: FileSort;
};

/* Tags to add and delete in one tag service. */
type TagActions = { add?: string[], delete?: string[] };

interface HydrusClient {
    verifyAccessKey(options?: { timeoutMs?: number }): Promise<HydrusAccess>;
    getServices(): Promise<HydrusService[]>;
    getMetadata(hashes: string[]): Promise<HydrusFileMetadata[]>;
    addTags(hash: string, actions: Record<string, TagActions>): Promise<void>;
    setRating(hashes: string[], serviceKey: string, value: number | boolean | null): Promise<void>;
    /* Every matching file's hash, in the sort order. */
    searchFiles(options: SearchOptions): Promise<string[]>;
    /*
     * Hydrus's answer for a file: 200, or 206 / 416 for a `range`. Waits at most timeoutMs (default 5 s) for the headers,
     * and never for the body. `signal` aborts the request, body included. Throws HydrusRequestError(404) if Hydrus
     * doesn't have the file.
     */
    getFile(hash: string, options?: { range?: string, signal?: AbortSignal, timeoutMs?: number }): Promise<Response>;
    /* Copies files into a local file domain. */
    migrateFiles(hashes: string[], fileServiceKey: string): Promise<void>;
    /* Takes files out of a file domain. In Hydrus, leaving a file in no local domain sends it to the trash. */
    deleteFiles(hashes: string[], fileServiceKey: string | null, reason: string): Promise<void>;
}

type HydrusClientSettings = { url: string, accessKey: string };
type HydrusClientFactory = (settings: HydrusClientSettings) => HydrusClient;

/* Hydrus couldn't be reached: connection refused, DNS failure or timeout. */
class HydrusUnreachableError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'HydrusUnreachableError';
    }
}

/* Hydrus refused the access key (401, 403 or 419). */
class HydrusAuthError extends Error {
    status: number;
    constructor(status: number, message: string) {
        super(message);
        this.name = 'HydrusAuthError';
        this.status = status;
    }
}

/* Any other error answer from Hydrus. */
class HydrusRequestError extends Error {
    status: number;
    constructor(status: number, message: string) {
        super(message);
        this.name = 'HydrusRequestError';
        this.status = status;
    }
}

/* Hydrus's GET parameters are JSON, percent-encoded. Strings that are plain values (keys, booleans) go as they are. */
const queryString = (params: Record<string, unknown>): string => Object.entries(params)
    .map(([key, value]) => `${key}=${encodeURIComponent(typeof value === 'string' ? value : JSON.stringify(value))}`)
    .join('&');

/* Hydrus's error bodies are JSON with an `error` field, or plain text. */
const errorText = async (res: Response): Promise<string> => {
    const text = await res.text().catch(() => '');
    try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed.error === 'string') {
            return parsed.error;
        }
    } catch {
        // not JSON
    }
    return text.trim() || res.statusText;
}

/* Current (status "0") tags by service, from a tags-by-status object. */
const currentTags = (byService: Record<string, any> | undefined, field: 'storage_tags' | 'display_tags'): Map<string, string[]> => {
    const result = new Map<string, string[]>();
    for (const [key, value] of Object.entries(byService ?? {})) {
        const tags = value?.[field]?.['0'];
        result.set(key, Array.isArray(tags) ? tags.filter(tag => typeof tag === 'string') : []);
    }
    return result;
}

const numberOrNull = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;

/* time_imported (seconds) by service key, from file_services.current. Services without a number are left out. */
const importTimes = (current: Record<string, any> | undefined): Record<string, number> => {
    const result: Record<string, number> = {};
    for (const [key, value] of Object.entries(current ?? {})) {
        const time = numberOrNull(value?.time_imported);
        if (time !== null) {
            result[key] = time;
        }
    }
    return result;
}

const parseMetadata = (item: any): HydrusFileMetadata => ({
    hash: item.hash,
    known: item.file_id !== null && item.file_id !== undefined,
    currentFileServices: Object.keys(item.file_services?.current ?? {}),
    importTimes: importTimes(item.file_services?.current),
    storageTags: currentTags(item.tags, 'storage_tags'),
    displayTags: currentTags(item.tags, 'display_tags'),
    ratings: item.ratings ?? {},
    mime: typeof item.mime === 'string' ? item.mime : null,
    size: numberOrNull(item.size),
    width: numberOrNull(item.width),
    height: numberOrNull(item.height),
});

/* Whether Hydrus has this file in a local file domain (not only in the trash, and not deleted). */
const isInLocalDomain = (meta: HydrusFileMetadata | undefined, localFileDomains: Set<string>): boolean =>
    !!meta && meta.known && meta.currentFileServices.some(key => localFileDomains.has(key));

/* The facts Mimi stores about a Hydrus file, or null when it isn't a type Mimi supports (or Hydrus doesn't know it). */
const fileFacts = (meta: HydrusFileMetadata | undefined): HydrusFileFacts | null => {
    if (!meta?.known || !meta.mime) {
        return null;
    }
    const extension = HYDRUS_MIME_TYPES[meta.mime];
    if (!extension || meta.size === null) {
        return null;
    }
    return { extension, isVideo: isVideoType(extension), width: meta.width, height: meta.height, size: meta.size };
}

/**
 * What one metadata read says about a Media row's file, for recordHydrusFiles: its facts, whether it's in a local file
 * domain, which ones, and the earliest import time among them in ms (Hydrus gives seconds). Virtual services (the
 * combined domains) are left out of both.
 */
const fileSighting = (mediaID: number, meta: HydrusFileMetadata | undefined, localFileDomains: Set<string>, seenAt: number): HydrusFileSighting => {
    const domains = meta?.known ? meta.currentFileServices.filter(key => localFileDomains.has(key)).sort() : [];
    const times = domains.map(key => meta!.importTimes[key]).filter(time => time !== undefined);
    return {
        mediaID,
        facts: fileFacts(meta),
        inHydrus: isInLocalDomain(meta, localFileDomains),
        domains,
        importedAt: times.length > 0 ? Math.min(...times) * 1000 : null,
        seenAt,
    };
}

/* Hydrus's file_sort_type values. */
const SORT_TYPES: Record<FileSort, number> = { imported: 2, random: 4 };

const parseService = (key: string, value: any): HydrusService => ({
    key,
    name: value.name,
    type: value.type,
    typePretty: value.type_pretty,
    ...(value.min_stars !== undefined ? { minStars: value.min_stars } : {}),
    ...(value.max_stars !== undefined ? { maxStars: value.max_stars } : {}),
    ...(value.allows_zero !== undefined ? { allowsZero: value.allows_zero } : {}),
});

/*
 * The services from /get_services (and the `services` object other calls attach). Hydrus 693 (API 96) sends both
 * `services_v2`, an array of services that each carry their `service_key`, and `services`, an object keyed by service
 * key. Older versions grouped lists of services by type name under `services`. All three are read; v2 wins.
 */
const parseServices = (body: any): HydrusService[] => {
    if (Array.isArray(body?.services_v2)) {
        return body.services_v2.filter(item => item?.service_key && typeof item.type === 'number')
            .map(item => parseService(item.service_key, item));
    }
    const result: HydrusService[] = [];
    for (const [key, value] of Object.entries<any>(body?.services ?? {})) {
        if (Array.isArray(value)) {
            for (const item of value) {
                if (item?.service_key && typeof item.type === 'number') {
                    result.push(parseService(item.service_key, item));
                }
            }
        } else if (value && typeof value === 'object' && typeof value.type === 'number') {
            result.push(parseService(value.service_key ?? key, value));
        }
    }
    return result;
}

const createHydrusClient = ({ url, accessKey }: HydrusClientSettings, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}): HydrusClient => {
    const base = url.replace(/\/+$/, '');

    const request = async (method: 'GET' | 'POST', path: string, params: Record<string, unknown>, timeout = timeoutMs) => {
        const target = method === 'GET' ? `${base}${path}?${queryString(params)}` : `${base}${path}`;
        let res: Response;
        try {
            res = await fetch(target, {
                method,
                headers: {
                    'Hydrus-Client-API-Access-Key': accessKey,
                    ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
                },
                body: method === 'POST' ? JSON.stringify(params) : undefined,
                signal: AbortSignal.timeout(timeout),
            });
        } catch (err) {
            const reason = (err as Error)?.name === 'TimeoutError' ? `timed out after ${timeout}ms` : (err as Error)?.message;
            throw new HydrusUnreachableError(`Hydrus at ${base} couldn't be reached: ${reason}`);
        }
        if (res.status === 401 || res.status === 403 || res.status === 419) {
            throw new HydrusAuthError(res.status, `Hydrus refused the access key: ${await errorText(res)}`);
        }
        if (!res.ok) {
            throw new HydrusRequestError(res.status, `Hydrus answered ${res.status} to ${path}: ${await errorText(res)}`);
        }
        if (method === 'POST') {
            await res.arrayBuffer().catch(() => undefined);
            return null;
        }
        try {
            return await res.json();
        } catch {
            throw new HydrusRequestError(res.status, `Hydrus sent a body that isn't JSON for ${path}`);
        }
    };

    return {
        async verifyAccessKey({ timeoutMs: timeout }: { timeoutMs?: number } = {}) {
            const body = await request('GET', '/verify_access_key', {}, timeout ?? timeoutMs);
            return {
                name: body.name,
                permitsEverything: body.permits_everything === true,
                permissions: Array.isArray(body.basic_permissions) ? body.basic_permissions : [],
                apiVersion: body.version ?? null,
                hydrusVersion: body.hydrus_version ?? null,
            };
        },
        async getServices() {
            return parseServices(await request('GET', '/get_services', {}));
        },
        async getMetadata(hashes: string[]) {
            if (hashes.length === 0) {
                return [];
            }
            const body = await request('GET', '/get_files/file_metadata', { hashes, include_services_object: false });
            return (body.metadata ?? []).map(parseMetadata);
        },
        async addTags(hash: string, actions: Record<string, TagActions>) {
            const serviceKeysToActions: Record<string, Record<string, string[]>> = {};
            for (const [key, { add = [], delete: remove = [] }] of Object.entries(actions)) {
                const entry: Record<string, string[]> = {};
                if (add.length > 0) {
                    entry['0'] = add;
                }
                if (remove.length > 0) {
                    entry['1'] = remove;
                }
                if (Object.keys(entry).length > 0) {
                    serviceKeysToActions[key] = entry;
                }
            }
            if (Object.keys(serviceKeysToActions).length === 0) {
                return;
            }
            await request('POST', '/add_tags/add_tags', { hash, service_keys_to_actions_to_tags: serviceKeysToActions });
        },
        async setRating(hashes: string[], serviceKey: string, value: number | boolean | null) {
            if (hashes.length === 0) {
                return;
            }
            await request('POST', '/edit_ratings/set_rating', { hashes, rating_service_key: serviceKey, rating: value });
        },
        async searchFiles({ tags, fileServiceKey, sort }: SearchOptions) {
            const body = await request('GET', '/get_files/search_files', {
                tags,
                ...(fileServiceKey !== undefined ? { file_service_key: fileServiceKey } : {}),
                file_sort_type: SORT_TYPES[sort],
                file_sort_asc: false,
                return_hashes: true,
                return_file_ids: false,
            });
            return Array.isArray(body.hashes) ? body.hashes.filter(hash => typeof hash === 'string') : [];
        },
        async getFile(hash: string, { range, signal, timeoutMs: timeout = FILE_HEADER_TIMEOUT_MS }: { range?: string, signal?: AbortSignal, timeoutMs?: number } = {}) {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), timeout);
            const signals = signal ? [controller.signal, signal] : [controller.signal];
            let res: Response;
            try {
                res = await fetch(`${base}/get_files/file?${queryString({ hash })}`, {
                    headers: { 'Hydrus-Client-API-Access-Key': accessKey, ...(range ? { Range: range } : {}) },
                    signal: AbortSignal.any(signals),
                });
            } catch (err) {
                const timedOut = controller.signal.aborted;
                const reason = timedOut ? `timed out after ${timeout}ms` : (err as Error)?.message;
                throw new HydrusUnreachableError(`Hydrus at ${base} couldn't be reached: ${reason}`);
            } finally {
                // the headers are in: from here only the caller's signal can stop the body
                clearTimeout(timer);
            }
            if (res.ok || res.status === 416) {
                return res;
            }
            if (res.status === 401 || res.status === 403 || res.status === 419) {
                throw new HydrusAuthError(res.status, `Hydrus refused the access key: ${await errorText(res)}`);
            }
            throw new HydrusRequestError(res.status, `Hydrus answered ${res.status} to /get_files/file: ${await errorText(res)}`);
        },
        async migrateFiles(hashes: string[], fileServiceKey: string) {
            if (hashes.length === 0) {
                return;
            }
            await request('POST', '/add_files/migrate_files', { hashes, file_service_key: fileServiceKey });
        },
        async deleteFiles(hashes: string[], fileServiceKey: string | null, reason: string) {
            if (hashes.length === 0) {
                return;
            }
            await request('POST', '/add_files/delete_files', {
                hashes,
                ...(fileServiceKey !== null ? { file_service_key: fileServiceKey } : {}),
                reason,
            });
        },
    };
}

export {
    createHydrusClient, HydrusClient, HydrusClientFactory, HydrusClientSettings, HydrusService, HydrusAccess,
    HydrusFileMetadata, TagActions, HydrusUnreachableError, HydrusAuthError, HydrusRequestError, SERVICE_TYPES, PERMISSIONS,
    FileSort, SearchOptions, isInLocalDomain, fileFacts, fileSighting, FILE_HEADER_TIMEOUT_MS,
};

/*
 * A small client for the Hydrus Client API (https://hydrusnetwork.github.io/hydrus/developer_api.html): only the calls
 * the Hydrus sync needs (specs/16-hydrus-integration). Uses Node's global fetch.
 */

/* Service types from the Hydrus API docs, for the ones Mimi cares about. */
const SERVICE_TYPES = {
    localFileDomain: 2,
    localTagDomain: 5,
    numericalRating: 6,
    likeDislikeRating: 7,
    trash: 14,
} as const;

/* basic_permissions identifiers the sync needs. */
const PERMISSIONS = {
    editFileTags: 2,
    searchAndFetchFiles: 3,
    editFileRatings: 9,
} as const;

const DEFAULT_TIMEOUT_MS: number = 30_000;

interface HydrusService {
    key: string;
    name: string;
    type: number;
    typePretty: string;
    minStars?: number; // numerical rating services only
    maxStars?: number;
    allowsZero?: boolean;
}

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
    storageTags: Map<string, string[]>; // current storage tags, by tag service key
    displayTags: Map<string, string[]>; // current display tags (siblings and parents applied), by tag service key
    ratings: Record<string, number | boolean | null>; // by rating service key
}

/* Tags to add and delete in one tag service. */
type TagActions = { add?: string[], delete?: string[] };

interface HydrusClient {
    verifyAccessKey(options?: { timeoutMs?: number }): Promise<HydrusAccess>;
    getServices(): Promise<HydrusService[]>;
    getMetadata(hashes: string[]): Promise<HydrusFileMetadata[]>;
    addTags(hash: string, actions: Record<string, TagActions>): Promise<void>;
    setRating(hashes: string[], serviceKey: string, value: number | boolean | null): Promise<void>;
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

const parseMetadata = (item: any): HydrusFileMetadata => ({
    hash: item.hash,
    known: item.file_id !== null && item.file_id !== undefined,
    currentFileServices: Object.keys(item.file_services?.current ?? {}),
    storageTags: currentTags(item.tags, 'storage_tags'),
    displayTags: currentTags(item.tags, 'display_tags'),
    ratings: item.ratings ?? {},
});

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
    };
}

export {
    createHydrusClient, HydrusClient, HydrusClientFactory, HydrusClientSettings, HydrusService, HydrusAccess,
    HydrusFileMetadata, TagActions, HydrusUnreachableError, HydrusAuthError, HydrusRequestError, SERVICE_TYPES, PERMISSIONS,
};

/*
 * Apps (specs/13-user-data; decisions are in specs/13-user-data/implementation.md): a user's installed apps, each app's
 * per-media JSON and its documents. The server stores these and doesn't interpret them.
 * Every function takes the caller, which the authenticate middleware puts on res.locals.user, and every query is
 * scoped to that user. Writes run inside withTransaction, so read-merge-write sequences are atomic.
 */
import createError from 'http-errors';
import { AppMediaChange, InstalledApp } from '../entity/userData';
import type { AppMediaByID, AppMediaPage, AppDocument, AppDocumentKey } from '../api-types/apps';
import { CurrentUser } from '../entity/user';
import {
    UserAppRow, getUserApps, getUserApp, insertUserApp, updateUserApp, deleteUserApp, getNextUserAppPosition,
    setUserAppPositions, getAppMediaData, getAppMediaPage, upsertAppMediaData, deleteAppMediaDataForApp,
    listAppDocuments, getAppDocument, upsertAppDocument, deleteAppDocument, deleteAppDocumentsForApp,
} from '../repository/apps';
import { getExistingMediaIDs } from '../repository/collections';
import { parseBody } from '../util/body';
import { parseAppID, parseIdList } from '../util/queryParams';
import { withTransaction } from '../util/transaction';

const MAX_JSON_BYTES = 64 * 1024;
const MAX_BATCH = 5000;
const MAX_IDS = 5000;
const DEFAULT_PAGE_SIZE = 500;
const MAX_REPORTED_BAD = 20;
const KEY_PATTERN = /^[a-z0-9_./-]{1,128}$/;
const PREFIX_PATTERN = /^[a-z0-9_./-]{0,128}$/;

type AppData = Record<string, unknown>;
type BadEntry = { index: number, mediaID: unknown, error: string };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/* Strict query parsing: only `allowed` names, each a single string. Returns the query as strings. */
const parseQuery = (query: unknown, allowed: string[]): Record<string, string> => {
    const params = (query ?? {}) as Record<string, unknown>;
    for (const key of Object.keys(params)) {
        if (!allowed.includes(key)) {
            throw createError(400, `Unknown parameter: ${key}. Allowed: ${allowed.join(', ')}`);
        }
        if (typeof params[key] !== 'string') {
            throw createError(400, `${key} must be a single string`);
        }
    }
    return params as Record<string, string>;
}

/**
 * Checks a value an app stores: at most 64 KiB as JSON (413), and, for an object, no top-level key that starts with `$`
 * (reserved for future query operators) or is `__proto__` (400). Nested keys are free.
 */
const checkStoredValue = (value: unknown, what: string): string => {
    if (isPlainObject(value)) {
        const bad = Object.keys(value).find(key => key.startsWith('$') || key === '__proto__');
        if (bad !== undefined) {
            throw createError(400, `${what}: top-level keys can't start with "$" or be "__proto__": ${JSON.stringify(bad)}`);
        }
    }
    const json = JSON.stringify(value);
    if (Buffer.byteLength(json) > MAX_JSON_BYTES) {
        throw createError(413, `${what} can be at most 64 KiB as JSON`);
    }
    return json;
}

/* Document key: 1 to 128 of a-z 0-9 _ . / -, no leading or trailing "/", no empty segments, no "." or ".." segments. */
const parseDocumentKey = (raw: unknown): string => {
    if (typeof raw !== 'string' || !KEY_PATTERN.test(raw)) {
        throw createError(400, 'A document key is 1 to 128 characters: a-z, 0-9, _, ., / and -');
    }
    const segments = raw.split('/');
    if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
        throw createError(400, 'A document key can\'t start or end with "/" or have empty, "." or ".." segments');
    }
    return raw;
}

const parseMediaIDValue = (raw: unknown): number | null =>
    typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 ? raw : null;

const toApp = (row: UserAppRow): InstalledApp => ({
    appID: row.appID,
    enabled: !!row.enabled,
    settings: JSON.parse(row.settings),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
});

/* Installed apps */

/* The caller's installed apps in their order. */
const listApps = async (db, user: CurrentUser): Promise<InstalledApp[]> => {
    return (await getUserApps(db, user.id)).map(toApp);
}

/**
 * Installs an app or updates it. A new app is enabled, has no settings and goes to the end of the list. `settings`
 * replaces the old settings whole. Returns the app and whether it was created.
 */
const installOrUpdateApp = async (db, user: CurrentUser, rawAppID: unknown, body: unknown): Promise<{ app: InstalledApp, created: boolean }> => {
    const appID = parseAppID(rawAppID);
    const fields = parseBody(body, ['enabled', 'settings']);
    if (fields.enabled !== undefined && typeof fields.enabled !== 'boolean') {
        throw createError(400, 'enabled must be true or false');
    }
    let settings: string | undefined;
    if (fields.settings !== undefined) {
        if (!isPlainObject(fields.settings)) {
            throw createError(400, 'settings must be a JSON object');
        }
        settings = checkStoredValue(fields.settings, 'settings');
    }
    return withTransaction(db, async () => {
        const existing = await getUserApp(db, user.id, appID);
        const now = Date.now();
        if (existing) {
            await updateUserApp(db, user.id, appID, {
                enabled: fields.enabled as boolean | undefined,
                settings,
                // always moves forward, so two edits in the same millisecond still change it
                updatedAt: Math.max(now, existing.updatedAt + 1),
            });
        } else {
            await insertUserApp(db, {
                userID: user.id,
                appID,
                enabled: (fields.enabled as boolean | undefined) ?? true,
                position: await getNextUserAppPosition(db, user.id),
                settings: settings ?? '{}',
                now,
            });
        }
        // just written above, in this transaction
        return { app: toApp((await getUserApp(db, user.id, appID))!), created: !existing };
    });
}

/* Sets the order of the caller's apps. `order` must be exactly their installed app IDs, each once. */
const reorderApps = async (db, user: CurrentUser, body: unknown): Promise<void> => {
    const fields = parseBody(body, ['order']);
    if (!Array.isArray(fields.order)) {
        throw createError(400, 'order must be an array of app IDs');
    }
    const order = fields.order.map(parseAppID);
    await withTransaction(db, async () => {
        const owned = (await getUserApps(db, user.id)).map(row => row.appID);
        const ownedSet = new Set(owned);
        if (new Set(order).size !== order.length) {
            throw createError(400, 'order lists an app more than once');
        }
        const unknown = order.filter(id => !ownedSet.has(id));
        if (unknown.length > 0) {
            throw createError(400, `order contains apps that aren't installed: ${unknown.slice(0, MAX_REPORTED_BAD).join(', ')}`);
        }
        if (order.length !== owned.length) {
            throw createError(400, 'order must include every one of your installed apps');
        }
        await setUserAppPositions(db, user.id, order);
    });
}

/**
 * Uninstalls an app (404 if it isn't installed) and keeps its data. With `purge`, also deletes the caller's media data
 * and documents for the app, and succeeds even if the app isn't installed, since data can outlive an installation.
 */
const uninstallApp = async (db, user: CurrentUser, rawAppID: unknown, purge: boolean): Promise<void> => {
    const appID = parseAppID(rawAppID);
    await withTransaction(db, async () => {
        const removed = await deleteUserApp(db, user.id, appID);
        if (!removed && !purge) {
            throw createError(404, `App "${appID}" is not installed`);
        }
        if (purge) {
            await deleteAppMediaDataForApp(db, user.id, appID);
            await deleteAppDocumentsForApp(db, user.id, appID);
        }
    });
}

/* ?purge=true|false on DELETE /user/apps/:appID. Anything else, including other parameters, is a 400. */
const parsePurge = (query: unknown): boolean => {
    const params = parseQuery(query, ['purge']);
    if (params.purge === undefined) {
        return false;
    }
    if (params.purge !== 'true' && params.purge !== 'false') {
        throw createError(400, 'purge must be true or false');
    }
    return params.purge === 'true';
}

/* App media data */

/* Throws a 400 listing up to 20 of the IDs that name no Media row. */
const assertMediaExist = async (db, mediaIDs: number[]): Promise<void> => {
    const existing = await getExistingMediaIDs(db, mediaIDs);
    const missing = mediaIDs.filter(id => !existing.has(id));
    if (missing.length > 0) {
        const shown = missing.slice(0, MAX_REPORTED_BAD).join(', ');
        throw createError(400, `ids contains media that don't exist: ${shown}${missing.length > MAX_REPORTED_BAD ? ', ...' : ''}`);
    }
}

const parseWholeNumberParam = (raw: string, name: string, min: number): number => {
    const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(value) || value < min) {
        throw createError(400, `${name} must be a whole number of ${min} or more`);
    }
    return value;
}

/**
 * Reads an app's data for the caller. With `ids`: `{ "<id>": data }` for every id asked (`{}` for ones with no data), and
 * a 400 for an id that names no Media row. Without: `{ items, next }`, a page of up to `limit` (default 500, max 5,000)
 * entries after the media ID `after`; `next` is the last ID returned if there may be more, else null.
 */
const getAppMedia = async (db, user: CurrentUser, rawAppID: unknown, query: unknown): Promise<AppMediaByID | AppMediaPage> => {
    const appID = parseAppID(rawAppID);
    const params = parseQuery(query, ['ids', 'limit', 'after']);
    if (params.ids !== undefined) {
        if (params.limit !== undefined || params.after !== undefined) {
            throw createError(400, 'limit and after can\'t be used with ids');
        }
        const ids = parseIdList(params.ids, MAX_IDS);
        await assertMediaExist(db, ids);
        const found = new Map((await getAppMediaData(db, user.id, appID, ids)).map(row => [row.mediaID, JSON.parse(row.data)]));
        const result: Record<string, AppData> = {};
        for (const id of ids) {
            result[id] = found.get(id) ?? {};
        }
        return result;
    }
    const limit = params.limit === undefined ? DEFAULT_PAGE_SIZE : parseWholeNumberParam(params.limit, 'limit', 1);
    if (limit > MAX_IDS) {
        throw createError(400, `limit can be at most ${MAX_IDS}`);
    }
    const after = params.after === undefined ? 0 : parseWholeNumberParam(params.after, 'after', 0);
    // one extra row tells whether another page follows
    const rows = await getAppMediaPage(db, user.id, appID, after, limit + 1);
    const page = rows.slice(0, limit);
    const items: Record<string, AppData> = {};
    for (const row of page) {
        items[row.mediaID] = JSON.parse(row.data);
    }
    return { items, next: rows.length > limit ? page[page.length - 1].mediaID : null };
}

/* One media node's data for an app: `{}` if there is none, a 404 if the media doesn't exist. */
const getAppMediaItem = async (db, user: CurrentUser, rawAppID: unknown, mediaID: number): Promise<AppData> => {
    const appID = parseAppID(rawAppID);
    if (!(await getExistingMediaIDs(db, [mediaID])).has(mediaID)) {
        throw createError(404, `Media ${mediaID} not found`);
    }
    const [row] = await getAppMediaData(db, user.id, appID, [mediaID]);
    return row ? JSON.parse(row.data) : {};
}

/* Throws a 400 for a batch that is invalid, listing up to 20 bad entries as { index, mediaID, error }. */
const throwBadEntries = (bad: BadEntry[]): never => {
    const shown = bad.slice(0, MAX_REPORTED_BAD);
    const more = bad.length > shown.length ? ` (and ${bad.length - shown.length} more)` : '';
    throw createError(400, `Invalid entries${more}: ${JSON.stringify(shown)}`, { entries: shown });
}

/* Checks one entry's shape. Returns the problem, or null if it's fine. Whether the media exists is checked later. */
const entryProblem = (entry: unknown): string | null => {
    if (!isPlainObject(entry)) {
        return 'must be an object';
    }
    const unknownKey = Object.keys(entry).find(key => !['mediaID', 'set', 'inc'].includes(key));
    if (unknownKey !== undefined) {
        return `unknown field "${unknownKey}"; allowed fields: mediaID, set, inc`;
    }
    if (parseMediaIDValue(entry.mediaID) === null) {
        return 'mediaID must be a positive integer';
    }
    if (entry.set === undefined && entry.inc === undefined) {
        return 'needs at least one of set, inc';
    }
    const reserved = (key: string) => key.startsWith('$') || key === '__proto__';
    if (entry.set !== undefined) {
        if (!isPlainObject(entry.set)) {
            return 'set must be an object';
        }
        const bad = Object.keys(entry.set).find(reserved);
        if (bad !== undefined) {
            return `set: top-level keys can't start with "$" or be "__proto__": ${JSON.stringify(bad)}`;
        }
    }
    if (entry.inc !== undefined) {
        if (!isPlainObject(entry.inc)) {
            return 'inc must be an object';
        }
        for (const [key, value] of Object.entries(entry.inc)) {
            if (reserved(key)) {
                return `inc: top-level keys can't start with "$" or be "__proto__": ${JSON.stringify(key)}`;
            }
            if (typeof value !== 'number' || !Number.isFinite(value)) {
                return `inc.${key} must be a finite number`;
            }
        }
        const both = isPlainObject(entry.set) ? Object.keys(entry.inc).find(key => key in (entry.set as object)) : undefined;
        if (both !== undefined) {
            return `"${both}" is in both set and inc`;
        }
    }
    return null;
}

/**
 * Applies a batch of { mediaID, set?, inc? } changes to the caller's data for an app, and returns the resulting data
 * as { "<mediaID>": data }. `set` shallow-merges (a null value removes the key), then `inc` adds to numeric keys (a
 * missing key counts as 0). Entries are checked before anything is written; the merge runs in one transaction, so a
 * failure (a non-numeric value to inc, a result over 64 KiB) writes nothing, and concurrent increments all count.
 */
const patchAppMedia = async (db, user: CurrentUser, rawAppID: unknown, body: unknown): Promise<Record<string, AppData>> => {
    const appID = parseAppID(rawAppID);
    if (!Array.isArray(body)) {
        throw createError(400, 'The request body must be a JSON array of { mediaID, set?, inc? }');
    }
    if (body.length > MAX_BATCH) {
        throw createError(400, `A batch can have at most ${MAX_BATCH} entries`);
    }
    const bad: BadEntry[] = [];
    const seen = new Set<number>();
    body.forEach((entry, index) => {
        let problem = entryProblem(entry);
        const mediaID = (entry as { mediaID?: unknown } | null)?.mediaID;
        if (problem === null) {
            if (seen.has(mediaID as number)) {
                problem = 'mediaID appears more than once in the batch';
            }
            seen.add(mediaID as number);
        }
        if (problem !== null) {
            bad.push({ index, mediaID: mediaID ?? null, error: problem });
        }
    });
    if (bad.length > 0) {
        throwBadEntries(bad);
    }
    const changes = body as AppMediaChange[];
    return withTransaction(db, async () => {
        const existing = await getExistingMediaIDs(db, changes.map(change => change.mediaID));
        changes.forEach((change, index) => {
            if (!existing.has(change.mediaID)) {
                bad.push({ index, mediaID: change.mediaID, error: 'media not found' });
            }
        });
        if (bad.length > 0) {
            throwBadEntries(bad);
        }
        const current = new Map((await getAppMediaData(db, user.id, appID, changes.map(change => change.mediaID)))
            .map(row => [row.mediaID, JSON.parse(row.data) as AppData]));
        const now = Date.now();
        const result: Record<string, AppData> = {};
        for (const [index, change] of changes.entries()) {
            const data: AppData = { ...(current.get(change.mediaID) ?? {}) };
            for (const [key, value] of Object.entries(change.set ?? {})) {
                if (value === null) {
                    delete data[key];
                } else {
                    data[key] = value;
                }
            }
            for (const [key, amount] of Object.entries(change.inc ?? {})) {
                const old = data[key] ?? 0;
                if (typeof old !== 'number') {
                    throwBadEntries([{ index, mediaID: change.mediaID, error: `can't inc "${key}": its value isn't a number` }]);
                }
                const total = (old as number) + amount;
                if (!Number.isFinite(total)) {
                    throwBadEntries([{ index, mediaID: change.mediaID, error: `inc "${key}" gives a number that's too large` }]);
                }
                data[key] = total;
            }
            let json: string;
            try {
                json = checkStoredValue(data, `Media ${change.mediaID}'s data`);
            } catch (err) {
                // the 413 and the $-key 400 name the media, but not the entry
                err.message = `Entry ${index}: ${err.message}`;
                throw err;
            }
            await upsertAppMediaData(db, user.id, appID, change.mediaID, json, now);
            result[change.mediaID] = data;
        }
        return result;
    });
}

/* Documents */

/* The caller's document keys for an app, sorted, optionally only those starting with ?prefix=. */
const listDocuments = async (db, user: CurrentUser, rawAppID: unknown, query: unknown): Promise<AppDocumentKey[]> => {
    const appID = parseAppID(rawAppID);
    const { prefix } = parseQuery(query, ['prefix']);
    if (prefix !== undefined && !PREFIX_PATTERN.test(prefix)) {
        throw createError(400, 'prefix can be at most 128 characters: a-z, 0-9, _, ., / and -');
    }
    return listAppDocuments(db, user.id, appID, prefix ?? '');
}

const getDocument = async (db, user: CurrentUser, rawAppID: unknown, rawKey: unknown): Promise<AppDocument> => {
    const appID = parseAppID(rawAppID);
    const key = parseDocumentKey(rawKey);
    const row = await getAppDocument(db, user.id, appID, key);
    if (!row) {
        throw createError(404, `Document "${key}" not found`);
    }
    return { key: row.key, data: JSON.parse(row.data), createdAt: row.createdAt, updatedAt: row.updatedAt };
}

/** Creates or replaces a document. `value` is any JSON value, but not undefined (no body was sent). */
const putDocument = async (db, user: CurrentUser, rawAppID: unknown, rawKey: unknown, value: unknown): Promise<{ created: boolean, document: AppDocument }> => {
    const appID = parseAppID(rawAppID);
    const key = parseDocumentKey(rawKey);
    if (value === undefined) {
        throw createError(400, 'The request body must be a JSON value (send Content-Type: application/json)');
    }
    const json = checkStoredValue(value, 'A document');
    return withTransaction(db, async () => {
        const existing = await getAppDocument(db, user.id, appID, key);
        await upsertAppDocument(db, user.id, appID, key, json, Date.now());
        return { created: !existing, document: await getDocument(db, user, appID, key) };
    });
}

const deleteDocument = async (db, user: CurrentUser, rawAppID: unknown, rawKey: unknown): Promise<void> => {
    const appID = parseAppID(rawAppID);
    const key = parseDocumentKey(rawKey);
    const removed = await withTransaction(db, () => deleteAppDocument(db, user.id, appID, key));
    if (!removed) {
        throw createError(404, `Document "${key}" not found`);
    }
}

export {
    listApps,
    installOrUpdateApp,
    reorderApps,
    uninstallApp,
    parsePurge,
    getAppMedia,
    getAppMediaItem,
    patchAppMedia,
    listDocuments,
    getDocument,
    putDocument,
    deleteDocument,
    parseDocumentKey,
};

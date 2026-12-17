/*
 * Saved searches (specs/13-user-data; decisions are in specs/13-user-data/implementation.md).
 * A saved search is a named GET /media query, stored as normalized JSON. Every function takes the caller, which the
 * authenticate middleware puts on res.locals.user, and every lookup is scoped to them: another user's search is a 404.
 */
import createError from 'http-errors';
import { MediaNode } from '../entity/mediaNode';
import { TagQuery } from '../entity/mediaSearch';
import { CurrentUser } from '../entity/user';
import { SavedQuery, SavedSearch } from '../entity/userData';
import {
    SavedSearchRow, getSavedSearch, getSavedSearchesForUser, insertSavedSearch, updateSavedSearchRow,
    deleteSavedSearchRow, savedSearchNameTaken, getNextSavedSearchPosition, getSavedSearchIDsForUser,
    setSavedSearchPositions, getAllSavedQueriesWithTags, setSavedSearchQuery,
} from '../repository/savedSearches';
import { getExistingTagNames } from '../repository/tags';
import { parseBody } from '../util/body';
import { parseMediaSearch, parseTagQuery, savedQueryToRaw, storedQueryToRaw, serializeMediaSearch } from '../util/queryParams';
import { withTransaction } from '../util/transaction';
import { parseName, parseDescription, parseID } from './collectionService';
import { searchMediaNodes, Page } from './mediaService';

const MAX_REPORTED_BAD_IDS = 20;
const FIELDS = ['name', 'description', 'query'];

/**
 * Validates a saved query and returns its normalized form (what's stored). It must be a JSON object whose keys are
 * GET /media filters or `sort`: `tags` an array, every other value a string. Then it goes through parseMediaSearch (which
 * refuses `include` and `apps` here) and back out through serializeMediaSearch. Throws a 400.
 */
const parseQuery = (raw: unknown): SavedQuery => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        throw createError(400, 'query must be a JSON object');
    }
    for (const [key, value] of Object.entries(raw)) {
        if (key === 'tags') {
            if (!Array.isArray(value)) {
                throw createError(400, 'query.tags must be a JSON array');
            }
        } else if (typeof value !== 'string') {
            throw createError(400, `query.${key} must be a string`);
        }
    }
    const { search } = parseMediaSearch(savedQueryToRaw(raw as SavedQuery), { allowIncludes: false });
    return serializeMediaSearch(search);
}

/* The distinct tag names a (normalized) saved query mentions, negated ones without the `-`. */
const queryTagNames = (query: SavedQuery): string[] => {
    if (!Array.isArray(query.tags)) {
        return [];
    }
    const names = parseTagQuery(JSON.stringify(query.tags)).flat().map(term => term.name);
    return [...new Set(names)];
}

const toSavedSearch = (row: SavedSearchRow): SavedSearch => ({
    id: row.id,
    name: row.name,
    description: row.description,
    query: JSON.parse(row.query),
    position: row.position,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
});

/* The search with `unknownTags` added: the query's tags that aren't in Tags (deleted, or never created). One lookup. */
const withUnknownTags = async (db, row: SavedSearchRow): Promise<SavedSearch> => {
    const search = toSavedSearch(row);
    const names = queryTagNames(search.query);
    const existing = await getExistingTagNames(db, names);
    search.unknownTags = names.filter(name => !existing.has(name));
    return search;
}

/* The caller's search, or a 404 (the same for a missing one and someone else's). */
const findSearch = async (db, user: CurrentUser, id: number): Promise<SavedSearchRow> => {
    const row = await getSavedSearch(db, user.id, id);
    if (!row) {
        throw createError(404, `Saved search ${id} not found`);
    }
    return row;
}

const assertNameFree = async (db, user: CurrentUser, name: string, exceptID?: number): Promise<void> => {
    if (await savedSearchNameTaken(db, user.id, name, exceptID)) {
        throw createError(409, `You already have a saved search named "${name}"`);
    }
}

/* The caller's saved searches in their order. */
const listSearches = async (db, user: CurrentUser): Promise<SavedSearch[]> => {
    return (await getSavedSearchesForUser(db, user.id)).map(toSavedSearch);
}

const getSearch = async (db, user: CurrentUser, id: number): Promise<SavedSearch> => {
    return withUnknownTags(db, await findSearch(db, user, id));
}

/* Creates a search at the end of the caller's list. `name` and `query` are required (`{}` is a valid query). */
const createSearch = async (db, user: CurrentUser, body: unknown): Promise<SavedSearch> => {
    const fields = parseBody(body, FIELDS);
    for (const required of ['name', 'query']) {
        if (fields[required] === undefined) {
            throw createError(400, `${required} is required`);
        }
    }
    const name = parseName(fields.name);
    const description = fields.description === undefined ? null : parseDescription(fields.description);
    const query = parseQuery(fields.query);
    const id = await withTransaction(db, async () => {
        // checked inside the lock, so two creates with one name can't both pass
        await assertNameFree(db, user, name);
        return insertSavedSearch(db, {
            userID: user.id,
            name,
            description,
            query: JSON.stringify(query),
            position: await getNextSavedSearchPosition(db, user.id),
            now: Date.now(),
        });
    });
    return getSearch(db, user, id);
}

/* Changes the fields present in the body and leaves the rest. `query` replaces the whole stored query. */
const updateSearch = async (db, user: CurrentUser, id: number, body: unknown): Promise<SavedSearch> => {
    const fields = parseBody(body, FIELDS);
    if (Object.keys(fields).length === 0) {
        throw createError(400, `Provide at least one of: ${FIELDS.join(', ')}`);
    }
    const name = fields.name === undefined ? undefined : parseName(fields.name);
    const description = fields.description === undefined ? undefined : parseDescription(fields.description);
    const query = fields.query === undefined ? undefined : parseQuery(fields.query);
    await withTransaction(db, async () => {
        const row = await findSearch(db, user, id);
        if (name !== undefined) {
            await assertNameFree(db, user, name, id);
        }
        await updateSavedSearchRow(db, user.id, id, {
            name,
            description,
            query: query === undefined ? undefined : JSON.stringify(query),
            // always moves forward, so two edits in the same millisecond still change it
            updatedAt: Math.max(Date.now(), row.updatedAt + 1),
        });
    });
    return getSearch(db, user, id);
}

/* Sets the order of the caller's list. `order` must be exactly their search IDs, each once. */
const reorderSearches = async (db, user: CurrentUser, body: unknown): Promise<void> => {
    const fields = parseBody(body, ['order']);
    if (!Array.isArray(fields.order)) {
        throw createError(400, 'order must be an array of saved search IDs');
    }
    const order = fields.order.map(id => parseID(id, 'order: each ID'));
    await withTransaction(db, async () => {
        const owned = await getSavedSearchIDsForUser(db, user.id);
        const ownedSet = new Set(owned);
        if (new Set(order).size !== order.length) {
            throw createError(400, 'order lists a saved search more than once');
        }
        const unknown = order.filter(id => !ownedSet.has(id));
        if (unknown.length > 0) {
            throw createError(400, `order contains IDs that aren't your saved searches: ${unknown.slice(0, MAX_REPORTED_BAD_IDS).join(', ')}`);
        }
        if (order.length !== owned.length) {
            throw createError(400, 'order must include every one of your saved searches');
        }
        await setSavedSearchPositions(db, user.id, order);
    });
}

const deleteSearch = async (db, user: CurrentUser, id: number): Promise<void> => {
    await withTransaction(db, async () => {
        if (!(await deleteSavedSearchRow(db, user.id, id))) {
            throw createError(404, `Saved search ${id} not found`);
        }
    });
}

/**
 * Runs a saved search as GET /media would, answering one page as { total, items } (specs/19-hydrus-mirror). The
 * request's own query parameters are laid over the saved ones: a key on the request replaces the saved key whole (`tags`
 * included), so `?include=user`, `?count=20` or `?offset=100` apply to this run only.
 */
const runSearch = async (db, user: CurrentUser, id: number, rawQuery: Record<string, unknown>): Promise<Page<MediaNode>> => {
    return searchMediaNodes(db, user, await mergedSearchQuery(db, user, id, rawQuery));
}

/*
 * The caller's saved search `id` as raw GET /media parameters, with `rawQuery` laid over it: a key in `rawQuery`
 * replaces the saved key whole. Throws a 404 for a search that isn't the caller's. Also used for the matchup pool.
 */
const mergedSearchQuery = async (db, user: CurrentUser, id: number, rawQuery: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const row = await findSearch(db, user, id);
    return { ...storedQueryToRaw(JSON.parse(row.query)), ...rawQuery };
}

/* A stable key for an OR group: its terms in any order give the same key. */
const groupKey = (group: TagQuery[number]): string => {
    return JSON.stringify(group.map(term => `${term.negated ? '-' : ''}${term.name}`).sort());
}

/**
 * Rewrites every saved search that uses the tag `oldName` (of every user: tags are global) to use `newName`, in plain and
 * negated terms. Terms that become duplicates within an OR group are merged, and so are groups that become identical.
 * `updatedAt` is left alone, since the user didn't edit the search. A merge can leave a contradiction (`a` and `-a`);
 * that's what the merge means, so it stays.
 *
 * Doesn't open a transaction: it runs inside the caller's (renameOrMergeTag), so the rename and the rewrite commit together.
 */
const renameTagInSavedSearches = async (db, oldName: string, newName: string): Promise<void> => {
    for (const { id, query: json } of await getAllSavedQueriesWithTags(db)) {
        const query: SavedQuery = JSON.parse(json);
        if (!Array.isArray(query.tags)) {
            continue;
        }
        const groups = parseTagQuery(JSON.stringify(query.tags));
        if (!groups.some(group => group.some(term => term.name === oldName))) {
            continue;
        }
        const seenGroups = new Set<string>();
        const renamed: TagQuery = [];
        for (const group of groups) {
            const seenTerms = new Set<string>();
            const terms = group
                .map(term => term.name === oldName ? { ...term, name: newName } : term)
                .filter(term => {
                    const key = `${term.negated}:${term.name}`;
                    return seenTerms.has(key) ? false : !!seenTerms.add(key);
                });
            const key = groupKey(terms);
            if (!seenGroups.has(key)) {
                seenGroups.add(key);
                renamed.push(terms);
            }
        }
        // the same serializer as stored queries, so the format stays one
        const { tags } = serializeMediaSearch({ tags: renamed });
        await setSavedSearchQuery(db, id, JSON.stringify({ ...query, tags }));
    }
}

export {
    mergedSearchQuery,
    listSearches,
    getSearch,
    createSearch,
    updateSearch,
    reorderSearches,
    deleteSearch,
    runSearch,
    renameTagInSavedSearches,
};

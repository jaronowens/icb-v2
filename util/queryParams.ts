import createError from 'http-errors';
import { TagTerm, TagQuery, MediaSearch, MediaSort, MediaIncludes, RangeItem } from '../entity/mediaSearch';
import { Reaction, SavedQuery } from '../entity/userData';
import { normalizeTag } from './tags';
import { supportedFileTypes, EXTENSION_ALIASES } from './fileTypes';

/**
 * Parses a query parameter holding a JSON-URL-encoded array of strings, the scheme the Hydrus Client API uses
 * (specs/08-hydrus-research/API/General Information.md). Express has already URL-decoded the value, so this only
 * parses the JSON. Throws a 400 if the parameter is missing, isn't a single string, or isn't a JSON string array.
 */
const parseJsonStringArray = (raw: unknown, name: string): string[] => {
    if (raw === undefined) {
        throw createError(400, `${name} is required: a JSON-URL-encoded array of strings`);
    }
    // the extended query parser turns ?name[]=a or ?name=a&name=b into arrays or objects
    if (typeof raw !== 'string') {
        throw createError(400, `${name} must be a single JSON-URL-encoded array of strings`);
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw createError(400, `${name} is not valid JSON`);
    }
    if (!Array.isArray(parsed) || !parsed.every(item => typeof item === 'string')) {
        throw createError(400, `${name} must be a JSON array of strings`);
    }
    return parsed;
}

const MAX_TAG_TERMS = 100;
// The filters and sort: what a saved search can store
const SEARCH_PARAMS = ['name', 'extension', 'isVideo', 'hash', 'tags', 'fileSource', 'domain', 'count', 'reaction', 'rating',
    'picks', 'views', 'chances', 'sort'];
// What to attach to each result. Not stored in saved searches, since they don't change which media match
const INCLUDE_PARAMS = ['include', 'apps'];
// How results are returned: what to attach, and which page (specs/19-hydrus-mirror). Never stored in a saved search
const RESULT_PARAMS = [...INCLUDE_PARAMS, 'offset'];
const MAX_RATING = 5;
/* The most items one GET /media page holds, and how many it holds when `count` is left out (specs/19-hydrus-mirror). */
const MAX_COUNT = 500;
const DEFAULT_COUNT = 100;
const SORTS: MediaSort[] = ['id', 'newest', 'rating', 'picks', 'views', 'chances', 'rank'];
const FILE_SOURCES = ['local', 'hydrus'];
const INCLUDES = ['user', 'rank'];
/* App IDs the server keeps for itself. `order` would clash with PUT /user/apps/order. */
const RESERVED_APP_IDS = ['core', 'user', 'order'];

/**
 * Parses one tag term: trimmed, a leading `-` means negated, the rest is normalized like a stored tag name.
 * Throws a 400 if nothing is left, or if it still starts with `-` (no stored tag can).
 */
const parseTagTerm = (raw: unknown): TagTerm => {
    if (typeof raw !== 'string') {
        throw createError(400, 'tags: each term must be a string');
    }
    const trimmed = raw.trim();
    const negated = trimmed.startsWith('-');
    let name: string;
    try {
        name = normalizeTag(negated ? trimmed.slice(1) : trimmed);
    } catch {
        throw createError(400, `tags: invalid term ${JSON.stringify(raw)}`);
    }
    if (name.startsWith('-')) {
        throw createError(400, `tags: a term can't start with "-" after the negation: ${JSON.stringify(raw)}`);
    }
    return { name, negated };
}

/**
 * Parses the tags parameter: a JSON array that is the AND of its items, each a string or a one-level array of strings
 * (an OR group). Any string can start with `-` to negate it. `[]` gives an empty query. Throws a 400 if it's malformed
 * or has more than 100 terms.
 */
const parseTagQuery = (raw: unknown): TagQuery => {
    if (typeof raw !== 'string') {
        throw createError(400, 'tags must be a single JSON-URL-encoded array');
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw createError(400, 'tags is not valid JSON');
    }
    if (!Array.isArray(parsed)) {
        throw createError(400, 'tags must be a JSON array');
    }
    let termCount = 0;
    const query: TagQuery = parsed.map(item => {
        let terms: unknown[];
        if (Array.isArray(item)) {
            if (item.length === 0) {
                throw createError(400, 'tags: an OR group can\'t be empty');
            }
            terms = item;
        } else if (typeof item === 'string') {
            terms = [item];
        } else {
            throw createError(400, 'tags: each item must be a string or an array of strings');
        }
        termCount += terms.length;
        if (termCount > MAX_TAG_TERMS) {
            throw createError(400, `tags: at most ${MAX_TAG_TERMS} terms are allowed`);
        }
        return terms.map(parseTagTerm);
    });
    return query;
}

const parseExtension = (raw: string): string[] => {
    const extension = raw.toLowerCase();
    if (!supportedFileTypes.includes(extension)) {
        throw createError(400, `extension must be one of: ${supportedFileTypes.join(', ')}`);
    }
    return EXTENSION_ALIASES.find(group => group.includes(extension)) ?? [extension];
}

const parseIsVideo = (raw: string): boolean => {
    if (raw !== 'true' && raw !== 'false') {
        throw createError(400, 'isVideo must be true or false');
    }
    return raw === 'true';
}

const parseHash = (raw: string): string => {
    const match = /^(?:sha256:)?([0-9a-f]{64})$/i.exec(raw);
    if (!match) {
        throw createError(400, 'hash must be 64 hex digits, optionally prefixed with sha256:');
    }
    return match[1].toLowerCase();
}

const parseCount = (raw: string): number => {
    const count = /^[1-9]\d*$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(count) || count > MAX_COUNT) {
        throw createError(400, `count must be a whole number from 1 to ${MAX_COUNT}`);
    }
    return count;
}

const parseOffset = (raw: string): number => {
    const offset = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(offset)) {
        throw createError(400, 'offset must be a whole number');
    }
    return offset;
}

const parseFileSource = (raw: string): 'local' | 'hydrus' => {
    if (!FILE_SOURCES.includes(raw)) {
        throw createError(400, `fileSource must be one of: ${FILE_SOURCES.join(', ')}`);
    }
    return raw as 'local' | 'hydrus';
}

/* domain: a comma list of Hydrus service keys. Not checked against Hydrus: GET /media never calls it. */
const parseDomains = (raw: string): string[] => {
    const keys = splitList(raw, 'domain');
    if (keys.some(key => key.length > 256)) {
        throw createError(400, 'domain: a service key is at most 256 characters');
    }
    return unique(keys);
}

/* Splits a comma list. Throws a 400 for an empty item, so `a,,b`, `a,` and `,a` are all mistakes rather than quietly ignored. */
const splitList = (raw: string, name: string): string[] => {
    const items = raw.split(',');
    if (items.some(item => item === '')) {
        throw createError(400, `${name} must be a comma-separated list with no empty items`);
    }
    return items;
}

const unique = <T>(items: T[]): T[] => [...new Set(items)];

/* reaction: a list of like, dislike and none. Items are ORed. */
const parseReaction = (raw: string): (Reaction | 'none')[] => {
    const items = splitList(raw, 'reaction');
    for (const item of items) {
        if (item !== 'like' && item !== 'dislike' && item !== 'none') {
            throw createError(400, `reaction items must be like, dislike or none: ${JSON.stringify(item)}`);
        }
    }
    return unique(items) as (Reaction | 'none')[];
}

/* A whole number from a string of digits, or a 400. `limit` is the highest value allowed (none for counters). */
const parseWholeNumber = (raw: string, name: string, limit?: number): number => {
    const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(value)) {
        throw createError(400, `${name}: ${JSON.stringify(raw)} is not a whole number of 0 or more`);
    }
    if (limit !== undefined && value > limit) {
        throw createError(400, `${name}: ${value} is above the maximum of ${limit}`);
    }
    return value;
}

/**
 * Parses a list of ranges for rating, picks, views or chances. Items are ORed: `N`, `N-M` (inclusive), `N-` (N or more) and,
 * where `allowNone` is set, `none`. Throws a 400 for anything else, or for min above max.
 */
const parseRangeList = (raw: string, name: string, allowNone: boolean, limit?: number): RangeItem[] => {
    return splitList(raw, name).map((item): RangeItem => {
        if (item === 'none') {
            if (!allowNone) {
                throw createError(400, `${name} doesn't accept "none"`);
            }
            return 'none';
        }
        const match = /^(\d+)(?:(-)(\d*))?$/.exec(item);
        if (!match) {
            throw createError(400, `${name} items must be N, N-M or N-${allowNone ? ' or none' : ''}: ${JSON.stringify(item)}`);
        }
        const min = parseWholeNumber(match[1], name, limit);
        if (match[2] === undefined) {
            return { min, max: min };
        }
        if (match[3] === '') {
            return { min, max: null };
        }
        const max = parseWholeNumber(match[3], name, limit);
        if (min > max) {
            throw createError(400, `${name}: the minimum is above the maximum in ${JSON.stringify(item)}`);
        }
        return { min, max };
    });
}

const parseSort = (raw: string): MediaSort => {
    if (!SORTS.includes(raw as MediaSort)) {
        throw createError(400, `sort must be one of: ${SORTS.join(', ')}`);
    }
    return raw as MediaSort;
}

/**
 * Parses an app ID: lowercase letters, digits and `-`, 1 to 32 characters. Throws a 400 if it's invalid or reserved.
 * Takes `unknown` so route params and body fields can go straight in.
 */
const parseAppID = (raw: unknown): string => {
    if (typeof raw !== 'string' || !/^[a-z0-9-]{1,32}$/.test(raw)) {
        throw createError(400, 'An app ID is 1 to 32 characters: lowercase letters, digits and -');
    }
    if (RESERVED_APP_IDS.includes(raw)) {
        throw createError(400, `"${raw}" is reserved and can't be an app ID`);
    }
    return raw;
}

/* include: a comma list of user and rank, in any order. */
const parseInclude = (raw: string): { user: boolean, rank: boolean } => {
    const items = splitList(raw, 'include');
    const bad = items.filter(item => !INCLUDES.includes(item));
    if (bad.length > 0) {
        throw createError(400, `include must be a comma list of: ${INCLUDES.join(', ')}`);
    }
    return { user: items.includes('user'), rank: items.includes('rank') };
}

/* apps: `*` for every app that has data, or a comma list of app IDs. */
const parseApps = (raw: string): string[] | '*' => {
    if (raw === '*') {
        return '*';
    }
    return unique(splitList(raw, 'apps').map(parseAppID));
}

/**
 * Parses a comma-separated list of media (or other) IDs: positive whole numbers, each once, 1 to `max` of them.
 * Throws a 400 otherwise. The order given is kept.
 */
const parseIdList = (raw: unknown, max: number): number[] => {
    if (typeof raw !== 'string' || raw === '') {
        throw createError(400, 'ids must be a comma-separated list of positive whole numbers');
    }
    const ids = splitList(raw, 'ids').map(item => {
        const id = /^[1-9]\d*$/.test(item) ? Number(item) : NaN;
        if (!Number.isSafeInteger(id)) {
            throw createError(400, `ids: ${JSON.stringify(item)} is not a positive whole number`);
        }
        return id;
    });
    if (ids.length > max) {
        throw createError(400, `ids: at most ${max} are allowed`);
    }
    if (new Set(ids).size !== ids.length) {
        throw createError(400, 'ids: each id may appear only once');
    }
    return ids;
}

/**
 * Parses the GET /media query parameters (specs/09-tags, specs/13-user-data). Every parameter given must be one
 * non-empty string, and unknown parameters are rejected so a typo can't quietly return everything. Throws a 400 naming
 * the parameter.
 * `include` and `apps` say how to return results, not which media match, so they're only accepted with
 * `allowIncludes`. A saved search's query passes false.
 */
const parseMediaSearch = (
    query: Record<string, unknown>,
    { allowIncludes }: { allowIncludes: boolean }
): { search: MediaSearch, includes: MediaIncludes, offset: number } => {
    const allowed = allowIncludes ? [...SEARCH_PARAMS, ...RESULT_PARAMS] : SEARCH_PARAMS;
    for (const key of Object.keys(query)) {
        if (!allowIncludes && RESULT_PARAMS.includes(key)) {
            throw createError(400, `${key} isn't allowed here: it changes how results are returned, not which media match`);
        }
        if (!allowed.includes(key)) {
            throw createError(400, `Unknown parameter: ${key}. Allowed: ${allowed.join(', ')}`);
        }
        // the extended query parser turns ?name[]=a or ?name=a&name=b into arrays or objects
        if (typeof query[key] !== 'string' || query[key] === '') {
            throw createError(400, `${key} must be a single non-empty string`);
        }
    }
    const search: MediaSearch = {};
    if (query.name !== undefined) {
        search.name = query.name as string;
    }
    if (query.extension !== undefined) {
        search.extensions = parseExtension(query.extension as string);
    }
    if (query.isVideo !== undefined) {
        search.isVideo = parseIsVideo(query.isVideo as string);
    }
    if (query.hash !== undefined) {
        search.hash = parseHash(query.hash as string);
    }
    if (query.tags !== undefined) {
        const tags = parseTagQuery(query.tags);
        if (tags.length > 0) {
            search.tags = tags;
        }
    }
    if (query.fileSource !== undefined) {
        search.fileSource = parseFileSource(query.fileSource as string);
    }
    if (query.domain !== undefined) {
        search.domains = parseDomains(query.domain as string);
    }
    if (query.count !== undefined) {
        search.count = parseCount(query.count as string);
    }
    if (query.reaction !== undefined) {
        search.reaction = parseReaction(query.reaction as string);
    }
    if (query.rating !== undefined) {
        search.rating = parseRangeList(query.rating as string, 'rating', true, MAX_RATING);
    }
    if (query.picks !== undefined) {
        search.picks = parseRangeList(query.picks as string, 'picks', false);
    }
    if (query.views !== undefined) {
        search.views = parseRangeList(query.views as string, 'views', false);
    }
    if (query.chances !== undefined) {
        search.chances = parseRangeList(query.chances as string, 'chances', false);
    }
    if (query.sort !== undefined) {
        search.sort = parseSort(query.sort as string);
    }
    const includes: MediaIncludes = { user: false, rank: false, apps: null };
    if (query.include !== undefined) {
        Object.assign(includes, parseInclude(query.include as string));
    }
    if (query.apps !== undefined) {
        includes.apps = parseApps(query.apps as string);
    }
    const offset = query.offset === undefined ? 0 : parseOffset(query.offset as string);
    return { search, includes, offset };
}

const serializeRange = (item: RangeItem): string => {
    if (item === 'none') {
        return item;
    }
    if (item.max === null) {
        return `${item.min}-`;
    }
    return item.max === item.min ? `${item.min}` : `${item.min}-${item.max}`;
}

/**
 * The inverse of parseMediaSearch for a saved search: the normalized query that parses back to the same `search`.
 * Fields that aren't in `search` are left out. `tags` is the JSON array itself (negated terms keep their `-`, a group
 * of one is a bare string), and every other value is a string. The extension is the first name in its alias group.
 */
const serializeMediaSearch = (search: MediaSearch): SavedQuery => {
    const query: SavedQuery = {};
    if (search.name !== undefined) {
        query.name = search.name;
    }
    if (search.extensions !== undefined) {
        query.extension = search.extensions[0];
    }
    if (search.isVideo !== undefined) {
        query.isVideo = String(search.isVideo);
    }
    if (search.hash !== undefined) {
        query.hash = search.hash;
    }
    if (search.tags !== undefined) {
        query.tags = search.tags.map(group => {
            const terms = group.map(term => `${term.negated ? '-' : ''}${term.name}`);
            return terms.length === 1 ? terms[0] : terms;
        });
    }
    if (search.fileSource !== undefined) {
        query.fileSource = search.fileSource;
    }
    if (search.domains !== undefined) {
        query.domain = search.domains.join(',');
    }
    if (search.count !== undefined) {
        query.count = String(search.count);
    }
    if (search.reaction !== undefined) {
        query.reaction = search.reaction.join(',');
    }
    for (const key of ['rating', 'picks', 'views', 'chances'] as const) {
        if (search[key] !== undefined) {
            query[key] = search[key].map(serializeRange).join(',');
        }
    }
    if (search.sort !== undefined) {
        query.sort = search.sort;
    }
    return query;
}

/**
 * A saved query as the raw query parameters GET /media receives: `tags` becomes its JSON text. Other values are passed
 * as they are, so a value of the wrong type is still rejected by parseMediaSearch.
 */
const savedQueryToRaw = (query: SavedQuery): Record<string, string> => {
    const raw: Record<string, string> = {};
    for (const [key, value] of Object.entries(query)) {
        raw[key] = key === 'tags' && Array.isArray(value) ? JSON.stringify(value) : value as string;
    }
    return raw;
}

/*
 * A stored saved query as the parameters to run it with. A count saved before the cap existed (specs/19-hydrus-mirror)
 * runs as the cap, rather than failing every run; saving a new one over the cap is still a 400.
 */
const storedQueryToRaw = (query: SavedQuery): Record<string, string> => {
    const raw = savedQueryToRaw(query);
    if (/^\d+$/.test(raw.count ?? '') && Number(raw.count) > MAX_COUNT) {
        raw.count = String(MAX_COUNT);
    }
    return raw;
}

export {
    INCLUDE_PARAMS,
    MAX_COUNT,
    DEFAULT_COUNT,
    parseJsonStringArray,
    parseTagQuery,
    parseMediaSearch,
    serializeMediaSearch,
    savedQueryToRaw,
    storedQueryToRaw,
    parseAppID,
    parseIdList,
    parseHash,
};

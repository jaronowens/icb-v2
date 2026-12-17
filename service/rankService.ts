/*
 * Tag ranking (specs/trueskill): comparisons, tag affinities, matchmaking, exclusions and agreement with ratings.
 * Comparisons are the source of truth; TagAffinities is a cache that a rebuild replays from them. Every function that
 * acts for a user takes the caller. Nothing here touches views, chances or picks: the comparison app sends those.
 */
import createError from 'http-errors';
import { CurrentUser } from '../entity/user';
import { Agreement, AgreementItem, Comparison, ComparisonResult, RankExclusions, TagAffinityView } from '../entity/rank';
import {
    ComparisonRow, TagOrder,
    insertComparison, getRecentComparisons, getAllComparisons, deleteComparison, getComparedWith,
    getUserIDsComparingMedia, getUserIDsComparingTags, repointComparisons,
    getAffinities, upsertAffinities, deleteAffinitiesForUser, deleteAffinitiesForTag, listAffinities,
    getExclusions, replaceExclusions, renameExclusionPattern,
    getRankState, setRankState, markStale,
    getEligibleTags, getRatedWithRankScores, deleteRankDataForUser,
} from '../repository/rank';
import { getExistingMediaIDs } from '../repository/collections';
import { getMedia } from '../repository/media';
import { isHydrusActive } from './fileSource';
import {
    MODEL_VERSION, LOWER_BOUND_Z, EPSILON, ANCHOR_SAMPLE, OPPONENT_SAMPLE, RECENT_MATCHUPS, MATCHUP_TRIES,
    MIN_POOL_TAGS, MAX_EXCLUSIONS, applyComparison, winProbability, meanSigmaSq, withoutShared, normalizePattern,
} from './rankModel';
import { parseMediaSearch } from '../util/queryParams';
import { parseBody } from '../util/body';
import { withTransaction } from '../util/transaction';

const RESULTS: ComparisonResult[] = ['left', 'right', 'draw'];
const TAG_ORDERS: TagOrder[] = ['confident', 'affinity', 'uncertain'];
const DEFAULT_LIST_COUNT = 50;
const MAX_LIST_COUNT = 1000;
const DEFAULT_AGREEMENT_COUNT = 10;
const MAX_AGREEMENT_COUNT = 100;
const MIN_AGREEMENT_ITEMS = 10;

const toComparison = (row: ComparisonRow): Comparison => ({
    id: row.id,
    left: row.leftMediaID,
    right: row.rightMediaID,
    result: row.result,
    createdAt: row.createdAt,
});

/* Throws a 400 unless every key of `query` is in `allowed`. */
const checkParams = (query: Record<string, unknown>, allowed: string[]): void => {
    for (const key of Object.keys(query)) {
        if (!allowed.includes(key)) {
            throw createError(400, `Unknown parameter: ${key}. Allowed: ${allowed.join(', ')}`);
        }
    }
}

/* A count parameter: a whole number from 1 to `max`, or `fallback` when it's left out. */
const parseListCount = (raw: unknown, fallback: number, max: number): number => {
    if (raw === undefined) {
        return fallback;
    }
    if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw) || Number(raw) > max) {
        throw createError(400, `count must be a whole number from 1 to ${max}`);
    }
    return Number(raw);
}

// Rebuilds and freshness

/* Replays every comparison of the user, oldest first, into fresh affinities. Runs inside the caller's transaction. */
const rebuildInTransaction = async (db, userID: number): Promise<void> => {
    const comparisons = await getAllComparisons(db, userID);
    const mediaIDs = [...new Set(comparisons.flatMap(c => [c.leftMediaID, c.rightMediaID]))];
    const existing = await getExistingMediaIDs(db, mediaIDs);
    const tags = await getEligibleTags(db, userID, [...existing]);
    const affinities = new Map();
    for (const c of comparisons) {
        // comparisons of deleted media are kept, so the history isn't rewritten, but they teach nothing now
        if (!existing.has(c.leftMediaID) || !existing.has(c.rightMediaID)) {
            continue;
        }
        // getEligibleTags maps every ID it's given, and both IDs exist
        applyComparison(affinities, tags.get(c.leftMediaID)!, tags.get(c.rightMediaID)!, c.result);
    }
    await deleteAffinitiesForUser(db, userID);
    await upsertAffinities(db, userID, affinities, [...affinities.keys()]);
    await setRankState(db, userID, MODEL_VERSION, false);
}

/* Whether the user's affinities need a rebuild before use: marked stale, or built with other model constants. */
const needsRebuild = async (db, userID: number): Promise<boolean> => {
    const state = await getRankState(db, userID);
    return !!state && (state.stale === 1 || state.modelVersion !== MODEL_VERSION);
}

/* Rebuilds inside the caller's transaction if the affinities are stale. */
const refreshInTransaction = async (db, userID: number): Promise<void> => {
    if (await needsRebuild(db, userID)) {
        await rebuildInTransaction(db, userID);
    }
}

/*
 * Makes sure the caller's affinities are current before they're read: rebuilds them if they were marked stale or
 * built with other model constants. Cheap when there's nothing to do. Used by /rank and by GET /media's rank sorts.
 */
const ensureFresh = async (db, user: CurrentUser): Promise<void> => {
    if (await needsRebuild(db, user.id)) {
        await withTransaction(db, () => refreshInTransaction(db, user.id));
    }
}

/* POST /rank/rebuild: replays every comparison of the caller now. */
const rebuild = async (db, user: CurrentUser): Promise<void> => {
    await withTransaction(db, () => rebuildInTransaction(db, user.id));
}

// Comparisons

/*
 * POST /rank/comparisons: stores `{ left, right, result }` and applies it to the caller's affinities. Throws a 400
 * for a bad body or the same media on both sides, and a 404 for media that doesn't exist.
 */
const recordComparison = async (db, user: CurrentUser, body: unknown): Promise<Comparison> => {
    const raw = parseBody(body, ['left', 'right', 'result']);
    for (const side of ['left', 'right']) {
        if (!Number.isSafeInteger(raw[side]) || (raw[side] as number) < 1) {
            throw createError(400, `${side} must be a media ID (a positive whole number)`);
        }
    }
    if (!RESULTS.includes(raw.result as ComparisonResult)) {
        throw createError(400, `result must be one of: ${RESULTS.join(', ')}`);
    }
    const left = raw.left as number;
    const right = raw.right as number;
    const result = raw.result as ComparisonResult;
    if (left === right) {
        throw createError(400, 'left and right must be different media');
    }
    return withTransaction(db, async () => {
        const existing = await getExistingMediaIDs(db, [left, right]);
        const missing = [left, right].filter(id => !existing.has(id));
        if (missing.length > 0) {
            throw createError(404, `Media not found: ${missing.join(', ')}`);
        }
        // a pending rebuild first, so the new comparison lands on current affinities
        await refreshInTransaction(db, user.id);
        const createdAt = Date.now();
        const id = await insertComparison(db, user.id, left, right, result, createdAt);
        const tags = await getEligibleTags(db, user.id, [left, right]);
        // getEligibleTags maps every ID it's given
        const leftTags = tags.get(left)!;
        const rightTags = tags.get(right)!;
        const tagIDs = [...new Set([...leftTags, ...rightTags])];
        const affinities = await getAffinities(db, user.id, tagIDs);
        const changed = applyComparison(affinities, leftTags, rightTags, result);
        await upsertAffinities(db, user.id, affinities, changed);
        await setRankState(db, user.id, MODEL_VERSION, false);
        return { id, left, right, result, createdAt };
    });
}

/* GET /rank/comparisons: the caller's comparisons, newest first. */
const listComparisons = async (db, user: CurrentUser, query: Record<string, unknown>): Promise<Comparison[]> => {
    checkParams(query, ['count']);
    const count = parseListCount(query.count, DEFAULT_LIST_COUNT, MAX_LIST_COUNT);
    return (await getRecentComparisons(db, user.id, count)).map(toComparison);
}

/* DELETE /rank/comparisons/latest: removes the caller's newest comparison and rebuilds. 404 if there's none. */
const undoLatest = async (db, user: CurrentUser): Promise<Comparison> => {
    return withTransaction(db, async () => {
        const [latest] = await getRecentComparisons(db, user.id, 1);
        if (!latest) {
            throw createError(404, 'There is no comparison to undo');
        }
        await deleteComparison(db, latest.id);
        await rebuildInTransaction(db, user.id);
        return toComparison(latest);
    });
}

// Tags and exclusions

/* GET /rank/tags: the caller's eligible tags that have an affinity. */
const listTagAffinities = async (db, user: CurrentUser, query: Record<string, unknown>): Promise<TagAffinityView[]> => {
    checkParams(query, ['count', 'order', 'reverse']);
    const count = parseListCount(query.count, DEFAULT_LIST_COUNT, MAX_LIST_COUNT);
    const order = (query.order ?? 'confident') as TagOrder;
    if (!TAG_ORDERS.includes(order)) {
        throw createError(400, `order must be one of: ${TAG_ORDERS.join(', ')}`);
    }
    if (query.reverse !== undefined && query.reverse !== 'true' && query.reverse !== 'false') {
        throw createError(400, 'reverse must be true or false');
    }
    await ensureFresh(db, user);
    const rows = await listAffinities(db, user.id, order, query.reverse === 'true', count);
    return rows.map(row => ({
        name: row.name,
        affinity: row.mu,
        sigma: row.sigma,
        lowerBound: row.mu - LOWER_BOUND_Z * row.sigma,
        comparisons: row.comparisons,
    }));
}

const getRankExclusions = async (db, user: CurrentUser): Promise<RankExclusions> => {
    return { patterns: await getExclusions(db, user.id) };
}

/* PUT /rank/exclusions: replaces the caller's list with `{ patterns }` and rebuilds their affinities. */
const putRankExclusions = async (db, user: CurrentUser, body: unknown): Promise<void> => {
    const raw = parseBody(body, ['patterns']);
    if (!Array.isArray(raw.patterns)) {
        throw createError(400, 'patterns must be an array of tag names and namespace prefixes ending in ":"');
    }
    const patterns = [...new Set(raw.patterns.map(normalizePattern))].sort();
    if (patterns.length > MAX_EXCLUSIONS) {
        throw createError(400, `At most ${MAX_EXCLUSIONS} patterns`);
    }
    await withTransaction(db, async () => {
        await replaceExclusions(db, user.id, patterns);
        await rebuildInTransaction(db, user.id);
    });
}

// Matchmaking

type Random = () => number;
type MatchupOptions = { random?: Random, epsilon?: number };

/* Recent matchup media per database connection and user, so separate databases (tests) never share them. */
const recentByDb = new WeakMap<object, Map<number, number[]>>();

const recentFor = (db, userID: number): number[] => {
    let byUser = recentByDb.get(db);
    if (!byUser) {
        byUser = new Map();
        recentByDb.set(db, byUser);
    }
    let recent = byUser.get(userID);
    if (!recent) {
        recent = [];
        byUser.set(userID, recent);
    }
    return recent;
}

const remember = (db, userID: number, ids: number[]): void => {
    const recent = recentFor(db, userID);
    recent.push(...ids);
    recent.splice(0, Math.max(0, recent.length - 2 * RECENT_MATCHUPS));
}

/* Up to `n` distinct items of `items`, chosen at random (a partial Fisher-Yates shuffle of a copy). */
const sample = <T>(items: T[], n: number, random: Random): T[] => {
    const copy = [...items];
    const count = Math.min(n, copy.length);
    for (let i = 0; i < count; i++) {
        const j = i + Math.floor(random() * (copy.length - i));
        [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy.slice(0, count);
}

/* The item of `items` with the highest `score`, ties broken at random. undefined for no items. */
const best = <T>(items: T[], score: (item: T) => number, random: Random): T | undefined => {
    let top: T[] = [];
    let topScore = -Infinity;
    for (const item of items) {
        const s = score(item);
        if (s > topScore) {
            top = [item];
            topScore = s;
        } else if (s === topScore) {
            top.push(item);
        }
    }
    return top.length === 0 ? undefined : top[Math.floor(random() * top.length)];
}

/*
 * The pool's media IDs: images (never videos) with a file, local or loaned from Hydrus (specs/19-hydrus-mirror), matching
 * the GET /media filters in `rawQuery`, with at least MIN_POOL_TAGS eligible tags, and those tags. `sort` and `count` are
 * ignored; `isVideo=true` gives an empty pool.
 */
const matchupPool = async (db, userID: number, rawQuery: Record<string, unknown>): Promise<Map<number, number[]>> => {
    const { search } = parseMediaSearch(rawQuery, { allowIncludes: false });
    if (search.isVideo === true) {
        return new Map();
    }
    delete search.sort;
    delete search.count;
    search.isVideo = false;
    const ids: number[] = (await getMedia(db, search, { userID, hydrusActive: await isHydrusActive(db) })).map(row => row.id);
    const tags = await getEligibleTags(db, userID, ids);
    return new Map([...tags].filter(([, tagIDs]) => tagIDs.length >= MIN_POOL_TAGS));
}

/*
 * GET /rank/matchup: two media from the pool whose answer should teach the most, and the predicted chance that the
 * first wins. `rawQuery` is GET /media filters (a saved search already laid under them by the route). Throws a 409
 * when no pair can be made. `options` lets tests fix the random source and the exploration rate.
 */
const getMatchup = async (
    db, user: CurrentUser, rawQuery: Record<string, unknown>, options: MatchupOptions = {},
): Promise<{ left: number, right: number, winProbability: number }> => {
    const random = options.random ?? Math.random;
    const epsilon = options.epsilon ?? EPSILON;
    await ensureFresh(db, user);
    const pool = await matchupPool(db, user.id, rawQuery);
    if (pool.size < 2) {
        throw createError(409, 'The pool has fewer than 2 images with enough tags to compare');
    }
    const ids = [...pool.keys()];
    const affinities = await getAffinities(db, user.id);
    const recent = new Set(recentFor(db, user.id));
    const compared = new Map<number, Set<number>>();
    const comparedWith = async (id: number): Promise<Set<number>> => {
        let ids = compared.get(id);
        if (!ids) {
            ids = await getComparedWith(db, user.id, id);
            compared.set(id, ids);
        }
        return ids;
    };
    // every ID used below comes from the pool's own keys
    const tagsOf = (id: number): number[] => pool.get(id)!;
    const teachable = (a: number, b: number) => {
        const [l, r] = withoutShared(tagsOf(a), tagsOf(b));
        return l.length > 0 && r.length > 0;
    };

    const score = (anchor: number, id: number) => {
        const p = winProbability(affinities, tagsOf(anchor), tagsOf(id));
        const [l, r] = withoutShared(tagsOf(anchor), tagsOf(id));
        return (1 - Math.abs(2 * p - 1)) * meanSigmaSq(affinities, [...l, ...r]);
    };
    const sigmaSq = (id: number) => meanSigmaSq(affinities, tagsOf(id));

    // One try as the spec describes: maybe a random pair (exploration), otherwise the most uncertain anchor of a
    // sample and its best opponent from another sample. Items from the recent matchups are left out.
    const tryPair = async (): Promise<[number, number] | null> => {
        if (random() < epsilon) {
            const [a, b] = sample(ids, 2, random);
            const ok = !recent.has(a) && !recent.has(b) && teachable(a, b) && !(await comparedWith(a)).has(b);
            return ok ? [a, b] : null;
        }
        const anchors = sample(ids, ANCHOR_SAMPLE, random);
        const fresh = anchors.filter(id => !recent.has(id));
        const anchor = best(fresh.length > 0 ? fresh : anchors, sigmaSq, random);
        if (anchor === undefined) {
            return null;
        }
        const done = await comparedWith(anchor);
        const opponents = sample(ids.filter(id => id !== anchor), OPPONENT_SAMPLE, random)
            .filter(id => !recent.has(id) && !done.has(id) && teachable(anchor, id));
        const opponent = best(opponents, id => score(anchor, id), random);
        return opponent === undefined ? null : [anchor, opponent];
    };

    // The last resort when every try failed: recent items are allowed again, and every sampled anchor is tried, most
    // uncertain first, against the whole pool, so a 409 means no uncompared pair is left (in a pool up to the sample).
    const lastResort = async (): Promise<[number, number] | null> => {
        const anchors = sample(ids, ANCHOR_SAMPLE, random).sort((a, b) => sigmaSq(b) - sigmaSq(a));
        for (const anchor of anchors) {
            const done = await comparedWith(anchor);
            const opponent = best(ids.filter(id => id !== anchor && !done.has(id) && teachable(anchor, id)), id => score(anchor, id), random);
            if (opponent !== undefined) {
                return [anchor, opponent];
            }
        }
        return null;
    };

    let pair: [number, number] | null = null;
    for (let i = 0; i < MATCHUP_TRIES && !pair; i++) {
        pair = await tryPair();
    }
    pair ??= await lastResort();
    if (!pair) {
        throw createError(409, 'No pair left to compare in this pool');
    }
    const [left, right] = random() < 0.5 ? pair : [pair[1], pair[0]];
    remember(db, user.id, [left, right]);
    return { left, right, winProbability: winProbability(affinities, tagsOf(left), tagsOf(right)) };
}

// Agreement with ratings

/* 1-based ranks of `values`, ties given their average rank. */
const averageRanks = (values: number[]): number[] => {
    const order = values.map((value, index) => ({ value, index })).sort((a, b) => a.value - b.value);
    const ranks = new Array<number>(values.length);
    for (let i = 0; i < order.length;) {
        let j = i;
        while (j + 1 < order.length && order[j + 1].value === order[i].value) {
            j++;
        }
        const rank = (i + j) / 2 + 1;
        for (let k = i; k <= j; k++) {
            ranks[order[k].index] = rank;
        }
        i = j + 1;
    }
    return ranks;
}

/* Pearson correlation of two equal-length lists; null if either doesn't vary. */
const pearson = (x: number[], y: number[]): number | null => {
    const mean = (v: number[]) => v.reduce((s, n) => s + n, 0) / v.length;
    const mx = mean(x);
    const my = mean(y);
    let sxy = 0, sxx = 0, syy = 0;
    for (let i = 0; i < x.length; i++) {
        sxy += (x[i] - mx) * (y[i] - my);
        sxx += (x[i] - mx) ** 2;
        syy += (y[i] - my) ** 2;
    }
    return sxx === 0 || syy === 0 ? null : sxy / Math.sqrt(sxx * syy);
}

/*
 * GET /rank/agreement: compares rank scores with star ratings over the caller's media that have both. Spearman
 * correlation, and the items where the two disagree most, by percentile rank.
 */
const getAgreement = async (db, user: CurrentUser, query: Record<string, unknown>): Promise<Agreement> => {
    checkParams(query, ['count']);
    const count = parseListCount(query.count, DEFAULT_AGREEMENT_COUNT, MAX_AGREEMENT_COUNT);
    await ensureFresh(db, user);
    const rows = await getRatedWithRankScores(db, user.id);
    const n = rows.length;
    const ratingRanks = averageRanks(rows.map(row => row.rating));
    const scoreRanks = averageRanks(rows.map(row => row.rankScore));
    const percentile = (rank: number) => n > 1 ? (rank - 1) / (n - 1) : 0.5;
    const items: AgreementItem[] = rows.map((row, i) => ({
        mediaID: row.mediaID,
        rating: row.rating,
        rankScore: row.rankScore,
        residual: percentile(ratingRanks[i]) - percentile(scoreRanks[i]),
    }));
    return {
        items: n,
        correlation: n < MIN_AGREEMENT_ITEMS ? null : pearson(ratingRanks, scoreRanks),
        aboveModel: items.filter(item => item.residual > 0)
            .sort((a, b) => b.residual - a.residual || a.mediaID - b.mediaID).slice(0, count),
        belowModel: items.filter(item => item.residual < 0)
            .sort((a, b) => a.residual - b.residual || a.mediaID - b.mediaID).slice(0, count),
    };
}

// Hooks for other services. Each runs inside the caller's transaction.

/* A tag was renamed (not merged): exclusion patterns follow it. Affinities are keyed by tag ID, so they're unchanged. */
const onTagRenamed = async (db, oldName: string, newName: string): Promise<void> => {
    await renameExclusionPattern(db, oldName, newName);
}

/*
 * A tag is about to be merged into another. Call before its links move. Users with a comparison touching either tag
 * are marked stale, and so are users whose exclusions now name the surviving tag. The old tag's affinities go.
 */
const beforeTagMerged = async (db, oldTagID: number, oldName: string, survivorTagID: number, survivorName: string): Promise<void> => {
    const users = await getUserIDsComparingTags(db, [oldTagID, survivorTagID]);
    const rewritten = await renameExclusionPattern(db, oldName, survivorName);
    await markStale(db, [...users, ...rewritten], MODEL_VERSION);
    await deleteAffinitiesForTag(db, oldTagID);
}

/* A tag is about to be deleted. Call before its links go. Exclusion patterns naming it are kept. */
const beforeTagDeleted = async (db, tagID: number): Promise<void> => {
    await markStale(db, await getUserIDsComparingTags(db, [tagID]), MODEL_VERSION);
    await deleteAffinitiesForTag(db, tagID);
}

/* A Media row is being deleted: its comparisons are kept (skipped in replay), and the users who made them rebuild. */
const onMediaDeleted = async (db, mediaID: number): Promise<void> => {
    await markStale(db, await getUserIDsComparingMedia(db, [mediaID]), MODEL_VERSION);
}

/*
 * These media items' tags changed (links added or removed). Replay reads each item's current tags, so every user with
 * a comparison involving them rebuilds before their affinities are next read.
 */
const onMediaTagsChanged = async (db, mediaIDs: number[]): Promise<void> => {
    if (mediaIDs.length === 0) {
        return;
    }
    await markStale(db, await getUserIDsComparingMedia(db, mediaIDs), MODEL_VERSION);
}

/*
 * Media `fromID` is being merged into `toID` (decision F): comparisons point at the survivor, and any that would
 * compare it with itself are deleted. Nothing merges media yet; this is ready for the near-match work.
 */
const mergeRankDataForMedia = async (db, fromID: number, toID: number): Promise<void> => {
    await markStale(db, await getUserIDsComparingMedia(db, [fromID]), MODEL_VERSION);
    await repointComparisons(db, fromID, toID);
}

export {
    ensureFresh, rebuild, recordComparison, listComparisons, undoLatest, listTagAffinities,
    getRankExclusions, putRankExclusions, getMatchup, getAgreement,
    onTagRenamed, beforeTagMerged, beforeTagDeleted, onMediaDeleted, onMediaTagsChanged, mergeRankDataForMedia, deleteRankDataForUser,
    averageRanks, MatchupOptions,
};

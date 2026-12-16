/*
 * Tag ranking tables (specs/trueskill): Comparisons, TagAffinities, RankExclusions and RankState. Plain SQL with every
 * value bound; only fixed SQL text is interpolated. None of these open a transaction: service/rankService.ts runs
 * writes inside withTransaction.
 */
import { chunk } from '../util/chunk';
import { Affinity, ComparisonResult } from '../entity/rank';

type ComparisonRow = {
    id: number,
    userID: number,
    leftMediaID: number,
    rightMediaID: number,
    result: ComparisonResult,
    createdAt: number,
};

type TagOrder = 'confident' | 'affinity' | 'uncertain';

/*
 * True when the tag name `nameExpr` is excluded for the user bound to the one `?`: a pattern names it, or is a prefix
 * ending in ':' that it starts with. substr, not LIKE: tag names can contain '_' and '%'.
 * service/rankModel.ts isExcluded is the same rule in TypeScript; the two must stay in step.
 */
const excludedSQL = (nameExpr: string): string => `EXISTS (
    SELECT 1 FROM RankExclusions rx
    WHERE rx.userID = ?
      AND (rx.pattern = ${nameExpr}
           OR (substr(rx.pattern, -1) = ':' AND substr(${nameExpr}, 1, length(rx.pattern)) = rx.pattern)))`;

/*
 * A media item's rank score: the mean affinity of its eligible tags, a tag with no affinity counting as 0 (neutral),
 * or NULL when none of its eligible tags has one. `mediaExpr` is fixed SQL naming the media ID. Binds the user twice.
 * The one definition of the rank score: GET /media, matchups and agreement all use it.
 */
const rankScoreSQL = (mediaExpr: string): string => `(
    SELECT CASE WHEN COUNT(ta.tagID) > 0 THEN CAST(SUM(COALESCE(ta.mu, 0)) AS REAL) / COUNT(*) END
    FROM Media_Tags rmt
    JOIN Tags rt ON rt.id = rmt.tagID
    LEFT JOIN TagAffinities ta ON ta.userID = ? AND ta.tagID = rmt.tagID
    WHERE rmt.mediaID = ${mediaExpr} AND NOT ${excludedSQL('rt.name')})`;

/* The parameters rankScoreSQL binds, in order. */
const rankScoreParams = (userID: number): number[] => [userID, userID];

const placeholders = (items: unknown[]): string => items.map(() => '?').join(', ');

// Comparisons

const insertComparison = async (db, userID: number, left: number, right: number, result: ComparisonResult, now: number): Promise<number> => {
    const { lastID } = await db.run(
        'INSERT INTO Comparisons (userID, leftMediaID, rightMediaID, result, createdAt) VALUES (?, ?, ?, ?, ?)',
        [userID, left, right, result, now]
    );
    return lastID;
}

const getComparison = async (db, id: number): Promise<ComparisonRow | undefined> => {
    return db.get('SELECT * FROM Comparisons WHERE id = ?', [id]);
}

/* The user's newest `count` comparisons, newest first. */
const getRecentComparisons = async (db, userID: number, count: number): Promise<ComparisonRow[]> => {
    return db.all('SELECT * FROM Comparisons WHERE userID = ? ORDER BY id DESC LIMIT ?', [userID, count]);
}

/* Every comparison of the user in replay order: oldest first. */
const getAllComparisons = async (db, userID: number): Promise<ComparisonRow[]> => {
    return db.all('SELECT * FROM Comparisons WHERE userID = ? ORDER BY id', [userID]);
}

const deleteComparison = async (db, id: number): Promise<void> => {
    await db.run('DELETE FROM Comparisons WHERE id = ?', [id]);
}

/* The media the user has compared `mediaID` with, on either side. */
const getComparedWith = async (db, userID: number, mediaID: number): Promise<Set<number>> => {
    const rows = await db.all(
        `SELECT rightMediaID AS other FROM Comparisons WHERE userID = ? AND leftMediaID = ?
         UNION SELECT leftMediaID FROM Comparisons WHERE userID = ? AND rightMediaID = ?`,
        [userID, mediaID, userID, mediaID]
    );
    return new Set(rows.map(row => row.other));
}

/* The users with a comparison that has any of `mediaIDs` on either side. */
const getUserIDsComparingMedia = async (db, mediaIDs: number[]): Promise<number[]> => {
    const users = new Set<number>();
    for (const ids of chunk(mediaIDs)) {
        const rows = await db.all(
            `SELECT DISTINCT userID FROM Comparisons
             WHERE leftMediaID IN (${placeholders(ids)}) OR rightMediaID IN (${placeholders(ids)})`,
            [...ids, ...ids]
        );
        rows.forEach(row => users.add(row.userID));
    }
    return [...users];
}

/* The users with a comparison where either item has any of `tagIDs`. Call before the tag's links change. */
const getUserIDsComparingTags = async (db, tagIDs: number[]): Promise<number[]> => {
    const rows = await db.all(
        `SELECT DISTINCT c.userID FROM Comparisons c
         WHERE EXISTS (SELECT 1 FROM Media_Tags mt
                       WHERE mt.tagID IN (${placeholders(tagIDs)}) AND mt.mediaID IN (c.leftMediaID, c.rightMediaID))`,
        tagIDs
    );
    return rows.map(row => row.userID);
}

/*
 * Points every comparison at `fromID` at `toID` instead, for a media merge. Comparisons between the two would compare
 * the survivor with itself, so they're deleted first (the CHECK would refuse the update otherwise).
 */
const repointComparisons = async (db, fromID: number, toID: number): Promise<void> => {
    await db.run(
        `DELETE FROM Comparisons
         WHERE (leftMediaID = ? AND rightMediaID = ?) OR (leftMediaID = ? AND rightMediaID = ?)`,
        [fromID, toID, toID, fromID]
    );
    await db.run('UPDATE Comparisons SET leftMediaID = ? WHERE leftMediaID = ?', [toID, fromID]);
    await db.run('UPDATE Comparisons SET rightMediaID = ? WHERE rightMediaID = ?', [toID, fromID]);
}

// Affinities

/* The user's affinities by tag ID: for `tagIDs`, or all of them when it's left out. */
const getAffinities = async (db, userID: number, tagIDs?: number[]): Promise<Map<number, Affinity>> => {
    const toMap = (rows) => new Map<number, Affinity>(
        rows.map(row => [row.tagID, { mu: row.mu, sigma: row.sigma, comparisons: row.comparisons }])
    );
    if (tagIDs === undefined) {
        return toMap(await db.all('SELECT tagID, mu, sigma, comparisons FROM TagAffinities WHERE userID = ?', [userID]));
    }
    const rows: { tagID: number, mu: number, sigma: number, comparisons: number }[] = [];
    for (const ids of chunk(tagIDs)) {
        rows.push(...await db.all(
            `SELECT tagID, mu, sigma, comparisons FROM TagAffinities WHERE userID = ? AND tagID IN (${placeholders(ids)})`,
            [userID, ...ids]
        ));
    }
    return toMap(rows);
}

/* Writes the given affinities, creating or replacing each row. */
const upsertAffinities = async (db, userID: number, affinities: Map<number, Affinity>, tagIDs: number[]): Promise<void> => {
    for (const tagID of tagIDs) {
        const a = affinities.get(tagID);
        if (!a) {
            throw new Error(`No affinity to write for tag ${tagID}`);
        }
        await db.run(
            `INSERT INTO TagAffinities (userID, tagID, mu, sigma, comparisons) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (userID, tagID) DO UPDATE SET mu = excluded.mu, sigma = excluded.sigma, comparisons = excluded.comparisons`,
            [userID, tagID, a.mu, a.sigma, a.comparisons]
        );
    }
}

const deleteAffinitiesForUser = async (db, userID: number): Promise<void> => {
    await db.run('DELETE FROM TagAffinities WHERE userID = ?', [userID]);
}

const deleteAffinitiesForTag = async (db, tagID: number): Promise<void> => {
    await db.run('DELETE FROM TagAffinities WHERE tagID = ?', [tagID]);
}

/* Fixed ORDER BY text per order, so nothing from the request is interpolated. Ties by name. */
const TAG_ORDER: Record<TagOrder, [string, string]> = {
    // [highest first, reversed]
    confident: ['(ta.mu - 3 * ta.sigma) DESC, t.name', '(ta.mu - 3 * ta.sigma) ASC, t.name'],
    affinity: ['ta.mu DESC, t.name', 'ta.mu ASC, t.name'],
    uncertain: ['ta.sigma DESC, t.name', 'ta.sigma ASC, t.name'],
};

/* GET /rank/tags: the user's eligible tags that have an affinity, in `order`, at most `count`. */
const listAffinities = async (db, userID: number, order: TagOrder, reverse: boolean, count: number) => {
    return db.all(
        `SELECT t.name AS name, ta.mu AS mu, ta.sigma AS sigma, ta.comparisons AS comparisons
         FROM TagAffinities ta JOIN Tags t ON t.id = ta.tagID
         WHERE ta.userID = ? AND NOT ${excludedSQL('t.name')}
         ORDER BY ${TAG_ORDER[order][reverse ? 1 : 0]}
         LIMIT ?`,
        [userID, userID, count]
    );
}

// Exclusions

const getExclusions = async (db, userID: number): Promise<string[]> => {
    return (await db.all('SELECT pattern FROM RankExclusions WHERE userID = ? ORDER BY pattern', [userID])).map(row => row.pattern);
}

const replaceExclusions = async (db, userID: number, patterns: string[]): Promise<void> => {
    await db.run('DELETE FROM RankExclusions WHERE userID = ?', [userID]);
    for (const pattern of patterns) {
        await db.run('INSERT INTO RankExclusions (userID, pattern) VALUES (?, ?)', [userID, pattern]);
    }
}

/*
 * Rewrites the pattern `oldName` to `newName` for every user, for a tag rename or merge. A user who already has
 * `newName` keeps one copy. Returns the users whose patterns changed.
 */
const renameExclusionPattern = async (db, oldName: string, newName: string): Promise<number[]> => {
    const users = (await db.all('SELECT userID FROM RankExclusions WHERE pattern = ?', [oldName])).map(row => row.userID);
    if (users.length > 0) {
        await db.run(
            'INSERT OR IGNORE INTO RankExclusions (userID, pattern) SELECT userID, ? FROM RankExclusions WHERE pattern = ?',
            [newName, oldName]
        );
        await db.run('DELETE FROM RankExclusions WHERE pattern = ?', [oldName]);
    }
    return users;
}

// State

const getRankState = async (db, userID: number): Promise<{ modelVersion: number, stale: number } | undefined> => {
    return db.get('SELECT modelVersion, stale FROM RankState WHERE userID = ?', [userID]);
}

const setRankState = async (db, userID: number, modelVersion: number, stale: boolean): Promise<void> => {
    await db.run(
        `INSERT INTO RankState (userID, modelVersion, stale) VALUES (?, ?, ?)
         ON CONFLICT (userID) DO UPDATE SET modelVersion = excluded.modelVersion, stale = excluded.stale`,
        [userID, modelVersion, stale ? 1 : 0]
    );
}

/* Marks these users' affinities stale, so they're rebuilt before they're next read. */
const markStale = async (db, userIDs: number[], modelVersion: number): Promise<void> => {
    for (const userID of new Set(userIDs)) {
        await db.run(
            `INSERT INTO RankState (userID, modelVersion, stale) VALUES (?, ?, 1)
             ON CONFLICT (userID) DO UPDATE SET stale = 1`,
            [userID, modelVersion]
        );
    }
}

// Tags and scores

/*
 * The eligible tags (not excluded for the user) of each of `mediaIDs`, as tag IDs. Media with no eligible tags (or
 * no Media row) map to [].
 */
const getEligibleTags = async (db, userID: number, mediaIDs: number[]): Promise<Map<number, number[]>> => {
    const byMedia = new Map<number, number[]>(mediaIDs.map(id => [id, []]));
    for (const ids of chunk(mediaIDs)) {
        const rows = await db.all(
            `SELECT mt.mediaID AS mediaID, mt.tagID AS tagID
             FROM Media_Tags mt JOIN Tags t ON t.id = mt.tagID
             WHERE mt.mediaID IN (${placeholders(ids)}) AND NOT ${excludedSQL('t.name')}
             ORDER BY mt.mediaID, mt.tagID`,
            [...ids, userID]
        );
        // every ID is in the map from the start
        rows.forEach(row => byMedia.get(row.mediaID)!.push(row.tagID));
    }
    return byMedia;
}

/* The rank score of each of `mediaIDs` that has a Media row: a number, or null. */
const getRankScores = async (db, userID: number, mediaIDs: number[]): Promise<Map<number, number | null>> => {
    const scores = new Map<number, number | null>();
    for (const ids of chunk(mediaIDs)) {
        const rows = await db.all(
            `SELECT Media.id AS id, ${rankScoreSQL('Media.id')} AS rankScore FROM Media WHERE Media.id IN (${placeholders(ids)})`,
            [...rankScoreParams(userID), ...ids]
        );
        rows.forEach(row => scores.set(row.id, row.rankScore));
    }
    return scores;
}

/* The user's rated media with a rank score, for GET /rank/agreement. */
const getRatedWithRankScores = async (db, userID: number): Promise<{ mediaID: number, rating: number, rankScore: number }[]> => {
    return db.all(
        `SELECT mediaID, rating, rankScore FROM (
             SELECT um.mediaID AS mediaID, um.rating AS rating, ${rankScoreSQL('um.mediaID')} AS rankScore
             FROM UserMedia um
             WHERE um.userID = ? AND um.rating IS NOT NULL)
         WHERE rankScore IS NOT NULL
         ORDER BY mediaID`,
        [...rankScoreParams(userID), userID]
    );
}

/* Removes all of a user's ranking data. */
const deleteRankDataForUser = async (db, userID: number): Promise<void> => {
    for (const table of ['Comparisons', 'TagAffinities', 'RankExclusions', 'RankState']) {
        await db.run(`DELETE FROM ${table} WHERE userID = ?`, [userID]);
    }
}

export {
    ComparisonRow, TagOrder,
    rankScoreSQL, rankScoreParams,
    insertComparison, getComparison, getRecentComparisons, getAllComparisons, deleteComparison, getComparedWith,
    getUserIDsComparingMedia, getUserIDsComparingTags, repointComparisons,
    getAffinities, upsertAffinities, deleteAffinitiesForUser, deleteAffinitiesForTag, listAffinities,
    getExclusions, replaceExclusions, renameExclusionPattern,
    getRankState, setRankState, markStale,
    getEligibleTags, getRankScores, getRatedWithRankScores, deleteRankDataForUser,
};

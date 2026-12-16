import { TagTerm, MediaSearch, MediaSort, RangeItem } from '../entity/mediaSearch';
import { chunk } from '../util/chunk';
import { rankScoreSQL, rankScoreParams } from './rank';
import { HYDRUS_FILE_COLUMNS } from './hydrusFiles';

const tableName: string = 'Media';

/**
 * A Media row's tag names as a JSON array, sorted by name ('[]' if it has none). Used as a column in queries on Media.
 * json_group_array keeps tags that contain commas intact, which GROUP_CONCAT wouldn't.
 */
const TAGS_COLUMN: string = `(
    SELECT json_group_array(name) FROM (
        SELECT Tags.name AS name FROM Media_Tags JOIN Tags ON Tags.id = Media_Tags.tagID
        WHERE Media_Tags.mediaID = Media.id
        ORDER BY Tags.name)
) AS tags`;

/* Table names can't be bound as SQL parameters, so only allow known source tables to be interpolated. */
const SOURCE_TABLES: string[] = ['Local'];

const assertSourceTable = (sourceTable: string) => {
    if (!SOURCE_TABLES.includes(sourceTable)) {
        throw new Error(`Unsupported source table: ${sourceTable}`);
    }
}

/**
 * Creates one Media row for each distinct image hash in the source table that doesn't have one yet and isn't on the
 * blacklist (DeletedMedia, specs/17-media-deletion). The file with the lowest id for each hash becomes the Media row's
 * representative (sourceID).
 */
const populateMediaFromSource = async (sourceTable: string, db) => {
    assertSourceTable(sourceTable);
    console.log('creating media nodes for new image hashes from', sourceTable);

    const query = `
        INSERT INTO ${tableName} (type, isMounted, imageHash, sourceID)
        SELECT ?, 1, imageHash, MIN(id)
        FROM ${sourceTable}
        WHERE imageHash NOT IN (SELECT imageHash FROM ${tableName})
          AND imageHash NOT IN (SELECT imageHash FROM DeletedMedia)
        GROUP BY imageHash;
    `;

    const result = await db.run(query, [sourceTable]);
    console.log(`Created ${result.changes} media nodes from ${sourceTable}`);
}

/* Links Local rows to the Media row with the same image hash. Rows with no match keep mediaID NULL. */
const syncUnlinkedLocalNodes = async (db) => {
    const query = `
        UPDATE Local
        SET mediaID = (
            SELECT Media.id
            FROM Media
            WHERE Media.imageHash = Local.imageHash
        )
        WHERE Local.mediaID IS NULL
          AND EXISTS (SELECT 1 FROM Media WHERE Media.imageHash = Local.imageHash);
    `;
    const result = await db.run(query);
    console.log(`Linked ${result.changes} local nodes to media.`);
};

/**
 * Points every Media row at the lowest-id Local file that still has its hash, or NULL if there are none.
 * Runs over all Media each start: one indexed query is cheaper than tracking which rows went stale.
 */
const refreshMediaSources = async (db) => {
    // IS NOT handles NULLs, so only rows whose representative actually changed are written
    const result = await db.run(`
        UPDATE ${tableName}
        SET sourceID = (SELECT MIN(Local.id) FROM Local WHERE Local.imageHash = Media.imageHash)
        WHERE sourceID IS NOT (SELECT MIN(Local.id) FROM Local WHERE Local.imageHash = Media.imageHash);
    `);
    console.log(`Re-pointed sources for ${result.changes} media nodes.`);
}

/* Escapes LIKE's wildcards (and the escape character itself) so the input matches literally. Use with ESCAPE '\'. */
const escapeLike = (value: string): string => value.replace(/[\\%_]/g, '\\$&');

/* One tag term as an (NOT) EXISTS over the Media row's tags. The tag name is bound by the caller. */
const tagTermClause = (term: TagTerm): string => `${term.negated ? 'NOT ' : ''}EXISTS (
            SELECT 1 FROM Media_Tags JOIN Tags ON Tags.id = Media_Tags.tagID
            WHERE Media_Tags.mediaID = Media.id AND Tags.name = ?)`;

/* A rating, picks, views or chances filter as one clause over `column`, which is already COALESCEd where a missing row counts as 0. */
const rangeClause = (column: string, item: { min: number, max: number | null }, params: unknown[]): string => {
    if (item.max === null) {
        params.push(item.min);
        return `${column} >= ?`;
    }
    params.push(item.min, item.max);
    return `${column} BETWEEN ? AND ?`;
}

/* A filter's items as one parenthesized OR. Media with no UserMedia row counts as unrated, no reaction and 0 for every counter. */
const rangeFilter = (column: string, items: RangeItem[], params: unknown[]): string => {
    const clauses = items.map(item => {
        if (item === 'none') {
            return `${column} IS NULL`;
        }
        return rangeClause(column, item, params);
    });
    return `(${clauses.join(' OR ')})`;
}

/* Fixed ORDER BY text per sort, so nothing from the request is interpolated. Ties fall back to id ascending. */
const ORDER_BY: Record<MediaSort, string> = {
    id: 'Media.id',
    // descending, with unrated last
    rating: 'um.rating IS NULL, um.rating DESC, Media.id',
    picks: 'COALESCE(um.picks, 0) DESC, Media.id',
    views: 'COALESCE(um.views, 0) DESC, Media.id',
    chances: 'COALESCE(um.chances, 0) DESC, Media.id',
    // descending, with media that have no rank score last (specs/trueskill)
    rank: 'rankScore IS NULL, rankScore DESC, Media.id',
};

/**
 * Returns one entry per mounted Media row that matches every filter in `search`, using its representative Local file
 * for names and URLs, ordered by `search.sort` (id by default), then cut to `search.count`. With no filters it returns
 * every mounted row.
 * The user-data filters and sorts read the UserMedia rows of `userID`, which is then required. The join is only added
 * when they need it, or when `withUserColumns` asks for userRating, userReaction, userViews,
 * userChances and userPicks on each row. `sort=rank`, or `withRank`, adds each row's `rankScore` for that user
 * (see repository/rank.ts); the caller makes sure the user's affinities are fresh first.
 * Only fixed SQL text is interpolated: every value from `search` is bound.
 */
const getMedia = async (db, search: MediaSearch = {}, userID?: number, withUserColumns: boolean = false, withRank: boolean = false) => {
    const where: string[] = ['Media.isMounted = 1'];
    const params: unknown[] = [];
    const sort = search.sort ?? 'id';

    const joinUser = withUserColumns || sort !== 'id'
        || search.reaction !== undefined || search.rating !== undefined
        || search.picks !== undefined || search.views !== undefined || search.chances !== undefined;
    if ((joinUser || withRank) && userID === undefined) {
        throw new Error('getMedia needs a userID for user-data filters, sorts, columns and rank scores');
    }
    // the join's parameter comes before every WHERE parameter in the SQL text
    const userJoin = joinUser ? 'LEFT JOIN UserMedia um ON um.mediaID = Media.id AND um.userID = ?' : '';
    const joinParams: unknown[] = joinUser ? [userID] : [];
    const userColumns = withUserColumns
        ? `, um.rating AS userRating, um.reaction AS userReaction,
               COALESCE(um.views, 0) AS userViews, COALESCE(um.chances, 0) AS userChances,
               COALESCE(um.picks, 0) AS userPicks`
        : '';
    // the select list comes first in the SQL text, so its parameters come before the join's
    const rankColumn = withRank || sort === 'rank' ? `, ${rankScoreSQL('Media.id')} AS rankScore` : '';
    // rankColumn implies withRank or sort=rank, so userID was checked above
    const selectParams: unknown[] = rankColumn ? rankScoreParams(userID!) : [];

    // name, extension and isVideo match the representative file (Media.sourceID) only, not every duplicate
    // behind the row. That's documented in README.md; searching all files is a planned option.
    if (search.name !== undefined) {
        // LIKE folds case for ASCII letters only
        where.push(`Local.name LIKE ? ESCAPE '\\'`);
        params.push(`%${escapeLike(search.name)}%`);
    }
    if (search.extensions !== undefined) {
        where.push(`Local.extension IN (${search.extensions.map(() => '?').join(', ')})`);
        params.push(...search.extensions);
    }
    if (search.isVideo !== undefined) {
        // BOOL has NUMERIC affinity, so the JS booleans written by insertLocalNodes are stored as 1/0
        where.push('Local.isVideo = ?');
        params.push(search.isVideo ? 1 : 0);
    }
    if (search.hash !== undefined) {
        where.push('Media.imageHash = ?');
        params.push(search.hash);
    }
    // terms in a group are ORed; the groups are ANDed with everything else
    for (const group of search.tags ?? []) {
        where.push(`(${group.map(term => {
            params.push(term.name);
            return tagTermClause(term);
        }).join(' OR ')})`);
    }
    if (search.reaction !== undefined) {
        const reactions = search.reaction.filter(item => item !== 'none');
        const clauses: string[] = [];
        if (reactions.length > 0) {
            clauses.push(`um.reaction IN (${reactions.map(() => '?').join(', ')})`);
            params.push(...reactions);
        }
        if (search.reaction.includes('none')) {
            clauses.push('um.reaction IS NULL');
        }
        where.push(`(${clauses.join(' OR ')})`);
    }
    if (search.rating !== undefined) {
        where.push(rangeFilter('um.rating', search.rating, params));
    }
    if (search.picks !== undefined) {
        where.push(rangeFilter('COALESCE(um.picks, 0)', search.picks, params));
    }
    if (search.views !== undefined) {
        where.push(rangeFilter('COALESCE(um.views, 0)', search.views, params));
    }
    if (search.chances !== undefined) {
        where.push(rangeFilter('COALESCE(um.chances, 0)', search.chances, params));
    }

    let limit = '';
    if (search.count !== undefined) {
        limit = 'LIMIT ?';
        params.push(search.count);
    }

    return db.all(`
        SELECT Media.id AS id, Media.imageHash, ${TAGS_COLUMN}, Media.isMounted,
               Local.name, Local.extension, Local.isVideo, Local.imageURL, Local.source,
               Local.width, Local.height${userColumns}${rankColumn}
        FROM ${tableName}
        JOIN Local ON Local.id = Media.sourceID
        ${userJoin}
        WHERE ${where.join('\n          AND ')}
        ORDER BY ${ORDER_BY[sort]}
        ${limit};
    `, [...selectParams, ...joinParams, ...params]);
}

const synchronizeMedia = async (db, reset: boolean = true) => {
    if (reset) {
        console.log('resetting all linked files');
        await db.run('UPDATE Media SET isMounted = 0;');
    }

    const query = `
        UPDATE Media
        SET isMounted = 1
        WHERE isMounted = 0
          AND EXISTS (SELECT 1 FROM Local WHERE Local.imageHash = Media.imageHash);
    `;

    const result = await db.run(query);
    console.log(`Media table synchronized, ${result.changes} media nodes mounted.`);
}
/*
 * One Media row with its representative Local file's fields and its HydrusFiles fields (see service/fileSource.ts), or
 * undefined. The Local fields are NULL if it has no source, the Hydrus ones if it has no HydrusFiles row.
 */
const getMediaById = async (db, id: number) => {
    return db.get(`
        SELECT Media.id AS id, Media.imageHash, ${TAGS_COLUMN}, Media.isMounted,
               Local.name, Local.extension, Local.isVideo, Local.imageURL, Local.source,
               Local.width, Local.height, ${HYDRUS_FILE_COLUMNS}
        FROM ${tableName}
        LEFT JOIN Local ON Local.id = Media.sourceID
        LEFT JOIN HydrusFiles hf ON hf.mediaID = Media.id
        WHERE Media.id = ?;
    `, [id]);
}

/**
 * Rows shaped like getMediaById's for each of `ids` that exists, mounted or not, in no particular order (the caller
 * orders them). Chunked to stay under SQLite's limit on bound parameters.
 */
const getMediaRowsByIds = async (db, ids: number[]) => {
    const rows: any[] = [];
    for (const idChunk of chunk(ids)) {
        rows.push(...await db.all(`
            SELECT Media.id AS id, Media.imageHash, ${TAGS_COLUMN}, Media.isMounted,
                   Local.name, Local.extension, Local.isVideo, Local.imageURL, Local.source,
                   Local.width, Local.height, ${HYDRUS_FILE_COLUMNS}
            FROM ${tableName}
            LEFT JOIN Local ON Local.id = Media.sourceID
            LEFT JOIN HydrusFiles hf ON hf.mediaID = Media.id
            WHERE Media.id IN (${idChunk.map(() => '?').join(', ')});
        `, idChunk));
    }
    return rows;
}

/**
 * Just the fields previewURL needs, for each of `ids` that exists. Skips the tags subquery, which makes this the cheaper
 * way to pick covers and thumbnails for many collections at once.
 */
const getMediaPreviewRowsByIds = async (db, ids: number[]): Promise<{ id: number, imageHash: string, isMounted: number, extension: string | null, imageURL: string | null, hfExtension: string | null, hfInHydrus: number | null }[]> => {
    const rows: { id: number, imageHash: string, isMounted: number, extension: string | null, imageURL: string | null, hfExtension: string | null, hfInHydrus: number | null }[] = [];
    for (const idChunk of chunk(ids)) {
        rows.push(...await db.all(`
            SELECT Media.id AS id, Media.imageHash, Media.isMounted, Local.extension, Local.imageURL,
                   hf.extension AS hfExtension, hf.inHydrus AS hfInHydrus
            FROM ${tableName}
            LEFT JOIN Local ON Local.id = Media.sourceID
            LEFT JOIN HydrusFiles hf ON hf.mediaID = Media.id
            WHERE Media.id IN (${idChunk.map(() => '?').join(', ')});
        `, idChunk));
    }
    return rows;
}

/*
 * Every unmounted Media row, with only the fields the Media row itself has. Rows Hydrus had when last read are left out,
 * with or without a connection, so the list stays about files that are actually lost (specs/18-hydrus-loaned-media).
 */
const getUnmountedMedia = async (db) => {
    return db.all(`
        SELECT Media.id AS id, Media.imageHash, Media.isMounted, ${TAGS_COLUMN} FROM ${tableName}
        WHERE Media.isMounted = 0
          AND NOT EXISTS (SELECT 1 FROM HydrusFiles WHERE HydrusFiles.mediaID = Media.id AND HydrusFiles.inHydrus = 1)
        ORDER BY Media.id`);
}

const mediaExists = async (db, id: number): Promise<boolean> => {
    return !!(await db.get(`SELECT 1 FROM ${tableName} WHERE id = ?`, [id]));
}

const getMediaByHash = async (db, imageHash: string) => {
    return db.get(`SELECT id, isMounted FROM ${tableName} WHERE imageHash = ?`, [imageHash]);
}

/* Each of `hashes` that has a Media row, with that row's id and whether it's mounted. */
const getMediaByHashes = async (db, hashes: string[]): Promise<Map<string, { id: number, isMounted: boolean }>> => {
    const result = new Map<string, { id: number, isMounted: boolean }>();
    for (const hashChunk of chunk([...new Set(hashes)])) {
        const rows = await db.all(
            `SELECT id, imageHash, isMounted FROM ${tableName} WHERE imageHash IN (${hashChunk.map(() => '?').join(', ')})`,
            hashChunk
        );
        rows.forEach(row => result.set(row.imageHash, { id: row.id, isMounted: !!row.isMounted }));
    }
    return result;
}

/*
 * Creates a loaned Media row (specs/18-hydrus-loaned-media): found in Hydrus, with no local file, so unmounted and with
 * no source. Its file facts go in HydrusFiles. Returns its id.
 */
const insertHydrusMedia = async (db, imageHash: string): Promise<number> => {
    const result = await db.run(
        `INSERT INTO ${tableName} (type, isMounted, imageHash, sourceID) VALUES ('Hydrus', 0, ?, NULL)`,
        [imageHash]
    );
    return result.lastID;
}

/* Creates a mounted Media row for a Local file, with the same column values populateMediaFromSource uses. Returns its id. */
const insertMedia = async (db, imageHash: string, sourceID: number): Promise<number> => {
    const result = await db.run(
        `INSERT INTO ${tableName} (type, isMounted, imageHash, sourceID) VALUES ('Local', 1, ?, ?)`,
        [imageHash, sourceID]
    );
    return result.lastID;
}

/* Mounts a Media row and points it at the lowest-id Local file with its hash, as startup sync does. */
const mountMedia = async (db, id: number) => {
    await db.run(`
        UPDATE ${tableName}
        SET isMounted = 1,
            sourceID = (SELECT MIN(Local.id) FROM Local WHERE Local.imageHash = Media.imageHash)
        WHERE id = ?;
    `, [id]);
}

/**
 * Mounted Media rows whose representative file is one of `types` and whose perceptual hash is missing or was made
 * with other settings (doesn't start with `prefix`). Rows marked `unhashable` are skipped.
 */
const getMediaNeedingPerceptualHash = async (db, types: string[], prefix: string, unhashable: string): Promise<{ id: number, source: string }[]> => {
    const placeholders = types.map(() => '?').join(', ');
    return db.all(`
        SELECT Media.id AS id, Local.source AS source
        FROM ${tableName}
        JOIN Local ON Local.id = Media.sourceID
        WHERE Media.isMounted = 1
          AND Local.extension IN (${placeholders})
          AND (Media.perceptualHash IS NULL
               OR (Media.perceptualHash != ? AND substr(Media.perceptualHash, 1, ?) != ?))
        ORDER BY Media.id;
    `, [...types, unhashable, prefix.length, prefix]);
}

/*
 * The mounted Media rows the thumbnail job should look at: representative files of `types` (the hash names the
 * thumbnail), except images the perceptual hash job found undecodable. Rows still NULL are included.
 */
const getMediaNeedingThumbnail = async (db, types: string[], unhashable: string): Promise<{ id: number, imageHash: string, source: string }[]> => {
    const placeholders = types.map(() => '?').join(', ');
    return db.all(`
        SELECT Media.id AS id, Media.imageHash AS imageHash, Local.source AS source
        FROM ${tableName}
        JOIN Local ON Local.id = Media.sourceID
        WHERE Media.isMounted = 1
          AND Local.extension IN (${placeholders})
          AND (Media.perceptualHash IS NULL OR Media.perceptualHash != ?)
        ORDER BY Media.id;
    `, [...types, unhashable]);
}

/*
 * Where the /thumbnails fallback can get a Media row's image: its representative local file if it's mounted, and its
 * HydrusFiles row (specs/18-hydrus-loaned-media). The caller applies the file-source rule. Undefined if there's no row.
 */
const getThumbnailSource = async (db, imageHash: string): Promise<{
    isMounted: number, source: string | null, extension: string | null, imageURL: string | null,
    hfExtension: string | null, hfInHydrus: number | null,
} | undefined> => {
    return db.get(`
        SELECT Media.isMounted, Local.source, Local.extension, Local.imageURL,
               hf.extension AS hfExtension, hf.inHydrus AS hfInHydrus
        FROM ${tableName}
        LEFT JOIN Local ON Local.id = Media.sourceID
        LEFT JOIN HydrusFiles hf ON hf.mediaID = Media.id
        WHERE Media.imageHash = ?;
    `, [imageHash]);
}

/**
 * What a deleted row's blacklist entry keeps, for each of `ids` that exists (specs/17-media-deletion): its hash, its
 * tag names as TAGS_COLUMN's JSON array, and its representative file's name and extension. A row with no local file
 * takes them from HydrusFiles, as <hash>.<extension> (specs/18-hydrus-loaned-media), and NULL with neither.
 */
const getDeletionSnapshots = async (db, ids: number[]): Promise<{ id: number, imageHash: string, tags: string, name: string | null, extension: string | null }[]> => {
    const rows: { id: number, imageHash: string, tags: string, name: string | null, extension: string | null }[] = [];
    for (const idChunk of chunk(ids)) {
        rows.push(...await db.all(`
            SELECT Media.id AS id, Media.imageHash, ${TAGS_COLUMN},
                   COALESCE(Local.name, Media.imageHash || '.' || hf.extension) AS name,
                   COALESCE(Local.extension, hf.extension) AS extension
            FROM ${tableName}
            LEFT JOIN Local ON Local.id = Media.sourceID
            LEFT JOIN HydrusFiles hf ON hf.mediaID = Media.id
            WHERE Media.id IN (${idChunk.map(() => '?').join(', ')});
        `, idChunk));
    }
    return rows;
}

/* The ones of `ids` whose Media row is mounted (has a local file). */
const getMountedMediaIDs = async (db, ids: number[]): Promise<Set<number>> => {
    const result = new Set<number>();
    for (const idChunk of chunk(ids)) {
        const rows = await db.all(`SELECT id FROM ${tableName} WHERE isMounted = 1 AND id IN (${idChunk.map(() => '?').join(', ')})`, idChunk);
        rows.forEach(row => result.add(row.id));
    }
    return result;
}

/* Removes every tag link of `ids`. The tags themselves stay. */
const deleteMediaTagsForMedia = async (db, ids: number[]): Promise<void> => {
    for (const idChunk of chunk(ids)) {
        await db.run(`DELETE FROM Media_Tags WHERE mediaID IN (${idChunk.map(() => '?').join(', ')})`, idChunk);
    }
}

/**
 * Deletes the Media rows themselves. Local.mediaID becomes NULL through ON DELETE SET NULL. Every other row that points
 * at them must be gone first, or the foreign keys refuse: see purgeMediaRows in service/mediaDeletionService.ts.
 */
const deleteMediaRows = async (db, ids: number[]): Promise<void> => {
    for (const idChunk of chunk(ids)) {
        await db.run(`DELETE FROM ${tableName} WHERE id IN (${idChunk.map(() => '?').join(', ')})`, idChunk);
    }
}

/* Stores perceptual hashes. Doesn't open its own transaction: the caller runs it inside one. */
const setPerceptualHashes = async (db, results: { id: number, value: string }[]) => {
    if (results.length === 0) {
        return;
    }
    const statement = await db.prepare(`UPDATE ${tableName} SET perceptualHash = ? WHERE id = ?`);
    try {
        for (const { id, value } of results) {
            await statement.run([value, id]);
        }
    } finally {
        await statement.finalize();
    }
}

export {
    getMediaNeedingPerceptualHash,
    getMediaNeedingThumbnail,
    getThumbnailSource,
    setPerceptualHashes,
    populateMediaFromSource,
    syncUnlinkedLocalNodes,
    refreshMediaSources,
    getMedia,
    synchronizeMedia,
    getMediaById,
    getMediaRowsByIds,
    getMediaPreviewRowsByIds,
    getUnmountedMedia,
    getMediaByHash,
    getMediaByHashes,
    mediaExists,
    insertMedia,
    insertHydrusMedia,
    mountMedia,
    getDeletionSnapshots,
    getMountedMediaIDs,
    deleteMediaTagsForMedia,
    deleteMediaRows,
};

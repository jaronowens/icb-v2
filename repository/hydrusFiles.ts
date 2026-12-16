/*
 * HydrusFiles (specs/18-hydrus-loaned-media): the facts about a Media row's file in Hydrus, the Hydrus counterpart of
 * Local. None of these open a transaction: the caller runs writes inside withTransaction.
 */
import { chunk } from '../util/chunk';

/* A file's facts as Mimi stores them. extension is one of Mimi's supported types. */
type HydrusFileFacts = {
    extension: string;
    isVideo: boolean;
    width: number | null;
    height: number | null;
    size: number;
};

type HydrusFileRow = HydrusFileFacts & {
    mediaID: number;
    inHydrus: boolean;
    seenAt: number;
};

/* What a metadata read found for a row that may already have a HydrusFiles row. facts is null when Hydrus can't describe it. */
type HydrusFileSighting = { mediaID: number, facts: HydrusFileFacts | null, inHydrus: boolean, seenAt: number };

/*
 * The HydrusFiles columns service/fileSource.ts's resolveFile needs, for a query on Media that has
 * `LEFT JOIN HydrusFiles hf ON hf.mediaID = Media.id`.
 */
const HYDRUS_FILE_COLUMNS: string = `hf.extension AS hfExtension, hf.isVideo AS hfIsVideo, hf.width AS hfWidth,
               hf.height AS hfHeight, hf.inHydrus AS hfInHydrus`;

const fromRow = (row): HydrusFileRow => ({
    mediaID: row.mediaID,
    extension: row.extension,
    isVideo: !!row.isVideo,
    width: row.width,
    height: row.height,
    size: row.size,
    inHydrus: !!row.inHydrus,
    seenAt: row.seenAt,
});

/* Makes or replaces each row. */
const upsertHydrusFiles = async (db, rows: HydrusFileRow[]): Promise<void> => {
    if (rows.length === 0) {
        return;
    }
    const statement = await db.prepare(`
        INSERT INTO HydrusFiles (mediaID, extension, isVideo, width, height, size, inHydrus, seenAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (mediaID) DO UPDATE SET extension = excluded.extension, isVideo = excluded.isVideo,
            width = excluded.width, height = excluded.height, size = excluded.size, inHydrus = excluded.inHydrus,
            seenAt = excluded.seenAt`);
    try {
        for (const row of rows) {
            await statement.run([row.mediaID, row.extension, row.isVideo ? 1 : 0, row.width, row.height, row.size,
                row.inHydrus ? 1 : 0, row.seenAt]);
        }
    } finally {
        await statement.finalize();
    }
}

/**
 * Updates the rows that already exist from a metadata read: facts when Hydrus described the file, and always inHydrus and
 * seenAt. Media with no HydrusFiles row are left alone: only a Hydrus search makes rows.
 */
const refreshHydrusFiles = async (db, sightings: HydrusFileSighting[]): Promise<void> => {
    if (sightings.length === 0) {
        return;
    }
    const withFacts = await db.prepare(`
        UPDATE HydrusFiles SET extension = ?, isVideo = ?, width = ?, height = ?, size = ?, inHydrus = ?, seenAt = ?
        WHERE mediaID = ?`);
    const withoutFacts = await db.prepare('UPDATE HydrusFiles SET inHydrus = ?, seenAt = ? WHERE mediaID = ?');
    try {
        for (const { mediaID, facts, inHydrus, seenAt } of sightings) {
            if (facts) {
                await withFacts.run([facts.extension, facts.isVideo ? 1 : 0, facts.width, facts.height, facts.size,
                    inHydrus ? 1 : 0, seenAt, mediaID]);
            } else {
                await withoutFacts.run([inHydrus ? 1 : 0, seenAt, mediaID]);
            }
        }
    } finally {
        await withFacts.finalize();
        await withoutFacts.finalize();
    }
}

/* The rows for `mediaIDs`, by media ID. Media with none are left out. */
const getHydrusFilesForMedia = async (db, mediaIDs: number[]): Promise<Map<number, HydrusFileRow>> => {
    const result = new Map<number, HydrusFileRow>();
    for (const ids of chunk([...new Set(mediaIDs)])) {
        const rows = await db.all(`SELECT * FROM HydrusFiles WHERE mediaID IN (${ids.map(() => '?').join(', ')})`, ids);
        rows.forEach(row => result.set(row.mediaID, fromRow(row)));
    }
    return result;
}

/* The HydrusFiles row of the Media row with this hash, with whether that row has a local file. Undefined if there's none. */
const getHydrusFileByHash = async (db, imageHash: string): Promise<(HydrusFileRow & { isMounted: boolean }) | undefined> => {
    const row = await db.get(`
        SELECT hf.*, Media.isMounted AS isMounted
        FROM HydrusFiles hf JOIN Media ON Media.id = hf.mediaID
        WHERE Media.imageHash = ?`, [imageHash]);
    return row ? { ...fromRow(row), isMounted: !!row.isMounted } : undefined;
}

/* What the file actions need to know about each of `mediaIDs` that has a Media row, by media ID. */
type LoanState = { mediaID: number, imageHash: string, isMounted: boolean, extension: string | null, inHydrus: boolean };

const getLoanStates = async (db, mediaIDs: number[]): Promise<Map<number, LoanState>> => {
    const result = new Map<number, LoanState>();
    for (const ids of chunk([...new Set(mediaIDs)])) {
        const rows = await db.all(`
            SELECT Media.id AS mediaID, Media.imageHash, Media.isMounted, hf.extension, hf.inHydrus
            FROM Media LEFT JOIN HydrusFiles hf ON hf.mediaID = Media.id
            WHERE Media.id IN (${ids.map(() => '?').join(', ')})`, ids);
        for (const row of rows) {
            result.set(row.mediaID, {
                mediaID: row.mediaID, imageHash: row.imageHash, isMounted: !!row.isMounted, extension: row.extension, inHydrus: row.inHydrus === 1,
            });
        }
    }
    return result;
}

const deleteHydrusFilesForMedia = async (db, mediaIDs: number[]): Promise<void> => {
    for (const ids of chunk(mediaIDs)) {
        await db.run(`DELETE FROM HydrusFiles WHERE mediaID IN (${ids.map(() => '?').join(', ')})`, ids);
    }
}

export {
    HYDRUS_FILE_COLUMNS, HydrusFileFacts, HydrusFileRow, HydrusFileSighting,
    LoanState, getLoanStates, upsertHydrusFiles, refreshHydrusFiles, getHydrusFilesForMedia, getHydrusFileByHash, deleteHydrusFilesForMedia,
};

/*
 * HydrusFiles (specs/18-hydrus-loaned-media): the facts about a Media row's file in Hydrus, the Hydrus counterpart of
 * Local, and HydrusFileDomains (specs/19-hydrus-mirror): the local file domains it's in. None of these open a
 * transaction: the caller runs writes inside withTransaction.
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
    importedAt?: number | null; // ms; null or left out when unknown
};

/*
 * What one metadata read found for a Media row (see fileSighting in service/hydrusClient.ts). facts is null when Hydrus
 * can't describe the file. domains are the local file domains (type 2) it's in, and importedAt (ms) the earliest import
 * time among them, null if there's none.
 */
type HydrusFileSighting = {
    mediaID: number;
    facts: HydrusFileFacts | null;
    inHydrus: boolean;
    domains: string[];
    importedAt: number | null;
    seenAt: number;
};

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
    importedAt: row.importedAt,
});

/* Makes or replaces each row. Doesn't touch HydrusFileDomains. */
const upsertHydrusFiles = async (db, rows: HydrusFileRow[]): Promise<void> => {
    if (rows.length === 0) {
        return;
    }
    const statement = await db.prepare(`
        INSERT INTO HydrusFiles (mediaID, extension, isVideo, width, height, size, inHydrus, seenAt, importedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (mediaID) DO UPDATE SET extension = excluded.extension, isVideo = excluded.isVideo,
            width = excluded.width, height = excluded.height, size = excluded.size, inHydrus = excluded.inHydrus,
            seenAt = excluded.seenAt, importedAt = excluded.importedAt`);
    try {
        for (const row of rows) {
            await statement.run([row.mediaID, row.extension, row.isVideo ? 1 : 0, row.width, row.height, row.size,
                row.inHydrus ? 1 : 0, row.seenAt, row.importedAt ?? null]);
        }
    } finally {
        await statement.finalize();
    }
}

/**
 * Stores what a metadata read found (specs/19-hydrus-mirror). A file Hydrus has in a local file domain, with facts Mimi
 * can use, gets its HydrusFiles row made or replaced, local rows included. Any other row that already has one keeps it,
 * with inHydrus and seenAt updated (and the facts, when Hydrus gave them). HydrusFileDomains is replaced: a file's
 * current local domains while it's in Hydrus and has a HydrusFiles row, none otherwise.
 */
const recordHydrusFiles = async (db, sightings: HydrusFileSighting[]): Promise<void> => {
    if (sightings.length === 0) {
        return;
    }
    const upsert = await db.prepare(`
        INSERT INTO HydrusFiles (mediaID, extension, isVideo, width, height, size, inHydrus, seenAt, importedAt)
        VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
        ON CONFLICT (mediaID) DO UPDATE SET extension = excluded.extension, isVideo = excluded.isVideo,
            width = excluded.width, height = excluded.height, size = excluded.size, inHydrus = 1,
            seenAt = excluded.seenAt, importedAt = excluded.importedAt`);
    const withFacts = await db.prepare(`
        UPDATE HydrusFiles SET extension = ?, isVideo = ?, width = ?, height = ?, size = ?, inHydrus = ?, seenAt = ?
        WHERE mediaID = ?`);
    const withoutFacts = await db.prepare('UPDATE HydrusFiles SET inHydrus = ?, seenAt = ? WHERE mediaID = ?');
    const clearDomains = await db.prepare('DELETE FROM HydrusFileDomains WHERE mediaID = ?');
    const addDomain = await db.prepare(`
        INSERT INTO HydrusFileDomains (mediaID, serviceKey)
        SELECT ?, ? WHERE EXISTS (SELECT 1 FROM HydrusFiles WHERE mediaID = ?)`);
    try {
        for (const { mediaID, facts, inHydrus, domains, importedAt, seenAt } of sightings) {
            if (inHydrus && facts) {
                await upsert.run([mediaID, facts.extension, facts.isVideo ? 1 : 0, facts.width, facts.height, facts.size,
                    seenAt, importedAt]);
            } else if (facts) {
                await withFacts.run([facts.extension, facts.isVideo ? 1 : 0, facts.width, facts.height, facts.size,
                    inHydrus ? 1 : 0, seenAt, mediaID]);
            } else {
                await withoutFacts.run([inHydrus ? 1 : 0, seenAt, mediaID]);
            }
            await clearDomains.run([mediaID]);
            if (inHydrus) {
                for (const key of new Set(domains)) {
                    await addDomain.run([mediaID, key, mediaID]);
                }
            }
        }
    } finally {
        await upsert.finalize();
        await withFacts.finalize();
        await withoutFacts.finalize();
        await clearDomains.finalize();
        await addDomain.finalize();
    }
}

/* The recorded local file domains of `mediaIDs`, sorted, by media ID. Media with none are left out. */
const getHydrusFileDomains = async (db, mediaIDs: number[]): Promise<Map<number, string[]>> => {
    const result = new Map<number, string[]>();
    for (const ids of chunk([...new Set(mediaIDs)])) {
        const rows = await db.all(`
            SELECT mediaID, serviceKey FROM HydrusFileDomains
            WHERE mediaID IN (${ids.map(() => '?').join(', ')}) ORDER BY mediaID, serviceKey`, ids);
        for (const row of rows) {
            const list = result.get(row.mediaID) ?? [];
            list.push(row.serviceKey);
            result.set(row.mediaID, list);
        }
    }
    return result;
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

/* Deletes the HydrusFiles and HydrusFileDomains rows of `mediaIDs`, for purgeMediaRows. */
const deleteHydrusFilesForMedia = async (db, mediaIDs: number[]): Promise<void> => {
    for (const ids of chunk(mediaIDs)) {
        await db.run(`DELETE FROM HydrusFileDomains WHERE mediaID IN (${ids.map(() => '?').join(', ')})`, ids);
        await db.run(`DELETE FROM HydrusFiles WHERE mediaID IN (${ids.map(() => '?').join(', ')})`, ids);
    }
}

export {
    HYDRUS_FILE_COLUMNS, HydrusFileFacts, HydrusFileRow, HydrusFileSighting,
    LoanState, getLoanStates, upsertHydrusFiles, recordHydrusFiles, getHydrusFileDomains, getHydrusFilesForMedia, getHydrusFileByHash, deleteHydrusFilesForMedia,
};

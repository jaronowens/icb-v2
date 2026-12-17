import { getSetting, setSetting } from './settings';

/* The Settings key the Hydrus connection is stored under (specs/16-hydrus-integration). */
const CONNECTION_KEY: string = 'hydrus';

/* The Hydrus connection, as stored. accessKey must never leave the server: see hydrusService.ts for the public view. */
interface HydrusConnection {
    url: string;
    accessKey: string;
    userID: number | null; // the linked user; null after that user is deleted, until someone claims the link
    tagServices: string[];
    pushTagService: string;
    ratingService: string | null;
    reactionService: string | null;
    // where bought files go (specs/18-hydrus-loaned-media): a directory name from directories.json. Missing on
    // connections saved before it existed, which reads the same as null
    importDirectory?: string | null;
    // the Hydrus local file domains the sync mirrors (specs/19-hydrus-mirror). null, or missing on connections saved
    // before it existed, means every local file domain, worked out at each sync. [] mirrors nothing and prunes nothing
    mirrorDomains?: string[] | null;
}

type Reaction = 'like' | 'dislike';

/* What Hydrus looked like for one media item at its last sync. */
interface HydrusRecord {
    mediaID: number;
    userID: number | null; // the linked user when the rating and reaction were recorded
    tagServices: string[]; // the tag services this item has a record for
    tags: Map<string, string[]>; // by tag service key, exactly as Hydrus stores them
    ratingService: string | null; // null: no rating recorded
    rating: number | null;
    reactionService: string | null; // null: no reaction recorded
    reaction: Reaction | null;
    syncedAt: number;
}

/* SQLite's default limit on bound parameters is far above this; it just keeps IN lists a sensible size. */
const CHUNK: number = 500;

const chunks = <T>(items: T[]): T[][] => {
    const result: T[][] = [];
    for (let i = 0; i < items.length; i += CHUNK) {
        result.push(items.slice(i, i + CHUNK));
    }
    return result;
}

const getHydrusConnection = async (db): Promise<HydrusConnection | null> => {
    const value = await getSetting(db, CONNECTION_KEY);
    return value === undefined ? null : JSON.parse(value);
}

const setHydrusConnection = async (db, connection: HydrusConnection): Promise<void> => {
    await setSetting(db, CONNECTION_KEY, JSON.stringify(connection));
}

const deleteHydrusConnection = async (db): Promise<void> => {
    await db.run('DELETE FROM Settings WHERE key = ?', [CONNECTION_KEY]);
}

/* The records for these media, by media ID. Media with no record are left out. */
const getHydrusRecords = async (db, mediaIDs: number[]): Promise<Map<number, HydrusRecord>> => {
    const records = new Map<number, HydrusRecord>();
    for (const chunk of chunks([...new Set(mediaIDs)])) {
        const marks = chunk.map(() => '?').join(', ');
        const rows = await db.all(`SELECT * FROM HydrusMedia WHERE mediaID IN (${marks})`, chunk);
        for (const row of rows) {
            records.set(row.mediaID, {
                mediaID: row.mediaID,
                userID: row.userID,
                tagServices: JSON.parse(row.tagServices),
                tags: new Map(),
                ratingService: row.ratingService,
                rating: row.rating,
                reactionService: row.reactionService,
                reaction: row.reaction,
                syncedAt: row.syncedAt,
            });
        }
        const tags = await db.all(`SELECT mediaID, serviceKey, tag FROM HydrusTags WHERE mediaID IN (${marks}) ORDER BY tag`, chunk);
        for (const { mediaID, serviceKey, tag } of tags) {
            const record = records.get(mediaID);
            if (!record) {
                continue; // tag rows without a HydrusMedia row aren't written; ignore any that exist
            }
            const list = record.tags.get(serviceKey) ?? [];
            list.push(tag);
            record.tags.set(serviceKey, list);
        }
    }
    return records;
}

/* Replaces the record for one media item. Run inside the caller's transaction. */
const writeHydrusRecord = async (db, record: HydrusRecord): Promise<void> => {
    await db.run(
        `INSERT INTO HydrusMedia (mediaID, userID, tagServices, ratingService, rating, reactionService, reaction, syncedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (mediaID) DO UPDATE SET userID = excluded.userID, tagServices = excluded.tagServices,
             ratingService = excluded.ratingService, rating = excluded.rating, reactionService = excluded.reactionService,
             reaction = excluded.reaction, syncedAt = excluded.syncedAt`,
        [record.mediaID, record.userID, JSON.stringify(record.tagServices), record.ratingService, record.rating,
            record.reactionService, record.reaction, record.syncedAt]
    );
    await db.run('DELETE FROM HydrusTags WHERE mediaID = ?', [record.mediaID]);
    for (const [serviceKey, tags] of record.tags) {
        for (const tag of new Set(tags)) {
            await db.run('INSERT INTO HydrusTags (mediaID, serviceKey, tag) VALUES (?, ?, ?)', [record.mediaID, serviceKey, tag]);
        }
    }
}

/* When the item last synced, or null if it has no record. */
const getHydrusSyncedAt = async (db, mediaID: number): Promise<number | null> => {
    const row = await db.get('SELECT syncedAt FROM HydrusMedia WHERE mediaID = ?', [mediaID]);
    return row ? row.syncedAt : null;
}

const deleteHydrusRecordForMedia = async (db, mediaID: number): Promise<void> => {
    await db.run('DELETE FROM HydrusTags WHERE mediaID = ?', [mediaID]);
    await db.run('DELETE FROM HydrusMedia WHERE mediaID = ?', [mediaID]);
}

/* Forgets these tag services in every record, so adding one back later starts with a first sync. */
const deleteHydrusRecordForTagServices = async (db, serviceKeys: string[]): Promise<void> => {
    if (serviceKeys.length === 0) {
        return;
    }
    const removed = new Set(serviceKeys);
    const marks = serviceKeys.map(() => '?').join(', ');
    await db.run(`DELETE FROM HydrusTags WHERE serviceKey IN (${marks})`, serviceKeys);
    const rows = await db.all('SELECT mediaID, tagServices FROM HydrusMedia');
    for (const row of rows) {
        const services: string[] = JSON.parse(row.tagServices);
        const kept = services.filter(key => !removed.has(key));
        if (kept.length !== services.length) {
            await db.run('UPDATE HydrusMedia SET tagServices = ? WHERE mediaID = ?', [JSON.stringify(kept), row.mediaID]);
        }
    }
}

const deleteAllHydrusRecords = async (db): Promise<void> => {
    await db.run('DELETE FROM HydrusTags');
    await db.run('DELETE FROM HydrusMedia');
}

/* A user is being deleted: if they're the linked user, the link is cleared, so ratings stop syncing until someone claims it. */
const unlinkHydrusUser = async (db, userID: number): Promise<void> => {
    const connection = await getHydrusConnection(db);
    if (connection && connection.userID === userID) {
        await setHydrusConnection(db, { ...connection, userID: null });
    }
}

/* Media rows to sync, by ID: every row, or only `ids` (unknown IDs are left out). */
const getMediaForSync = async (db, ids?: number[]): Promise<{ id: number, imageHash: string }[]> => {
    if (ids === undefined) {
        return db.all('SELECT id, imageHash FROM Media ORDER BY id');
    }
    const rows: { id: number, imageHash: string }[] = [];
    for (const chunk of chunks([...new Set(ids)])) {
        rows.push(...await db.all(`SELECT id, imageHash FROM Media WHERE id IN (${chunk.map(() => '?').join(', ')})`, chunk));
    }
    return rows.sort((a, b) => a.id - b.id);
}

/* Each media item's tag names, sorted. Media with no tags map to []. */
const getTagNamesByMedia = async (db, mediaIDs: number[]): Promise<Map<number, string[]>> => {
    const result = new Map<number, string[]>(mediaIDs.map(id => [id, []]));
    for (const chunk of chunks([...new Set(mediaIDs)])) {
        const rows = await db.all(
            `SELECT mt.mediaID, t.name FROM Media_Tags mt JOIN Tags t ON t.id = mt.tagID
             WHERE mt.mediaID IN (${chunk.map(() => '?').join(', ')}) ORDER BY t.name`,
            chunk
        );
        // every ID is in the map from the start
        rows.forEach(row => result.get(row.mediaID)!.push(row.name));
    }
    return result;
}

export {
    getMediaForSync, getTagNamesByMedia, unlinkHydrusUser,
    HydrusConnection, HydrusRecord, Reaction,
    getHydrusConnection, setHydrusConnection, deleteHydrusConnection,
    getHydrusRecords, writeHydrusRecord, getHydrusSyncedAt,
    deleteHydrusRecordForMedia, deleteHydrusRecordForTagServices, deleteAllHydrusRecords,
};

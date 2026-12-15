/*
 * Collections and the media in them (specs/12-collections). Tags are stored as JSON array text; the service parses them.
 * Collections_Media.position orders the media inside one collection, Collections.position orders a user's list.
 * None of these open a transaction: the caller runs writes inside withTransaction.
 */
import { chunk } from '../util/chunk';

/* A Collections row joined to its owner. isPublic is 1/0 and tags is JSON text, as SQLite stores them. */
type CollectionRow = {
    id: number,
    userID: number,
    name: string,
    description: string | null,
    coverMediaID: number | null,
    tags: string,
    isPublic: number,
    position: number,
    createdAt: number,
    updatedAt: number,
    ownerUsername: string,
    ownerDisplayName: string,
};

type NewCollection = {
    userID: number,
    name: string,
    description: string | null,
    coverMediaID: number | null,
    tags: string,
    isPublic: boolean,
    position: number,
    now: number,
};

/* The columns an update may change. A field left out is left alone. */
type CollectionChanges = {
    name?: string,
    description?: string | null,
    coverMediaID?: number | null,
    tags?: string,
    isPublic?: boolean,
    updatedAt: number,
};

const SELECT_COLLECTION = `
    SELECT Collections.id, Collections.userID, Collections.name, Collections.description, Collections.coverMediaID,
           Collections.tags, Collections.isPublic, Collections.position, Collections.createdAt, Collections.updatedAt,
           Users.username AS ownerUsername, Users.displayName AS ownerDisplayName
    FROM Collections
    JOIN Users ON Users.id = Collections.userID`;

const getCollectionByID = async (db, id: number): Promise<CollectionRow | undefined> => {
    return db.get(`${SELECT_COLLECTION} WHERE Collections.id = ?`, [id]);
}

/* A user's collections in their own order. */
const getCollectionsForUser = async (db, userID: number): Promise<CollectionRow[]> => {
    return db.all(`${SELECT_COLLECTION} WHERE Collections.userID = ? ORDER BY Collections.position, Collections.id`, [userID]);
}

/* Returns the new collection's id. */
const insertCollection = async (db, collection: NewCollection): Promise<number> => {
    const result = await db.run(
        `INSERT INTO Collections (userID, name, description, coverMediaID, tags, isPublic, position, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            collection.userID, collection.name, collection.description, collection.coverMediaID, collection.tags,
            collection.isPublic ? 1 : 0, collection.position, collection.now, collection.now,
        ]
    );
    return result.lastID;
}

/* Writes the fields present in `changes`. Only fixed SQL text is interpolated: every value is bound. */
const updateCollectionRow = async (db, id: number, changes: CollectionChanges): Promise<void> => {
    const sets: string[] = ['updatedAt = ?'];
    const params: unknown[] = [changes.updatedAt];
    if (changes.name !== undefined) {
        sets.push('name = ?');
        params.push(changes.name);
    }
    if (changes.description !== undefined) {
        sets.push('description = ?');
        params.push(changes.description);
    }
    if (changes.coverMediaID !== undefined) {
        sets.push('coverMediaID = ?');
        params.push(changes.coverMediaID);
    }
    if (changes.tags !== undefined) {
        sets.push('tags = ?');
        params.push(changes.tags);
    }
    if (changes.isPublic !== undefined) {
        sets.push('isPublic = ?');
        params.push(changes.isPublic ? 1 : 0);
    }
    await db.run(`UPDATE Collections SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
}

/* Deletes the collection row only. The caller removes its media links too, since foreign keys aren't enforced. */
const deleteCollectionRow = async (db, id: number): Promise<void> => {
    await db.run('DELETE FROM Collections WHERE id = ?', [id]);
}

/* The media IDs in a collection, in collection order. */
const getMediaIDsForCollection = async (db, collectionID: number): Promise<number[]> => {
    const rows = await db.all('SELECT mediaID FROM Collections_Media WHERE collectionID = ? ORDER BY position', [collectionID]);
    return rows.map(row => row.mediaID);
}

/**
 * The media links of many collections at once, each collection's in collection order. Lets a list of collections be
 * built with one lookup per chunk instead of one per collection.
 */
const getMediaLinksForCollections = async (db, collectionIDs: number[]): Promise<{ collectionID: number, mediaID: number }[]> => {
    const links: { collectionID: number, mediaID: number }[] = [];
    for (const ids of chunk(collectionIDs)) {
        const rows = await db.all(
            `SELECT collectionID, mediaID FROM Collections_Media
             WHERE collectionID IN (${ids.map(() => '?').join(', ')})
             ORDER BY collectionID, position`,
            ids
        );
        links.push(...rows);
    }
    return links;
}

/* Makes `mediaIDs` the collection's complete media list: delete the links, then insert them with positions 0..n-1. */
const replaceCollectionMedia = async (db, collectionID: number, mediaIDs: number[]): Promise<void> => {
    await db.run('DELETE FROM Collections_Media WHERE collectionID = ?', [collectionID]);
    if (mediaIDs.length === 0) {
        return;
    }
    const statement = await db.prepare('INSERT INTO Collections_Media (collectionID, mediaID, position) VALUES (?, ?, ?)');
    try {
        for (let position = 0; position < mediaIDs.length; position++) {
            await statement.run([collectionID, mediaIDs[position], position]);
        }
    } finally {
        await statement.finalize();
    }
}

/* Removes every link from a collection to its media. */
const deleteCollectionMedia = async (db, collectionID: number): Promise<void> => {
    await db.run('DELETE FROM Collections_Media WHERE collectionID = ?', [collectionID]);
}

/* Which of `mediaIDs` name a Media row, mounted or not. */
const getExistingMediaIDs = async (db, mediaIDs: number[]): Promise<Set<number>> => {
    const existing = new Set<number>();
    for (const ids of chunk(mediaIDs)) {
        const rows = await db.all(`SELECT id FROM Media WHERE id IN (${ids.map(() => '?').join(', ')})`, ids);
        rows.forEach(row => existing.add(row.id));
    }
    return existing;
}

/**
 * Removes `mediaIDs` from every collection, for deleting media (specs/17-media-deletion). The collections that held
 * any of them get `updatedAt = now`, since their contents changed. Positions are left with gaps: ordering only needs
 * ORDER BY position, and the next PUT renumbers them. Uses idx_collections_media_mediaID.
 */
const deleteCollectionLinksForMedia = async (db, mediaIDs: number[], now: number): Promise<void> => {
    for (const ids of chunk(mediaIDs)) {
        const list = ids.map(() => '?').join(', ');
        await db.run(
            `UPDATE Collections SET updatedAt = ?
             WHERE id IN (SELECT collectionID FROM Collections_Media WHERE mediaID IN (${list}))`,
            [now, ...ids]
        );
        await db.run(`DELETE FROM Collections_Media WHERE mediaID IN (${list})`, ids);
    }
}

/* Clears every collection cover that is one of `mediaIDs`, setting `updatedAt = now` on those collections. */
const clearCoversForMedia = async (db, mediaIDs: number[], now: number): Promise<void> => {
    for (const ids of chunk(mediaIDs)) {
        await db.run(
            `UPDATE Collections SET coverMediaID = NULL, updatedAt = ? WHERE coverMediaID IN (${ids.map(() => '?').join(', ')})`,
            [now, ...ids]
        );
    }
}

/* The position a user's next collection takes: one past the last, so it goes at the end of their list. */
const getNextCollectionPosition = async (db, userID: number): Promise<number> => {
    const { next } = await db.get('SELECT COALESCE(MAX(position) + 1, 0) AS next FROM Collections WHERE userID = ?', [userID]);
    return next;
}

const getCollectionNames = async (db, userID: number): Promise<string[]> => {
    const rows = await db.all('SELECT name FROM Collections WHERE userID = ?', [userID]);
    return rows.map(row => row.name);
}

const getCollectionIDsForUser = async (db, userID: number): Promise<number[]> => {
    const rows = await db.all('SELECT id FROM Collections WHERE userID = ?', [userID]);
    return rows.map(row => row.id);
}

/* Sets each collection's position to its index in `orderedIDs`. */
const setCollectionPositions = async (db, orderedIDs: number[]): Promise<void> => {
    const statement = await db.prepare('UPDATE Collections SET position = ? WHERE id = ?');
    try {
        for (let position = 0; position < orderedIDs.length; position++) {
            await statement.run([position, orderedIDs[position]]);
        }
    } finally {
        await statement.finalize();
    }
}

export {
    CollectionRow,
    NewCollection,
    CollectionChanges,
    getCollectionByID,
    getCollectionsForUser,
    insertCollection,
    updateCollectionRow,
    deleteCollectionRow,
    getMediaIDsForCollection,
    getMediaLinksForCollections,
    replaceCollectionMedia,
    deleteCollectionMedia,
    getExistingMediaIDs,
    deleteCollectionLinksForMedia,
    clearCoversForMedia,
    getNextCollectionPosition,
    getCollectionNames,
    getCollectionIDsForUser,
    setCollectionPositions,
};

/*
 * Saved searches (specs/13-user-data): named GET /media queries. `query` is JSON text; the service parses and validates it.
 * Every lookup that serves a user is scoped by userID, so another user's search is the same as a missing one.
 * None of these open a transaction: the caller runs writes inside withTransaction.
 */

type SavedSearchRow = {
    id: number,
    userID: number,
    name: string,
    description: string | null,
    query: string,
    position: number,
    createdAt: number,
    updatedAt: number,
};

type NewSavedSearch = {
    userID: number,
    name: string,
    description: string | null,
    query: string,
    position: number,
    now: number,
};

/* The columns an update may change. A field left out is left alone. */
type SavedSearchChanges = {
    name?: string,
    description?: string | null,
    query?: string,
    updatedAt: number,
};

const SELECT_SAVED_SEARCH = 'SELECT id, userID, name, description, query, position, createdAt, updatedAt FROM SavedSearches';

const getSavedSearch = async (db, userID: number, id: number): Promise<SavedSearchRow | undefined> => {
    return db.get(`${SELECT_SAVED_SEARCH} WHERE userID = ? AND id = ?`, [userID, id]);
}

/* A user's saved searches in their own order. */
const getSavedSearchesForUser = async (db, userID: number): Promise<SavedSearchRow[]> => {
    return db.all(`${SELECT_SAVED_SEARCH} WHERE userID = ? ORDER BY position, id`, [userID]);
}

/* Returns the new search's id. */
const insertSavedSearch = async (db, search: NewSavedSearch): Promise<number> => {
    const result = await db.run(
        `INSERT INTO SavedSearches (userID, name, description, query, position, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [search.userID, search.name, search.description, search.query, search.position, search.now, search.now]
    );
    return result.lastID;
}

/* Writes the fields present in `changes`. Only fixed SQL text is interpolated: every value is bound. */
const updateSavedSearchRow = async (db, userID: number, id: number, changes: SavedSearchChanges): Promise<void> => {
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
    if (changes.query !== undefined) {
        sets.push('query = ?');
        params.push(changes.query);
    }
    await db.run(`UPDATE SavedSearches SET ${sets.join(', ')} WHERE userID = ? AND id = ?`, [...params, userID, id]);
}

/* Returns whether the search existed. */
const deleteSavedSearchRow = async (db, userID: number, id: number): Promise<boolean> => {
    const result = await db.run('DELETE FROM SavedSearches WHERE userID = ? AND id = ?', [userID, id]);
    return result.changes > 0;
}

const deleteSavedSearchesForUser = async (db, userID: number): Promise<void> => {
    await db.run('DELETE FROM SavedSearches WHERE userID = ?', [userID]);
}

/* Whether the user has a search with this name, ignoring case, other than `exceptID` (the one being renamed). */
const savedSearchNameTaken = async (db, userID: number, name: string, exceptID?: number): Promise<boolean> => {
    // the column is COLLATE NOCASE, so = ignores case
    const row = await db.get(
        'SELECT 1 FROM SavedSearches WHERE userID = ? AND name = ? AND id IS NOT ?',
        [userID, name, exceptID ?? null]
    );
    return !!row;
}

/* The position a user's next search takes: one past the last, so it goes at the end of their list. */
const getNextSavedSearchPosition = async (db, userID: number): Promise<number> => {
    const { next } = await db.get('SELECT COALESCE(MAX(position) + 1, 0) AS next FROM SavedSearches WHERE userID = ?', [userID]);
    return next;
}

const getSavedSearchIDsForUser = async (db, userID: number): Promise<number[]> => {
    const rows = await db.all('SELECT id FROM SavedSearches WHERE userID = ?', [userID]);
    return rows.map(row => row.id);
}

/* Sets each of the user's searches' position to its index in `orderedIDs`. */
const setSavedSearchPositions = async (db, userID: number, orderedIDs: number[]): Promise<void> => {
    const statement = await db.prepare('UPDATE SavedSearches SET position = ? WHERE userID = ? AND id = ?');
    try {
        for (let position = 0; position < orderedIDs.length; position++) {
            await statement.run([position, userID, orderedIDs[position]]);
        }
    } finally {
        await statement.finalize();
    }
}

/**
 * Every user's saved searches that have a `tags` key, as { id, query }. For tag renames: tags are global, so the
 * rewrite covers all users. Only the query is loaded.
 */
const getAllSavedQueriesWithTags = async (db): Promise<{ id: number, query: string }[]> => {
    return db.all(`SELECT id, query FROM SavedSearches WHERE json_type(query, '$.tags') IS NOT NULL`);
}

/* Writes a rewritten query without touching updatedAt, since the user didn't edit the search. */
const setSavedSearchQuery = async (db, id: number, query: string): Promise<void> => {
    await db.run('UPDATE SavedSearches SET query = ? WHERE id = ?', [query, id]);
}

export {
    SavedSearchRow,
    NewSavedSearch,
    SavedSearchChanges,
    getSavedSearch,
    getSavedSearchesForUser,
    insertSavedSearch,
    updateSavedSearchRow,
    deleteSavedSearchRow,
    deleteSavedSearchesForUser,
    savedSearchNameTaken,
    getNextSavedSearchPosition,
    getSavedSearchIDsForUser,
    setSavedSearchPositions,
    getAllSavedQueriesWithTags,
    setSavedSearchQuery,
};

/*
 * App data (specs/13-user-data): installed apps (UserApps), per-media JSON (AppMediaData) and documents (AppDocuments).
 * JSON values are stored as text and returned as text; the service parses, merges and size-checks them.
 * Data doesn't need the app to be installed, so the three tables are independent.
 * None of these open a transaction: the caller runs writes inside withTransaction.
 */
import { chunk } from '../util/chunk';

/* A UserApps row. enabled is 1/0 and settings is JSON text, as SQLite stores them. */
type UserAppRow = {
    userID: number,
    appID: string,
    enabled: number,
    position: number,
    settings: string,
    createdAt: number,
    updatedAt: number,
};

type NewUserApp = {
    userID: number,
    appID: string,
    enabled: boolean,
    position: number,
    settings: string,
    now: number,
};

/* The columns an update may change. A field left out is left alone. */
type UserAppChanges = {
    enabled?: boolean,
    settings?: string,
    updatedAt: number,
};

type AppMediaRow = { mediaID: number, data: string, updatedAt: number };
type AppDocumentRow = { key: string, data: string, createdAt: number, updatedAt: number };

/* Installed apps */

/* A user's installed apps in their own order. */
const getUserApps = async (db, userID: number): Promise<UserAppRow[]> => {
    return db.all('SELECT * FROM UserApps WHERE userID = ? ORDER BY position, appID', [userID]);
}

const getUserApp = async (db, userID: number, appID: string): Promise<UserAppRow | undefined> => {
    return db.get('SELECT * FROM UserApps WHERE userID = ? AND appID = ?', [userID, appID]);
}

const insertUserApp = async (db, app: NewUserApp): Promise<void> => {
    await db.run(
        `INSERT INTO UserApps (userID, appID, enabled, position, settings, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [app.userID, app.appID, app.enabled ? 1 : 0, app.position, app.settings, app.now, app.now]
    );
}

/* Writes the fields present in `changes`. Only fixed SQL text is interpolated: every value is bound. */
const updateUserApp = async (db, userID: number, appID: string, changes: UserAppChanges): Promise<void> => {
    const sets: string[] = ['updatedAt = ?'];
    const params: unknown[] = [changes.updatedAt];
    if (changes.enabled !== undefined) {
        sets.push('enabled = ?');
        params.push(changes.enabled ? 1 : 0);
    }
    if (changes.settings !== undefined) {
        sets.push('settings = ?');
        params.push(changes.settings);
    }
    await db.run(`UPDATE UserApps SET ${sets.join(', ')} WHERE userID = ? AND appID = ?`, [...params, userID, appID]);
}

/* Returns whether the app was installed. Its data is left alone. */
const deleteUserApp = async (db, userID: number, appID: string): Promise<boolean> => {
    const result = await db.run('DELETE FROM UserApps WHERE userID = ? AND appID = ?', [userID, appID]);
    return result.changes > 0;
}

/* The position a user's next app takes: one past the last, so it goes at the end of their list. */
const getNextUserAppPosition = async (db, userID: number): Promise<number> => {
    const { next } = await db.get('SELECT COALESCE(MAX(position) + 1, 0) AS next FROM UserApps WHERE userID = ?', [userID]);
    return next;
}

/* Sets each of the user's apps' position to its index in `orderedAppIDs`. */
const setUserAppPositions = async (db, userID: number, orderedAppIDs: string[]): Promise<void> => {
    const statement = await db.prepare('UPDATE UserApps SET position = ? WHERE userID = ? AND appID = ?');
    try {
        for (let position = 0; position < orderedAppIDs.length; position++) {
            await statement.run([position, userID, orderedAppIDs[position]]);
        }
    } finally {
        await statement.finalize();
    }
}

const deleteUserAppsForUser = async (db, userID: number): Promise<void> => {
    await db.run('DELETE FROM UserApps WHERE userID = ?', [userID]);
}

/* App media data */

/* The rows the app has for `mediaIDs`, in no particular order. Media with no data are left out. */
const getAppMediaData = async (db, userID: number, appID: string, mediaIDs: number[]): Promise<AppMediaRow[]> => {
    const rows: AppMediaRow[] = [];
    for (const ids of chunk(mediaIDs)) {
        rows.push(...await db.all(
            `SELECT mediaID, data, updatedAt FROM AppMediaData
             WHERE userID = ? AND appID = ? AND mediaID IN (${ids.map(() => '?').join(', ')})`,
            [userID, appID, ...ids]
        ));
    }
    return rows;
}

/**
 * Several apps' rows for `mediaIDs` at once, for GET /media?apps=. `appIDs` of null means every app that has data.
 * The app IDs are bound; only the number of placeholders is interpolated.
 */
const getAppMediaDataForApps = async (db, userID: number, appIDs: string[] | null, mediaIDs: number[]): Promise<(AppMediaRow & { appID: string })[]> => {
    if (appIDs !== null && appIDs.length === 0) {
        return [];
    }
    const appFilter = appIDs === null ? '' : `AND appID IN (${appIDs.map(() => '?').join(', ')})`;
    const rows: (AppMediaRow & { appID: string })[] = [];
    for (const ids of chunk(mediaIDs)) {
        rows.push(...await db.all(
            `SELECT appID, mediaID, data, updatedAt FROM AppMediaData
             WHERE userID = ? ${appFilter} AND mediaID IN (${ids.map(() => '?').join(', ')})`,
            [userID, ...(appIDs ?? []), ...ids]
        ));
    }
    return rows;
}

/* Up to `limit` of the app's rows with a media ID above `after`, by media ID. Ask for one extra to learn if there's a next page. */
const getAppMediaPage = async (db, userID: number, appID: string, after: number, limit: number): Promise<AppMediaRow[]> => {
    return db.all(
        `SELECT mediaID, data, updatedAt FROM AppMediaData
         WHERE userID = ? AND appID = ? AND mediaID > ?
         ORDER BY mediaID LIMIT ?`,
        [userID, appID, after, limit]
    );
}

/* Creates the row or replaces its data. The service merges `set` and `inc` first, so this writes the final value. */
const upsertAppMediaData = async (db, userID: number, appID: string, mediaID: number, data: string, now: number): Promise<void> => {
    await db.run(
        `INSERT INTO AppMediaData (userID, appID, mediaID, data, updatedAt) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (userID, appID, mediaID) DO UPDATE SET data = excluded.data, updatedAt = excluded.updatedAt`,
        [userID, appID, mediaID, data, now]
    );
}

/* All of one user's data for an app, for ?purge=true. */
const deleteAppMediaDataForApp = async (db, userID: number, appID: string): Promise<void> => {
    await db.run('DELETE FROM AppMediaData WHERE userID = ? AND appID = ?', [userID, appID]);
}

/* Every user's data for a media node. For when the Media row is deleted. */
const deleteAppMediaDataForMedia = async (db, mediaID: number): Promise<void> => {
    await db.run('DELETE FROM AppMediaData WHERE mediaID = ?', [mediaID]);
}

const deleteAppMediaDataForUser = async (db, userID: number): Promise<void> => {
    await db.run('DELETE FROM AppMediaData WHERE userID = ?', [userID]);
}

/* App documents */

/* The app's document keys, sorted, optionally only those that start with `prefix`. Matched with substr, so no LIKE wildcards to escape. */
const listAppDocuments = async (db, userID: number, appID: string, prefix: string = ''): Promise<{ key: string, updatedAt: number }[]> => {
    return db.all(
        `SELECT key, updatedAt FROM AppDocuments
         WHERE userID = ? AND appID = ? AND substr(key, 1, ?) = ?
         ORDER BY key`,
        [userID, appID, prefix.length, prefix]
    );
}

const getAppDocument = async (db, userID: number, appID: string, key: string): Promise<AppDocumentRow | undefined> => {
    return db.get(
        'SELECT key, data, createdAt, updatedAt FROM AppDocuments WHERE userID = ? AND appID = ? AND key = ?',
        [userID, appID, key]
    );
}

/* Creates the document or replaces its data. `createdAt` keeps the first write's time. */
const upsertAppDocument = async (db, userID: number, appID: string, key: string, data: string, now: number): Promise<void> => {
    await db.run(
        `INSERT INTO AppDocuments (userID, appID, key, data, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (userID, appID, key) DO UPDATE SET data = excluded.data, updatedAt = excluded.updatedAt`,
        [userID, appID, key, data, now, now]
    );
}

/* Returns whether the document existed. */
const deleteAppDocument = async (db, userID: number, appID: string, key: string): Promise<boolean> => {
    const result = await db.run('DELETE FROM AppDocuments WHERE userID = ? AND appID = ? AND key = ?', [userID, appID, key]);
    return result.changes > 0;
}

/* All of one user's documents for an app, for ?purge=true. */
const deleteAppDocumentsForApp = async (db, userID: number, appID: string): Promise<void> => {
    await db.run('DELETE FROM AppDocuments WHERE userID = ? AND appID = ?', [userID, appID]);
}

const deleteAppDocumentsForUser = async (db, userID: number): Promise<void> => {
    await db.run('DELETE FROM AppDocuments WHERE userID = ?', [userID]);
}

export {
    UserAppRow,
    NewUserApp,
    UserAppChanges,
    AppMediaRow,
    AppDocumentRow,
    getUserApps,
    getUserApp,
    insertUserApp,
    updateUserApp,
    deleteUserApp,
    getNextUserAppPosition,
    setUserAppPositions,
    deleteUserAppsForUser,
    getAppMediaData,
    getAppMediaDataForApps,
    getAppMediaPage,
    upsertAppMediaData,
    deleteAppMediaDataForApp,
    deleteAppMediaDataForMedia,
    deleteAppMediaDataForUser,
    listAppDocuments,
    getAppDocument,
    upsertAppDocument,
    deleteAppDocument,
    deleteAppDocumentsForApp,
    deleteAppDocumentsForUser,
};

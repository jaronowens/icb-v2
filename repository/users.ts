/*
 * Users (specs/11-user-profiles). Usernames are matched case-insensitively (the column is COLLATE NOCASE).
 * None of these open a transaction: the caller runs writes inside withTransaction.
 */
import { UserRow } from '../entity/user';

/* The user that exists in every database, and acts as the caller in single-user mode. */
const DEFAULT_USERNAME = 'default';

const countUsers = async (db): Promise<number> => {
    const { count } = await db.get('SELECT COUNT(*) AS count FROM Users');
    return count;
}

const getUserByID = async (db, id: number): Promise<UserRow | undefined> => {
    return db.get('SELECT id, username, displayName, pinHash FROM Users WHERE id = ?', [id]);
}

const getUserByUsername = async (db, username: string): Promise<UserRow | undefined> => {
    return db.get('SELECT id, username, displayName, pinHash FROM Users WHERE username = ?', [username]);
}

/* Returns the new user's id. Throws SQLITE_CONSTRAINT if the username is taken. */
const insertUser = async (db, user: { username: string, displayName: string, pinHash: string }): Promise<number> => {
    const result = await db.run(
        'INSERT INTO Users (username, displayName, pinHash, createdAt) VALUES (?, ?, ?, ?)',
        [user.username, user.displayName, user.pinHash, Date.now()]
    );
    return result.lastID;
}

const updateDisplayName = async (db, id: number, displayName: string): Promise<void> => {
    await db.run('UPDATE Users SET displayName = ? WHERE id = ?', [displayName, id]);
}

const updatePinHash = async (db, id: number, pinHash: string): Promise<void> => {
    await db.run('UPDATE Users SET pinHash = ? WHERE id = ?', [pinHash, id]);
}

export {
    DEFAULT_USERNAME,
    countUsers,
    getUserByID,
    getUserByUsername,
    insertUser,
    updateDisplayName,
    updatePinHash,
};

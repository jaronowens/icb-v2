import { chunk } from '../util/chunk';

/*
 * The blacklist of deleted media (specs/17-media-deletion). Hashes are lowercase hex sha256, as Media.imageHash: callers
 * lowercase what they're given before calling these. tags is JSON array text; the service parses it.
 * None of these open a transaction: the caller runs writes inside withTransaction.
 */

/* A DeletedMedia row as SQLite stores it. */
type DeletedMediaRow = {
    imageHash: string,
    deletedAt: number,
    name: string | null,
    extension: string | null,
    tags: string,
};

/* Adds entries. A hash that's already listed is replaced, so the newest snapshot wins. */
const insertDeletedMedia = async (db, rows: DeletedMediaRow[]): Promise<void> => {
    if (rows.length === 0) {
        return;
    }
    const statement = await db.prepare(
        'INSERT OR REPLACE INTO DeletedMedia (imageHash, deletedAt, name, extension, tags) VALUES (?, ?, ?, ?, ?)'
    );
    try {
        for (const row of rows) {
            await statement.run([row.imageHash, row.deletedAt, row.name, row.extension, row.tags]);
        }
    } finally {
        await statement.finalize();
    }
}

/* Every entry, newest first. */
const listDeletedMedia = async (db): Promise<DeletedMediaRow[]> => {
    return db.all('SELECT imageHash, deletedAt, name, extension, tags FROM DeletedMedia ORDER BY deletedAt DESC, imageHash');
}

const getDeletedMedia = async (db, imageHash: string): Promise<DeletedMediaRow | undefined> => {
    return db.get('SELECT imageHash, deletedAt, name, extension, tags FROM DeletedMedia WHERE imageHash = ?', [imageHash]);
}

/* Removes an entry. Returns whether there was one. */
const deleteDeletedMedia = async (db, imageHash: string): Promise<boolean> => {
    const result = await db.run('DELETE FROM DeletedMedia WHERE imageHash = ?', [imageHash]);
    return result.changes > 0;
}

/* Whether a hash is on the blacklist. Compares exactly, so pass it lowercased. */
const isBlacklisted = async (db, imageHash: string): Promise<boolean> => {
    return !!(await db.get('SELECT 1 FROM DeletedMedia WHERE imageHash = ?', [imageHash]));
}

/* The ones of `hashes` that are on the blacklist. Compares exactly, so pass them lowercased. */
const getBlacklistedHashes = async (db, hashes: string[]): Promise<Set<string>> => {
    const result = new Set<string>();
    for (const hashChunk of chunk([...new Set(hashes)])) {
        const rows = await db.all(
            `SELECT imageHash FROM DeletedMedia WHERE imageHash IN (${hashChunk.map(() => '?').join(', ')})`,
            hashChunk
        );
        rows.forEach(row => result.add(row.imageHash));
    }
    return result;
}

export { getBlacklistedHashes, DeletedMediaRow, insertDeletedMedia, listDeletedMedia, getDeletedMedia, deleteDeletedMedia, isBlacklisted };

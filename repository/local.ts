import { localFileNode } from "../entity/localFileNode";
import { chunk } from "../util/chunk";
const tableName: string = 'Local';

/* Rows per statement. 500 rows * 12 columns stays well under SQLite's bound-parameter limit (32766). */
const CHUNK_SIZE: number = 500;

/* Local rows for one directory, with just the columns startup sync needs to classify files. */
const readLocalNodesForDirectory = async (db, directoryPath: string) => {
    return db.all(
        `SELECT id, source, size, mtimeMs, imageHash, imageURL, width FROM ${tableName} WHERE directoryPath = ?`,
        [directoryPath]
    );
}

/* Inserts new nodes as unlinked (mediaID NULL). Doesn't open its own transaction: the caller runs it inside one. */
const insertLocalNodes = async (db, localNodes: localFileNode[]) => {
    for (let i = 0; i < localNodes.length; i += CHUNK_SIZE) {
        const chunk = localNodes.slice(i, i + CHUNK_SIZE);
        const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
        const query = `INSERT INTO ${tableName} (name, extension, isVideo, directoryPath, source, imageURL, size, mtimeMs, imageHash, width, height, mediaID) VALUES ${placeholders}`;

        const values = chunk.flatMap(node => [
            node.name,
            node.extension,
            node.isVideo,
            node.directoryPath,
            node.source,
            node.imageURL,
            node.size,
            node.mtimeMs,
            node.imageHash,
            node.width,
            node.height,
            null
        ]);
        await db.run(query, values);
    }
};

/* Runs one prepared statement for each item, then finalizes it. */
const runForEach = async <T>(db, query: string, items: T[], params: (item: T) => any[]) => {
    if (items.length === 0) {
        return;
    }
    const statement = await db.prepare(query);
    try {
        for (const item of items) {
            await statement.run(params(item));
        }
    } finally {
        await statement.finalize();
    }
}

/* Stores a re-hashed file's new hash, size, mtime, dimensions and URL, and unlinks it so it gets re-linked to Media. */
const updateChangedLocalNodes = async (db, localNodes: localFileNode[]) => {
    await runForEach(db,
        `UPDATE ${tableName} SET name = ?, imageURL = ?, imageHash = ?, size = ?, mtimeMs = ?, width = ?, height = ?, mediaID = NULL WHERE source = ?`,
        localNodes,
        node => [node.name, node.imageURL, node.imageHash, node.size, node.mtimeMs, node.width, node.height, node.source]
    );
}

/* Updates names and URLs for unchanged files whose directory `name` changed. */
const updateLocalNodeURLs = async (db, localNodes: localFileNode[]) => {
    await runForEach(db,
        `UPDATE ${tableName} SET name = ?, imageURL = ? WHERE source = ?`,
        localNodes,
        node => [node.name, node.imageURL, node.source]
    );
}

const deleteLocalNodes = async (db, sources: string[]) => {
    for (let i = 0; i < sources.length; i += CHUNK_SIZE) {
        const chunk = sources.slice(i, i + CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(', ');
        await db.run(`DELETE FROM ${tableName} WHERE source IN (${placeholders})`, chunk);
    }
}

/* Deletes rows from directories that are no longer in directories.json. An empty list deletes every row. */
const deleteLocalNodesOutsideDirectories = async (db, directoryPaths: string[]) => {
    let result;
    if (directoryPaths.length === 0) {
        result = await db.run(`DELETE FROM ${tableName}`);
    } else {
        const placeholders = directoryPaths.map(() => '?').join(', ');
        result = await db.run(`DELETE FROM ${tableName} WHERE directoryPath NOT IN (${placeholders})`, directoryPaths);
    }
    if (result.changes > 0) {
        console.log(`Removed ${result.changes} local nodes from directories no longer in directories.json`);
    }
}

const readLocalNodes = async (db) => {
    return (await db.all(`SELECT * from ${tableName}`));
}

/* Every Local file linked to a Media row, lowest id (the representative) first. */
const getLocalNodesForMedia = async (db, mediaID: number) => {
    return db.all(
        `SELECT id, name, extension, isVideo, imageURL, imageHash, source FROM ${tableName} WHERE mediaID = ? ORDER BY id`,
        [mediaID]
    );
}

const getLocalNodeBySource = async (db, source: string) => {
    return db.get(`SELECT id, mediaID, imageHash FROM ${tableName} WHERE source = ?`, [source]);
}

/* Every Local file with one of `hashes`, linked or not, lowest id first. For the blacklist (specs/17-media-deletion). */
const getLocalNodesByHash = async (db, hashes: string[]): Promise<{ id: number, imageHash: string, imageURL: string }[]> => {
    const rows: { id: number, imageHash: string, imageURL: string }[] = [];
    for (const hashChunk of chunk(hashes)) {
        rows.push(...await db.all(
            `SELECT id, imageHash, imageURL FROM ${tableName} WHERE imageHash IN (${hashChunk.map(() => '?').join(', ')}) ORDER BY id`,
            hashChunk
        ));
    }
    return rows;
}

/* Links every Local file with `imageHash` to `mediaID`. */
const linkLocalNodesByHash = async (db, imageHash: string, mediaID: number) => {
    await db.run(`UPDATE ${tableName} SET mediaID = ? WHERE imageHash = ?`, [mediaID, imageHash]);
}

const linkLocalNode = async (db, localID: number, mediaID: number) => {
    await db.run(`UPDATE ${tableName} SET mediaID = ? WHERE id = ?`, [mediaID, localID]);
}

export {
    readLocalNodesForDirectory,
    insertLocalNodes,
    updateChangedLocalNodes,
    updateLocalNodeURLs,
    deleteLocalNodes,
    deleteLocalNodesOutsideDirectories,
    readLocalNodes,
    getLocalNodesForMedia,
    getLocalNodeBySource,
    linkLocalNode,
    getLocalNodesByHash,
    linkLocalNodesByHash,
};

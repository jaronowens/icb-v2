import * as fs from 'node:fs';
import { checkForeignKeys, configureConnection, migrate } from '../repository/schema';
import { deleteLocalNodesOutsideDirectories } from '../repository/local';
import { populateMediaFromSource, syncUnlinkedLocalNodes, refreshMediaSources, synchronizeMedia } from '../repository/media';
import { syncDirectory } from './localFileService';
import { withTransaction } from '../util/transaction';

type Directory = { name: string, path: string };

// Directory names become route paths (/<name>/<file>). Express 5 rejects reserved characters
// in paths, so only allow names that are always safe.
const VALID_DIRECTORY_NAME = /^[A-Za-z0-9_-]+$/;

// 'thumbnails' is reserved: /thumbnails serves the thumbnail cache (specs/10-thumbnails), so a directory can't take that path.
const RESERVED_DIRECTORY_NAMES = ['thumbnails'];

const isValidDirectoryName = (name: string): boolean => VALID_DIRECTORY_NAME.test(name) && !RESERVED_DIRECTORY_NAMES.includes(name);

/**
 * Brings the database up to date with the directories on disk: migrates the schema, syncs each directory,
 * then creates, links, re-points and mounts Media rows. Resolves once the database is ready, rejects if any step
 * fails (a directory that can't be read is skipped, not a failure). Every write goes through withTransaction, so
 * startup can never nest a transaction inside a request's.
 *
 * `db` may be an open connection or the promise for one.
 */
const startup = async (db, directories: Directory[]): Promise<void> => {
    const connection = await db;
    await configureConnection(connection);
    await migrate(connection);
    await checkForeignKeys(connection);
    // Each step depends on the previous one finishing, so everything is awaited in order:
    // all Local changes, then Media rows for new hashes, linking, re-pointing sources, and mounting last.
    // syncDirectory skips a directory it can't read; any other error (a database write) stops startup
    for (const directory of directories.filter(directory => isValidDirectoryName(directory.name))) {
        await syncDirectory(directory.name, directory.path, connection, fs);
    }
    // Directories that couldn't be read or have an invalid name are still in directories.json, so their rows are kept
    await withTransaction(connection, () => deleteLocalNodesOutsideDirectories(connection, directories.map(directory => directory.path)));
    // one transaction, so a failure can't leave Media rows half-linked
    await withTransaction(connection, async () => {
        await populateMediaFromSource('Local', connection);
        await syncUnlinkedLocalNodes(connection);
        await refreshMediaSources(connection);
        await synchronizeMedia(connection, true);
    });
    console.log('Database ready');
}

export { startup, isValidDirectoryName, Directory };

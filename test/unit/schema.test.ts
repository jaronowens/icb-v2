import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { open } from 'sqlite';
import * as sqlite3 from 'sqlite3';
import { migrate, migrateTo, configureConnection, checkForeignKeys, CURRENT_VERSION, APPLICATION_ID } from '../../repository/schema';
import { createTestDb, insertTestMedia, insertTestUser } from '../helpers';

/* Every table, index and column definition, so two snapshots are equal only if the schema didn't change. */
const schemaSnapshot = async (db) => db.all('SELECT type, name, sql FROM sqlite_master ORDER BY type, name');

const columns = async (db, table: string) => (await db.all(`PRAGMA table_info(${table})`)).map(column => column.name);

/* A connection with no schema at all. */
const openEmpty = async () => {
    const db = await open({ filename: ':memory:', driver: sqlite3.Database });
    await configureConnection(db);
    return db;
}

describe('migrate', () => {
    let db;
    beforeEach(async () => { db = await createTestDb(); });
    afterEach(async () => { await db.close(); });

    it('takes an empty database to version 5, stamped with the application id', async () => {
        assert.equal(CURRENT_VERSION, 5);
        assert.equal((await db.get('PRAGMA user_version')).user_version, 5);
        assert.equal((await db.get('PRAGMA application_id')).application_id, APPLICATION_ID);
    });

    it('creates every table with its columns', async () => {
        const tables = (await db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")).map(row => row.name);
        assert.deepEqual(tables.sort(), [
            'AppDocuments', 'AppMediaData', 'Collections', 'Collections_Media', 'Comparisons', 'DeletedMedia', 'HydrusFileDomains', 'HydrusFiles', 'HydrusMedia', 'HydrusTags',
            'Local', 'Media', 'Media_Tags',
            'RankExclusions', 'RankState', 'SavedSearches', 'Settings', 'TagAffinities', 'Tags', 'UserApps', 'UserMedia', 'Users',
        ]);
        const expected: Record<string, string[]> = {
            Local: ['id', 'name', 'extension', 'isVideo', 'directoryPath', 'source', 'imageURL', 'size', 'mtimeMs', 'imageHash',
                'width', 'height', 'mediaID'],
            Media: ['id', 'type', 'isMounted', 'imageHash', 'sourceID', 'perceptualHash', 'tagsEditedAt'],
            Tags: ['id', 'name'],
            Media_Tags: ['mediaID', 'tagID'],
            Users: ['id', 'username', 'displayName', 'pinHash', 'createdAt'],
            Settings: ['key', 'value'],
            Collections: ['id', 'userID', 'name', 'description', 'coverMediaID', 'tags', 'isPublic', 'position', 'createdAt', 'updatedAt'],
            Collections_Media: ['collectionID', 'mediaID', 'position'],
            UserMedia: ['userID', 'mediaID', 'rating', 'reaction', 'views', 'chances', 'picks', 'createdAt', 'updatedAt'],
            SavedSearches: ['id', 'userID', 'name', 'description', 'query', 'position', 'createdAt', 'updatedAt'],
            UserApps: ['userID', 'appID', 'enabled', 'position', 'settings', 'createdAt', 'updatedAt'],
            AppMediaData: ['userID', 'appID', 'mediaID', 'data', 'updatedAt'],
            AppDocuments: ['userID', 'appID', 'key', 'data', 'createdAt', 'updatedAt'],
            Comparisons: ['id', 'userID', 'leftMediaID', 'rightMediaID', 'result', 'createdAt'],
            TagAffinities: ['userID', 'tagID', 'mu', 'sigma', 'comparisons'],
            RankExclusions: ['userID', 'pattern'],
            RankState: ['userID', 'modelVersion', 'stale'],
            HydrusMedia: ['mediaID', 'userID', 'tagServices', 'ratingService', 'rating', 'reactionService', 'reaction', 'syncedAt'],
            HydrusTags: ['mediaID', 'serviceKey', 'tag'],
            DeletedMedia: ['imageHash', 'deletedAt', 'name', 'extension', 'tags'],
            HydrusFiles: ['mediaID', 'extension', 'isVideo', 'width', 'height', 'size', 'inHydrus', 'seenAt', 'importedAt'],
            HydrusFileDomains: ['mediaID', 'serviceKey'],
        };
        for (const [table, names] of Object.entries(expected)) {
            assert.deepEqual(await columns(db, table), names, table);
        }
    });

    it('creates every index', async () => {
        const indexes = (await db.all("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'")).map(row => row.name);
        assert.deepEqual(indexes.sort(), [
            'idx_appmediadata_mediaID', 'idx_collections_media_mediaID', 'idx_collections_user_position',
            'idx_comparisons_left', 'idx_comparisons_pair', 'idx_comparisons_right', 'idx_comparisons_user',
            'idx_deletedmedia_deletedAt', 'idx_hydrusfiledomains_service', 'idx_local_directoryPath', 'idx_local_imageHash', 'idx_local_mediaID', 'idx_media_tags_tagID',
            'idx_savedsearches_user_position', 'idx_tagaffinities_tag',
            'idx_usermedia_mediaID', 'idx_usermedia_user_chances', 'idx_usermedia_user_picks', 'idx_usermedia_user_rating',
            'idx_usermedia_user_reaction', 'idx_usermedia_user_views',
        ]);
    });

    it('creates the default user with no PIN, and a 64-hex jwtSecret', async () => {
        const users = await db.all('SELECT username, displayName, pinHash FROM Users');
        assert.deepEqual(users, [{ username: 'default', displayName: 'Default User', pinHash: null }]);
        const secrets = await db.all("SELECT value FROM Settings WHERE key = 'jwtSecret'");
        assert.equal(secrets.length, 1);
        assert.match(secrets[0].value, /^[0-9a-f]{64}$/);
    });

    it('gives each database its own jwtSecret', async () => {
        const other = await createTestDb();
        try {
            const secret = async (d) => (await d.get("SELECT value FROM Settings WHERE key = 'jwtSecret'")).value;
            assert.notEqual(await secret(db), await secret(other));
        } finally {
            await other.close();
        }
    });

    it('treats usernames case-insensitively', async () => {
        await assert.rejects(
            db.run("INSERT INTO Users (username, displayName, pinHash, createdAt) VALUES ('DEFAULT', 'x', NULL, 0)"),
            /UNIQUE/
        );
    });

    it('enforces the UserMedia and SavedSearches constraints', async () => {
        const [mediaID, otherMediaID] = await insertTestMedia(db, 2);
        const other = await insertTestUser(db, 'other');
        const insert = (rating: unknown, reaction: unknown, views: number = 0, picks: number = 0) => db.run(
            'INSERT INTO UserMedia (userID, mediaID, rating, reaction, views, picks, createdAt, updatedAt) VALUES (1, ?, ?, ?, ?, ?, 0, 0)',
            [mediaID, rating, reaction, views, picks]
        );
        await assert.rejects(insert(6, null), /CHECK/);
        await assert.rejects(insert(-1, null), /CHECK/);
        await assert.rejects(insert(null, 'meh'), /CHECK/);
        await assert.rejects(insert(null, null, -1), /CHECK/);
        await assert.rejects(insert(null, null, 0, -1), /CHECK/);
        await assert.rejects(
            db.run('INSERT INTO UserMedia (userID, mediaID, chances, createdAt, updatedAt) VALUES (1, ?, -1, 0, 0)', [otherMediaID]),
            /CHECK/
        );
        await insert(0, 'like', 3, 2);
        assert.equal((await db.get('SELECT chances FROM UserMedia WHERE userID = 1 AND mediaID = ?', [mediaID])).chances, 0, 'chances defaults to 0');
        await assert.rejects(insert(1, null), /UNIQUE/);
        await db.run("INSERT INTO SavedSearches (userID, name, query, position, createdAt, updatedAt) VALUES (1, 'Elves', '{}', 0, 0, 0)");
        await assert.rejects(
            db.run("INSERT INTO SavedSearches (userID, name, query, position, createdAt, updatedAt) VALUES (1, 'ELVES', '{}', 1, 0, 0)"),
            /UNIQUE/
        );
        // the same name is fine for another user
        await db.run("INSERT INTO SavedSearches (userID, name, query, position, createdAt, updatedAt) VALUES (?, 'ELVES', '{}', 0, 0, 0)", [other.id]);
    });

    it('enforces the Comparisons and RankExclusions constraints', async () => {
        const [left, right] = await insertTestMedia(db, 2);
        const insert = (l: number, r: number, result: string) => db.run(
            'INSERT INTO Comparisons (userID, leftMediaID, rightMediaID, result, createdAt) VALUES (1, ?, ?, ?, 0)', [l, r, result]
        );
        await assert.rejects(insert(left, left, 'left'), /CHECK/);
        await assert.rejects(insert(left, right, 'tie'), /CHECK/);
        for (const result of ['left', 'right', 'draw']) {
            await insert(left, right, result);
        }
        // comparisons outlive their media, so these columns aren't foreign keys
        await insert(998, 999, 'left');
        await db.run("INSERT INTO RankExclusions (userID, pattern) VALUES (1, 'meta:')");
        await assert.rejects(db.run("INSERT INTO RankExclusions (userID, pattern) VALUES (1, 'meta:')"), /UNIQUE/);
    });

    it('allows each tag once, and each Media row to link a tag once', async () => {
        const [mediaID] = await insertTestMedia(db, 1);
        await db.run(`INSERT INTO Tags (name) VALUES ('elf')`);
        await assert.rejects(db.run(`INSERT INTO Tags (name) VALUES ('elf')`), /UNIQUE/);
        await db.run('INSERT INTO Media_Tags (mediaID, tagID) VALUES (?, 1)', [mediaID]);
        await assert.rejects(db.run('INSERT INTO Media_Tags (mediaID, tagID) VALUES (?, 1)', [mediaID]), /UNIQUE/);
    });

    it('changes nothing when run again', async () => {
        const before = await schemaSnapshot(db);
        await migrate(db);
        assert.deepEqual(await schemaSnapshot(db), before);
        assert.equal((await db.get('PRAGMA user_version')).user_version, CURRENT_VERSION);
    });

    it('refuses a database from before the schema reset, without changing it', async () => {
        const old = await openEmpty();
        try {
            // what an old database looks like: a user_version from the old numbering and no application id
            await old.run('CREATE TABLE Media (id INTEGER PRIMARY KEY, mediaCollectionID INTEGER)');
            await old.run('PRAGMA user_version = 10');
            const before = await schemaSnapshot(old);
            await assert.rejects(migrate(old), /predates the schema reset.*Delete db\/media\.sqlite3/);
            assert.deepEqual(await schemaSnapshot(old), before);
            assert.equal((await old.get('PRAGMA user_version')).user_version, 10);
        } finally {
            await old.close();
        }
    });

    it('migration 2 adds the Hydrus record and keeps existing data', async () => {
        const old = await openEmpty();
        try {
            await migrateTo(old, 1);
            const [mediaID] = await insertTestMedia(old, 1);
            await old.run('INSERT INTO UserMedia (userID, mediaID, rating, createdAt, updatedAt) VALUES (1, ?, 3, 0, 0)', [mediaID]);
            await migrateTo(old, 2);
            assert.equal((await old.get('PRAGMA user_version')).user_version, 2);
            assert.equal((await old.get('SELECT rating FROM UserMedia WHERE mediaID = ?', [mediaID])).rating, 3);

            await old.run(`INSERT INTO HydrusMedia (mediaID, userID, ratingService, rating, syncedAt) VALUES (?, 1, 'svc', 0, 0)`, [mediaID]);
            await old.run(`INSERT INTO HydrusTags (mediaID, serviceKey, tag) VALUES (?, 'svc', 'cat')`, [mediaID]);
            assert.equal((await old.get('SELECT tagServices FROM HydrusMedia')).tagServices, '[]');
            await assert.rejects(old.run(`INSERT INTO HydrusTags (mediaID, serviceKey, tag) VALUES (?, 'svc', 'cat')`, [mediaID]), /UNIQUE/);
            await assert.rejects(old.run(`INSERT INTO HydrusTags (mediaID, serviceKey, tag) VALUES (999, 'svc', 'cat')`), /FOREIGN KEY/);
            await assert.rejects(old.run(`INSERT INTO HydrusMedia (mediaID, syncedAt) VALUES (999, 0)`), /FOREIGN KEY/);
            await assert.rejects(old.run(`UPDATE HydrusMedia SET rating = 6`), /CHECK/);
            await assert.rejects(old.run(`UPDATE HydrusMedia SET reaction = 'meh'`), /CHECK/);
        } finally {
            await old.close();
        }
    });

    it('migration 3 adds the blacklist and keeps existing data', async () => {
        const old = await openEmpty();
        try {
            await migrateTo(old, 2);
            const [mediaID] = await insertTestMedia(old, 1);
            await old.run('INSERT INTO UserMedia (userID, mediaID, rating, createdAt, updatedAt) VALUES (1, ?, 4, 0, 0)', [mediaID]);
            await old.run(`INSERT INTO HydrusMedia (mediaID, userID, syncedAt) VALUES (?, 1, 5)`, [mediaID]);
            await migrateTo(old, 3);
            assert.equal((await old.get('PRAGMA user_version')).user_version, 3);
            assert.equal((await old.get('SELECT rating FROM UserMedia WHERE mediaID = ?', [mediaID])).rating, 4);
            assert.equal((await old.get('SELECT syncedAt FROM HydrusMedia WHERE mediaID = ?', [mediaID])).syncedAt, 5);

            await old.run(`INSERT INTO DeletedMedia (imageHash, deletedAt) VALUES ('${'a'.repeat(64)}', 1)`);
            assert.equal((await old.get('SELECT tags FROM DeletedMedia')).tags, '[]');
            await assert.rejects(old.run(`INSERT INTO DeletedMedia (imageHash, deletedAt) VALUES ('${'a'.repeat(64)}', 2)`), /UNIQUE/);
            await assert.rejects(old.run('INSERT INTO DeletedMedia (imageHash, deletedAt) VALUES (NULL, 2)'), /NOT NULL/);
            assert.deepEqual(await old.all('PRAGMA foreign_key_check'), []);
        } finally {
            await old.close();
        }
    });

    it('migration 4 adds HydrusFiles and keeps existing data', async () => {
        const old = await openEmpty();
        try {
            await migrateTo(old, 3);
            const [mediaID] = await insertTestMedia(old, 1);
            await old.run(`INSERT INTO DeletedMedia (imageHash, deletedAt) VALUES ('${'b'.repeat(64)}', 7)`);
            await migrateTo(old, 4);
            assert.equal((await old.get('PRAGMA user_version')).user_version, 4);
            assert.equal((await old.get('SELECT deletedAt FROM DeletedMedia')).deletedAt, 7);
            assert.equal((await old.get('SELECT COUNT(*) AS n FROM Media WHERE id = ?', [mediaID])).n, 1);

            await old.run(`INSERT INTO HydrusFiles (mediaID, extension, isVideo, size, inHydrus, seenAt) VALUES (?, 'jpg', 0, 10, 1, 1)`, [mediaID]);
            await assert.rejects(old.run(`INSERT INTO HydrusFiles (mediaID, extension, isVideo, size, inHydrus, seenAt) VALUES (?, 'jpg', 0, 10, 1, 1)`, [mediaID]), /UNIQUE|PRIMARY/);
            await assert.rejects(old.run(`INSERT INTO HydrusFiles (mediaID, extension, isVideo, size, inHydrus, seenAt) VALUES (99999, 'jpg', 0, 10, 1, 1)`), /FOREIGN KEY/);
            assert.deepEqual(await old.all('PRAGMA foreign_key_check'), []);
        } finally {
            await old.close();
        }
    });

    it('migration 5 adds the mirror columns and HydrusFileDomains, and keeps existing data', async () => {
        const old = await openEmpty();
        try {
            await migrateTo(old, 4);
            const [mediaID] = await insertTestMedia(old, 1);
            await old.run(`INSERT INTO HydrusFiles (mediaID, extension, isVideo, size, inHydrus, seenAt) VALUES (?, 'jpg', 0, 10, 1, 3)`, [mediaID]);
            await migrate(old);
            assert.equal((await old.get('PRAGMA user_version')).user_version, 5);
            const file = await old.get('SELECT seenAt, importedAt FROM HydrusFiles WHERE mediaID = ?', [mediaID]);
            assert.deepEqual(file, { seenAt: 3, importedAt: null });
            assert.equal((await old.get('SELECT tagsEditedAt FROM Media WHERE id = ?', [mediaID])).tagsEditedAt, null);

            await old.run(`INSERT INTO HydrusFileDomains (mediaID, serviceKey) VALUES (?, 'abc')`, [mediaID]);
            await assert.rejects(old.run(`INSERT INTO HydrusFileDomains (mediaID, serviceKey) VALUES (?, 'abc')`, [mediaID]), /UNIQUE|PRIMARY/);
            await assert.rejects(old.run(`INSERT INTO HydrusFileDomains (mediaID, serviceKey) VALUES (99999, 'abc')`), /FOREIGN KEY/);
            assert.deepEqual(await old.all('PRAGMA foreign_key_check'), []);
        } finally {
            await old.close();
        }
    });

    it('refuses a database newer than this code', async () => {
        await db.run(`PRAGMA user_version = ${CURRENT_VERSION + 1}`);
        await assert.rejects(migrate(db), /newer than this code supports/);
    });

    it('rolls back a failing migration and leaves user_version where it was', async () => {
        const empty = await openEmpty();
        try {
            // a table migration 1 creates, so its CREATE TABLE fails partway through the migration
            await empty.run('CREATE TABLE Tags (id INTEGER PRIMARY KEY)');
            await assert.rejects(migrateTo(empty, 1), /already exists/);
            assert.equal((await empty.get('PRAGMA user_version')).user_version, 0);
            assert.equal((await empty.get('PRAGMA application_id')).application_id, 0);
            const tables = (await empty.all("SELECT name FROM sqlite_master WHERE type = 'table'")).map(row => row.name);
            assert.deepEqual(tables, ['Tags'], 'the tables created before the failure are rolled back');
        } finally {
            await empty.close();
        }
    });
});

describe('foreign keys', () => {
    let db;
    beforeEach(async () => { db = await createTestDb(); });
    afterEach(async () => { await db.close(); });

    it('are enforced on a configured connection', async () => {
        assert.equal((await db.get('PRAGMA foreign_keys')).foreign_keys, 1);
        await assert.rejects(
            db.run('INSERT INTO UserMedia (userID, mediaID, createdAt, updatedAt) VALUES (1, 999, 0, 0)'),
            /FOREIGN KEY constraint failed/
        );
        await assert.rejects(
            db.run("INSERT INTO Collections (userID, name, position, createdAt, updatedAt) VALUES (999, 'x', 0, 0, 0)"),
            /FOREIGN KEY constraint failed/
        );
    });

    it('set Media.sourceID to NULL when its Local row is deleted', async () => {
        const { lastID: localID } = await db.run(
            `INSERT INTO Local (name, extension, isVideo, directoryPath, source, imageURL, size, mtimeMs, imageHash)
             VALUES ('a.png', 'png', 0, '/d', '/d/a.png', '/d/a.png', 1, 0, 'aa')`
        );
        const { lastID: mediaID } = await db.run(`INSERT INTO Media (type, isMounted, imageHash, sourceID) VALUES ('Local', 1, 'aa', ?)`, [localID]);
        await db.run('UPDATE Local SET mediaID = ? WHERE id = ?', [mediaID, localID]);
        await db.run('DELETE FROM Local WHERE id = ?', [localID]);
        assert.equal((await db.get('SELECT sourceID FROM Media WHERE id = ?', [mediaID])).sourceID, null);
    });

    it('set Local.mediaID to NULL when its Media row is deleted', async () => {
        const [mediaID] = await insertTestMedia(db, 1);
        const { lastID: localID } = await db.run(
            `INSERT INTO Local (name, extension, isVideo, directoryPath, source, imageURL, size, mtimeMs, imageHash, mediaID)
             VALUES ('a.png', 'png', 0, '/d', '/d/a.png', '/d/a.png', 1, 0, 'aa', ?)`, [mediaID]
        );
        await db.run('DELETE FROM Media WHERE id = ?', [mediaID]);
        assert.equal((await db.get('SELECT mediaID FROM Local WHERE id = ?', [localID])).mediaID, null);
    });

    it('checkForeignKeys finds nothing on a sound database, and reports violations', async () => {
        await checkForeignKeys(db);
        await db.run('PRAGMA foreign_keys = OFF');
        await db.run('INSERT INTO UserMedia (userID, mediaID, createdAt, updatedAt) VALUES (1, 999, 0, 0)');
        await db.run('PRAGMA foreign_keys = ON');
        await assert.rejects(checkForeignKeys(db), /1 foreign key violations: UserMedia row/);
    });
});

describe('configureConnection', () => {
    let dir: string;
    before(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'icb-connection-')); });
    after(async () => { await fs.rm(dir, { recursive: true, force: true }); });

    it('turns on foreign keys and WAL on a database file', async () => {
        const db = await open({ filename: path.join(dir, 'test.sqlite3'), driver: sqlite3.Database });
        try {
            await configureConnection(db);
            assert.equal((await db.get('PRAGMA foreign_keys')).foreign_keys, 1);
            assert.equal((await db.get('PRAGMA journal_mode')).journal_mode, 'wal');
            // NORMAL is 1
            assert.equal((await db.get('PRAGMA synchronous')).synchronous, 1);
        } finally {
            await db.close();
        }
    });
});

import * as assert from 'node:assert/strict';
import { open } from 'sqlite';
import * as sqlite3 from 'sqlite3';
import { migrate, migrateTo, CURRENT_VERSION } from '../../repository/schema';
import { createTestDb } from '../helpers';

/* Every table, index and column definition, so two snapshots are equal only if the schema didn't change. */
const schemaSnapshot = async (db) => db.all('SELECT type, name, sql FROM sqlite_master ORDER BY type, name');

describe('migrate', () => {
    let db;
    beforeEach(async () => { db = await createTestDb(); });
    afterEach(async () => { await db.close(); });

    it('takes an empty database to CURRENT_VERSION', async () => {
        const { user_version } = await db.get('PRAGMA user_version');
        assert.equal(user_version, CURRENT_VERSION);

        const tables = (await db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")).map(row => row.name);
        assert.deepEqual(tables.sort(), ['Collections', 'Collections_Media', 'Local', 'Media', 'Media_Tags', 'Settings', 'Tags', 'Users']);

        const localColumns = (await db.all('PRAGMA table_info(Local)')).map(column => column.name);
        assert.ok(localColumns.includes('width') && localColumns.includes('height'), 'Local has width and height (migration 2)');

        const mediaColumns = (await db.all('PRAGMA table_info(Media)')).map(column => column.name);
        assert.ok(mediaColumns.includes('perceptualHash'), 'Media has perceptualHash (migration 3)');
        assert.ok(!mediaColumns.includes('tags'), 'Media.tags is replaced by the Tags table (migration 4)');
        assert.ok(!localColumns.includes('previewURL'), 'previewURL is computed, not stored (migration 5)');
    });

    it('is at version 7, with the Collections tables (migration 7)', async () => {
        assert.equal(CURRENT_VERSION, 7);
        const columns = async (table: string) => (await db.all(`PRAGMA table_info(${table})`)).map(column => column.name);
        assert.deepEqual(await columns('Collections'), [
            'id', 'userID', 'name', 'description', 'coverMediaID', 'tags', 'isPublic', 'position', 'createdAt', 'updatedAt',
        ]);
        assert.deepEqual(await columns('Collections_Media'), ['collectionID', 'mediaID', 'position']);
        const indexes = (await db.all("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_collections%'")).map(row => row.name);
        assert.deepEqual(indexes.sort(), ['idx_collections_media_mediaID', 'idx_collections_user_position']);
    });

    it('creates the default user with no PIN, and a 64-hex jwtSecret (migration 6)', async () => {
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

    it('adds the default user and a secret to an existing database, keeping its data (5 -> 6)', async () => {
        const old = await open({ filename: ':memory:', driver: sqlite3.Database });
        try {
            await migrateTo(old, 5);
            const tables = (await old.all("SELECT name FROM sqlite_master WHERE type = 'table'")).map(row => row.name);
            assert.ok(!tables.includes('Users') && !tables.includes('Settings'));
            await old.run(`INSERT INTO Tags (name) VALUES ('elf')`);
            await migrate(old);
            assert.equal((await old.get('PRAGMA user_version')).user_version, CURRENT_VERSION);
            const users = await old.all('SELECT id, username, displayName, pinHash FROM Users');
            assert.deepEqual(users, [{ id: 1, username: 'default', displayName: 'Default User', pinHash: null }]);
            assert.match((await old.get("SELECT value FROM Settings WHERE key = 'jwtSecret'")).value, /^[0-9a-f]{64}$/);
            assert.deepEqual(await old.all('SELECT name FROM Tags'), [{ name: 'elf' }]);
        } finally {
            await old.close();
        }
    });

    it('adds the Collections tables to a version 6 database, keeping its users (6 -> 7)', async () => {
        const old = await open({ filename: ':memory:', driver: sqlite3.Database });
        try {
            await migrateTo(old, 6);
            const tables = (await old.all("SELECT name FROM sqlite_master WHERE type = 'table'")).map(row => row.name);
            assert.ok(tables.includes('Users') && !tables.includes('Collections') && !tables.includes('Collections_Media'));
            await old.run("INSERT INTO Users (username, displayName, pinHash, createdAt) VALUES ('lenny_face', 'Lenny', 'scrypt$x', 5)");
            const before = await old.all('SELECT * FROM Users ORDER BY id');
            assert.equal(before.length, 2);
            await migrate(old);
            assert.equal((await old.get('PRAGMA user_version')).user_version, CURRENT_VERSION);
            assert.deepEqual(await old.all('SELECT * FROM Users ORDER BY id'), before);
            assert.equal((await old.get('SELECT COUNT(*) AS n FROM Collections')).n, 0);
            assert.equal((await old.get('SELECT COUNT(*) AS n FROM Collections_Media')).n, 0);
        } finally {
            await old.close();
        }
    });

    it('keeps every Local row and drops previewURL (4 -> 5)', async () => {
        const old = await open({ filename: ':memory:', driver: sqlite3.Database });
        try {
            await migrateTo(old, 4);
            assert.ok((await old.all('PRAGMA table_info(Local)')).some(column => column.name === 'previewURL'));
            for (const name of ['a.png', 'b.jpg']) {
                await old.run(
                    `INSERT INTO Local (name, extension, is_video, directoryPath, source, imageURL, previewURL, size, mtimeMs, imageHash, mediaID)
                     VALUES (?, 'png', 0, '/d', ?, ?, ?, 10, 20, ?, -1)`,
                    [name, `/d/${name}`, `http://x/${name}`, `http://x/${name}`, `sha256:${name}`]
                );
            }
            await migrate(old);
            assert.equal((await old.get('PRAGMA user_version')).user_version, CURRENT_VERSION);
            assert.ok(!(await old.all('PRAGMA table_info(Local)')).some(column => column.name === 'previewURL'));
            assert.deepEqual(
                await old.all('SELECT name, imageURL, imageHash FROM Local ORDER BY id'),
                [
                    { name: 'a.png', imageURL: 'http://x/a.png', imageHash: 'sha256:a.png' },
                    { name: 'b.jpg', imageURL: 'http://x/b.jpg', imageHash: 'sha256:b.jpg' },
                ]
            );
        } finally {
            await old.close();
        }
    });

    it('keeps Media rows and their ids when moving tags into their own table (3 -> 4)', async () => {
        const old = await open({ filename: ':memory:', driver: sqlite3.Database });
        try {
            await migrateTo(old, 3);
            await old.run(`INSERT INTO Media (id, type, isMounted, tags, imageHash, sourceID) VALUES (7, 'Local', 1, NULL, 'sha256:a', NULL)`);
            await old.run(`INSERT INTO Media (id, type, isMounted, tags, imageHash, sourceID) VALUES (9, 'Local', 0, NULL, 'sha256:b', NULL)`);
            await migrate(old);
            assert.deepEqual(
                await old.all('SELECT id, imageHash, isMounted FROM Media ORDER BY id'),
                [{ id: 7, imageHash: 'sha256:a', isMounted: 1 }, { id: 9, imageHash: 'sha256:b', isMounted: 0 }]
            );
            assert.equal((await old.get('SELECT COUNT(*) AS n FROM Tags')).n, 0);
            assert.equal((await old.get('SELECT COUNT(*) AS n FROM Media_Tags')).n, 0);
        } finally {
            await old.close();
        }
    });

    it('allows each tag once, and each Media row to link a tag once', async () => {
        await db.run(`INSERT INTO Tags (name) VALUES ('elf')`);
        await assert.rejects(db.run(`INSERT INTO Tags (name) VALUES ('elf')`), /UNIQUE/);
        await db.run('INSERT INTO Media_Tags (mediaID, tagID) VALUES (1, 1)');
        await assert.rejects(db.run('INSERT INTO Media_Tags (mediaID, tagID) VALUES (1, 1)'), /UNIQUE/);
    });

    it('changes nothing when run again', async () => {
        const before = await schemaSnapshot(db);
        await migrate(db);
        assert.deepEqual(await schemaSnapshot(db), before);
        assert.equal((await db.get('PRAGMA user_version')).user_version, CURRENT_VERSION);
    });

    it('refuses a database newer than this code', async () => {
        await db.run(`PRAGMA user_version = ${CURRENT_VERSION + 1}`);
        await assert.rejects(migrate(db), /newer than this code supports/);
    });
});

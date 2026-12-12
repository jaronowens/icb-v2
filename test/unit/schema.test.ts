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
        assert.deepEqual(tables.sort(), [
            'AppDocuments', 'AppMediaData', 'Collections', 'Collections_Media', 'Comparisons', 'Local', 'Media', 'Media_Tags',
            'RankExclusions', 'RankState', 'SavedSearches', 'Settings', 'TagAffinities', 'Tags', 'UserApps', 'UserMedia', 'Users',
        ]);

        const localColumns = (await db.all('PRAGMA table_info(Local)')).map(column => column.name);
        assert.ok(localColumns.includes('width') && localColumns.includes('height'), 'Local has width and height (migration 2)');

        const mediaColumns = (await db.all('PRAGMA table_info(Media)')).map(column => column.name);
        assert.ok(mediaColumns.includes('perceptualHash'), 'Media has perceptualHash (migration 3)');
        assert.ok(!mediaColumns.includes('tags'), 'Media.tags is replaced by the Tags table (migration 4)');
        assert.ok(!localColumns.includes('previewURL'), 'previewURL is computed, not stored (migration 5)');
    });

    it('has the Collections tables (migration 7)', async () => {
        const columns = async (table: string) => (await db.all(`PRAGMA table_info(${table})`)).map(column => column.name);
        assert.deepEqual(await columns('Collections'), [
            'id', 'userID', 'name', 'description', 'coverMediaID', 'tags', 'isPublic', 'position', 'createdAt', 'updatedAt',
        ]);
        assert.deepEqual(await columns('Collections_Media'), ['collectionID', 'mediaID', 'position']);
        const indexes = (await db.all("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_collections%'")).map(row => row.name);
        assert.deepEqual(indexes.sort(), ['idx_collections_media_mediaID', 'idx_collections_user_position']);
    });

    it('is at version 10, with the tag ranking tables (migration 10)', async () => {
        assert.equal(CURRENT_VERSION, 10);
        const columns = async (table: string) => (await db.all(`PRAGMA table_info(${table})`)).map(column => column.name);
        assert.deepEqual(await columns('Comparisons'), ['id', 'userID', 'leftMediaID', 'rightMediaID', 'result', 'createdAt']);
        assert.deepEqual(await columns('TagAffinities'), ['userID', 'tagID', 'mu', 'sigma', 'comparisons']);
        assert.deepEqual(await columns('RankExclusions'), ['userID', 'pattern']);
        assert.deepEqual(await columns('RankState'), ['userID', 'modelVersion', 'stale']);
        const indexes = (await db.all("SELECT name FROM sqlite_master WHERE type = 'index' AND (name LIKE 'idx_comparisons%' OR name LIKE 'idx_tagaffinities%')"))
            .map(row => row.name);
        assert.deepEqual(indexes.sort(), [
            'idx_comparisons_left', 'idx_comparisons_pair', 'idx_comparisons_right', 'idx_comparisons_user', 'idx_tagaffinities_tag',
        ]);
    });

    it('enforces the Comparisons constraints', async () => {
        const insert = (left: number, right: number, result: string) => db.run(
            'INSERT INTO Comparisons (userID, leftMediaID, rightMediaID, result, createdAt) VALUES (1, ?, ?, ?, 0)', [left, right, result]
        );
        await assert.rejects(insert(1, 1, 'left'), /CHECK/);
        await assert.rejects(insert(1, 2, 'tie'), /CHECK/);
        for (const result of ['left', 'right', 'draw']) {
            await insert(1, 2, result);
        }
        await db.run("INSERT INTO RankExclusions (userID, pattern) VALUES (1, 'meta:')");
        await assert.rejects(db.run("INSERT INTO RankExclusions (userID, pattern) VALUES (1, 'meta:')"), /UNIQUE/);
    });

    it('has the user-data tables (migration 8) and UserMedia.chances (migration 9)', async () => {
        const columns = async (table: string) => (await db.all(`PRAGMA table_info(${table})`)).map(column => column.name);
        assert.deepEqual(await columns('UserMedia'), ['userID', 'mediaID', 'rating', 'reaction', 'views', 'picks', 'createdAt', 'updatedAt', 'chances']);
        assert.deepEqual(await columns('SavedSearches'), ['id', 'userID', 'name', 'description', 'query', 'position', 'createdAt', 'updatedAt']);
        assert.deepEqual(await columns('UserApps'), ['userID', 'appID', 'enabled', 'position', 'settings', 'createdAt', 'updatedAt']);
        assert.deepEqual(await columns('AppMediaData'), ['userID', 'appID', 'mediaID', 'data', 'updatedAt']);
        assert.deepEqual(await columns('AppDocuments'), ['userID', 'appID', 'key', 'data', 'createdAt', 'updatedAt']);
        const indexes = (await db.all("SELECT name FROM sqlite_master WHERE type = 'index' AND (name LIKE 'idx_usermedia%' OR name LIKE 'idx_savedsearches%' OR name LIKE 'idx_appmediadata%')"))
            .map(row => row.name);
        assert.deepEqual(indexes.sort(), [
            'idx_appmediadata_mediaID', 'idx_savedsearches_user_position', 'idx_usermedia_mediaID', 'idx_usermedia_user_chances',
            'idx_usermedia_user_picks',
            'idx_usermedia_user_rating', 'idx_usermedia_user_reaction', 'idx_usermedia_user_views',
        ]);
    });

    it('enforces the UserMedia, SavedSearches and app-data constraints', async () => {
        const insert = (rating: unknown, reaction: unknown, views: number = 0, picks: number = 0) => db.run(
            'INSERT INTO UserMedia (userID, mediaID, rating, reaction, views, picks, createdAt, updatedAt) VALUES (1, 1, ?, ?, ?, ?, 0, 0)',
            [rating, reaction, views, picks]
        );
        await assert.rejects(insert(6, null), /CHECK/);
        await assert.rejects(insert(-1, null), /CHECK/);
        await assert.rejects(insert(null, 'meh'), /CHECK/);
        await assert.rejects(insert(null, null, -1), /CHECK/);
        await assert.rejects(insert(null, null, 0, -1), /CHECK/);
        await assert.rejects(
            db.run('INSERT INTO UserMedia (userID, mediaID, chances, createdAt, updatedAt) VALUES (1, 2, -1, 0, 0)'),
            /CHECK/
        );
        await insert(0, 'like', 3, 2);
        assert.equal((await db.get('SELECT chances FROM UserMedia WHERE userID = 1 AND mediaID = 1')).chances, 0, 'chances defaults to 0');
        await assert.rejects(insert(1, null), /UNIQUE/);
        await db.run("INSERT INTO SavedSearches (userID, name, query, position, createdAt, updatedAt) VALUES (1, 'Elves', '{}', 0, 0, 0)");
        await assert.rejects(
            db.run("INSERT INTO SavedSearches (userID, name, query, position, createdAt, updatedAt) VALUES (1, 'ELVES', '{}', 1, 0, 0)"),
            /UNIQUE/
        );
        // the same name is fine for another user
        await db.run("INSERT INTO SavedSearches (userID, name, query, position, createdAt, updatedAt) VALUES (2, 'ELVES', '{}', 0, 0, 0)");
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

    it('adds the user-data tables to a version 7 database, keeping its users, collections and tags (7 -> 8)', async () => {
        const old = await open({ filename: ':memory:', driver: sqlite3.Database });
        try {
            await migrateTo(old, 7);
            const tables = (await old.all("SELECT name FROM sqlite_master WHERE type = 'table'")).map(row => row.name);
            assert.ok(tables.includes('Collections') && !tables.includes('UserMedia') && !tables.includes('SavedSearches'));
            await old.run("INSERT INTO Users (username, displayName, pinHash, createdAt) VALUES ('lenny_face', 'Lenny', 'scrypt$x', 5)");
            await old.run(`INSERT INTO Media (id, type, isMounted, imageHash, sourceID) VALUES (7, 'Local', 1, 'sha256:a', NULL)`);
            await old.run(`INSERT INTO Tags (name) VALUES ('elf')`);
            await old.run('INSERT INTO Media_Tags (mediaID, tagID) VALUES (7, 1)');
            await old.run(
                `INSERT INTO Collections (userID, name, description, coverMediaID, tags, isPublic, position, createdAt, updatedAt)
                 VALUES (2, 'Mine', NULL, 7, '[]', 0, 0, 5, 5)`
            );
            await old.run('INSERT INTO Collections_Media (collectionID, mediaID, position) VALUES (1, 7, 0)');
            const snapshot = async () => ({
                users: await old.all('SELECT * FROM Users ORDER BY id'),
                media: await old.all('SELECT * FROM Media ORDER BY id'),
                tags: await old.all('SELECT * FROM Tags ORDER BY id'),
                mediaTags: await old.all('SELECT * FROM Media_Tags'),
                collections: await old.all('SELECT * FROM Collections ORDER BY id'),
                collectionMedia: await old.all('SELECT * FROM Collections_Media'),
                settings: await old.all('SELECT * FROM Settings ORDER BY key'),
            });
            const before = await snapshot();
            assert.equal(before.users.length, 2);
            await migrate(old);
            assert.equal((await old.get('PRAGMA user_version')).user_version, CURRENT_VERSION);
            assert.deepEqual(await snapshot(), before);
            for (const table of ['UserMedia', 'SavedSearches', 'UserApps', 'AppMediaData', 'AppDocuments']) {
                assert.equal((await old.get(`SELECT COUNT(*) AS n FROM ${table}`)).n, 0, table);
            }
        } finally {
            await old.close();
        }
    });

    it('adds the tag ranking tables to a version 9 database, keeping its user data (9 -> 10)', async () => {
        const old = await open({ filename: ':memory:', driver: sqlite3.Database });
        try {
            await migrateTo(old, 9);
            await old.run(`INSERT INTO Media (id, type, isMounted, imageHash, sourceID) VALUES (7, 'Local', 1, 'sha256:a', NULL)`);
            await old.run(
                `INSERT INTO UserMedia (userID, mediaID, rating, reaction, views, chances, picks, createdAt, updatedAt)
                 VALUES (1, 7, 4, 'like', 3, 2, 1, 5, 6)`
            );
            const snapshot = async () => ({
                media: await old.all('SELECT * FROM Media ORDER BY id'),
                userMedia: await old.all('SELECT * FROM UserMedia'),
                users: await old.all('SELECT * FROM Users ORDER BY id'),
            });
            const before = await snapshot();
            await migrate(old);
            assert.equal((await old.get('PRAGMA user_version')).user_version, CURRENT_VERSION);
            assert.deepEqual(await snapshot(), before);
            for (const table of ['Comparisons', 'TagAffinities', 'RankExclusions', 'RankState']) {
                assert.equal((await old.get(`SELECT COUNT(*) AS n FROM ${table}`)).n, 0, table);
            }
        } finally {
            await old.close();
        }
    });

    it('adds UserMedia.chances to a version 8 database, starting each row at its views (8 -> 9)', async () => {
        const old = await open({ filename: ':memory:', driver: sqlite3.Database });
        try {
            await migrateTo(old, 8);
            const before = [
                { userID: 1, mediaID: 7, rating: 4, reaction: 'like', views: 12, picks: 3, createdAt: 5, updatedAt: 6 },
                { userID: 1, mediaID: 8, rating: null, reaction: null, views: 0, picks: 0, createdAt: 5, updatedAt: 5 },
                { userID: 2, mediaID: 7, rating: null, reaction: 'dislike', views: 4, picks: 0, createdAt: 7, updatedAt: 9 },
            ];
            for (const row of before) {
                await old.run(
                    `INSERT INTO UserMedia (userID, mediaID, rating, reaction, views, picks, createdAt, updatedAt)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                    [row.userID, row.mediaID, row.rating, row.reaction, row.views, row.picks, row.createdAt, row.updatedAt]
                );
            }
            await migrate(old);
            assert.equal((await old.get('PRAGMA user_version')).user_version, CURRENT_VERSION);
            const after = await old.all(
                `SELECT userID, mediaID, rating, reaction, views, picks, createdAt, updatedAt, chances
                 FROM UserMedia ORDER BY userID, mediaID`
            );
            assert.deepEqual(after, before.map(row => ({ ...row, chances: row.views })));
            const index = await old.get("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_usermedia_user_chances'");
            assert.ok(index, 'idx_usermedia_user_chances exists');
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

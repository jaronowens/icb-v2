import * as assert from 'node:assert/strict';
import { createTestDb, insertMountedTestMedia, insertTestMedia, insertTestUser, insertTagLink } from '../helpers';
import {
    insertDeletedMedia, listDeletedMedia, getDeletedMedia, deleteDeletedMedia, isBlacklisted,
} from '../../repository/deletedMedia';
import { deleteMedia, purgeMediaRows, parseDeleteBody } from '../../service/mediaDeletionService';
import { withTransaction } from '../../util/transaction';

/* Rows per dependent table that point at `id`. */
const dependents = async (db, id: number): Promise<Record<string, number>> => {
    const count = async (sql: string) => (await db.get(sql, [id])).n;
    return {
        Collections_Media: await count('SELECT COUNT(*) AS n FROM Collections_Media WHERE mediaID = ?'),
        covers: await count('SELECT COUNT(*) AS n FROM Collections WHERE coverMediaID = ?'),
        Media_Tags: await count('SELECT COUNT(*) AS n FROM Media_Tags WHERE mediaID = ?'),
        UserMedia: await count('SELECT COUNT(*) AS n FROM UserMedia WHERE mediaID = ?'),
        AppMediaData: await count('SELECT COUNT(*) AS n FROM AppMediaData WHERE mediaID = ?'),
        HydrusMedia: await count('SELECT COUNT(*) AS n FROM HydrusMedia WHERE mediaID = ?'),
        HydrusTags: await count('SELECT COUNT(*) AS n FROM HydrusTags WHERE mediaID = ?'),
        Media: await count('SELECT COUNT(*) AS n FROM Media WHERE id = ?'),
    };
}

const ALL_ONE = { Collections_Media: 1, covers: 1, Media_Tags: 2, UserMedia: 2, AppMediaData: 1, HydrusMedia: 1, HydrusTags: 1, Media: 1 };
const ALL_ZERO = { Collections_Media: 0, covers: 0, Media_Tags: 0, UserMedia: 0, AppMediaData: 0, HydrusMedia: 0, HydrusTags: 0, Media: 0 };

/*
 * Gives each of `ids` one row in every dependent table (two tags, two users' UserMedia), a collection of its own with it
 * as the cover (with `partner` in it too), and a comparison by user b against `partner`.
 */
const seed = async (db, ids: number[], users: { a: number, b: number }, partner: number) => {
    for (const id of ids) {
        const { lastID: collectionID } = await db.run(
            `INSERT INTO Collections (userID, name, coverMediaID, position, createdAt, updatedAt) VALUES (?, ?, ?, 0, 0, 0)`,
            [users.a, `c${id}`, id]
        );
        await db.run('INSERT INTO Collections_Media (collectionID, mediaID, position) VALUES (?, ?, 0)', [collectionID, id]);
        await db.run('INSERT INTO Collections_Media (collectionID, mediaID, position) VALUES (?, ?, 1)', [collectionID, partner]);
        await insertTagLink(db, id, 'cat');
        await insertTagLink(db, id, 'blurry');
        for (const user of [users.a, users.b]) {
            await db.run('INSERT INTO UserMedia (userID, mediaID, rating, createdAt, updatedAt) VALUES (?, ?, 3, 0, 0)', [user, id]);
        }
        await db.run(`INSERT INTO AppMediaData (userID, appID, mediaID, data, updatedAt) VALUES (?, 'app', ?, '{}', 0)`, [users.a, id]);
        await db.run('INSERT INTO HydrusMedia (mediaID, userID, syncedAt) VALUES (?, ?, 0)', [id, users.a]);
        await db.run(`INSERT INTO HydrusTags (mediaID, serviceKey, tag) VALUES (?, 'svc', 'cat')`, [id]);
        await db.run(`INSERT INTO Comparisons (userID, leftMediaID, rightMediaID, result, createdAt) VALUES (?, ?, ?, 'left', 0)`,
            [users.b, id, partner]);
    }
}

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

describe('DeletedMedia repository', () => {
    let db;
    beforeEach(async () => { db = await createTestDb(); });
    afterEach(async () => { await db.close(); });

    it('stores, lists newest first, reads and removes entries', async () => {
        await insertDeletedMedia(db, [
            { imageHash: HASH_A, deletedAt: 100, name: 'blurry.jpg', extension: 'jpg', tags: '["blurry","cat"]' },
            { imageHash: HASH_B, deletedAt: 200, name: null, extension: null, tags: '[]' },
        ]);
        assert.deepEqual((await listDeletedMedia(db)).map(row => row.imageHash), [HASH_B, HASH_A]);
        assert.deepEqual(await getDeletedMedia(db, HASH_A),
            { imageHash: HASH_A, deletedAt: 100, name: 'blurry.jpg', extension: 'jpg', tags: '["blurry","cat"]' });
        assert.equal(await deleteDeletedMedia(db, HASH_A), true);
        assert.equal(await deleteDeletedMedia(db, HASH_A), false);
        assert.equal(await getDeletedMedia(db, HASH_A), undefined);
    });

    it('replaces an entry for a hash already listed', async () => {
        await insertDeletedMedia(db, [{ imageHash: HASH_A, deletedAt: 1, name: 'old.jpg', extension: 'jpg', tags: '[]' }]);
        await insertDeletedMedia(db, [{ imageHash: HASH_A, deletedAt: 2, name: 'new.png', extension: 'png', tags: '["x"]' }]);
        assert.deepEqual(await listDeletedMedia(db),
            [{ imageHash: HASH_A, deletedAt: 2, name: 'new.png', extension: 'png', tags: '["x"]' }]);
    });

    it('isBlacklisted compares exactly, so callers lowercase first', async () => {
        await insertDeletedMedia(db, [{ imageHash: HASH_A, deletedAt: 1, name: null, extension: null, tags: '[]' }]);
        assert.equal(await isBlacklisted(db, HASH_A), true);
        assert.equal(await isBlacklisted(db, HASH_A.toUpperCase()), false);
        assert.equal(await isBlacklisted(db, HASH_B), false);
    });
});

describe('deleteMedia and purgeMediaRows', () => {
    let db, users, target: number, other: number, partner: number;
    beforeEach(async () => {
        db = await createTestDb();
        users = { a: 1, b: (await insertTestUser(db, 'b')).id };
        [target, other, partner] = await insertMountedTestMedia(db, 3);
        await seed(db, [target, other], users, partner);
        // insertMountedTestMedia sets Media.sourceID but leaves Local.mediaID NULL; link them as startup sync would
        await db.run('UPDATE Local SET mediaID = (SELECT id FROM Media WHERE Media.imageHash = Local.imageHash)');
        await db.run('INSERT INTO RankState (userID, modelVersion, stale) VALUES (?, 1, 0)', [users.b]);
    });
    afterEach(async () => { await db.close(); });

    it('removes every dependent row for the deleted media only, and keeps comparisons', async () => {
        assert.deepEqual(await dependents(db, target), ALL_ONE);
        const result = await deleteMedia(db, null, [target]);
        assert.deepEqual(result, { deleted: [target], notFound: [], skipped: [] });
        assert.deepEqual(await dependents(db, target), ALL_ZERO);
        assert.deepEqual(await dependents(db, other), ALL_ONE);
        // the partner stays in the deleted item's collection
        assert.equal((await db.get('SELECT COUNT(*) AS n FROM Collections_Media WHERE mediaID = ?', [partner])).n, 2);
        assert.equal((await db.get('SELECT COUNT(*) AS n FROM Comparisons WHERE leftMediaID = ?', [target])).n, 1);
        // the tags themselves stay
        assert.equal((await db.get('SELECT COUNT(*) AS n FROM Tags')).n, 2);
        assert.deepEqual(await db.all('PRAGMA foreign_key_check'), []);
    });

    it('unlinks the files, marks comparing users stale and touches the collections it left', async () => {
        const before = Date.now();
        await deleteMedia(db, null, [target]);
        assert.equal((await db.get('SELECT COUNT(*) AS n FROM Local WHERE mediaID IS NULL')).n, 1);
        assert.equal((await db.get('SELECT COUNT(*) AS n FROM Local')).n, 3);
        assert.equal((await db.get('SELECT stale FROM RankState WHERE userID = ?', [users.b])).stale, 1);
        const collections = await db.all('SELECT name, coverMediaID, updatedAt FROM Collections ORDER BY name');
        const byName = Object.fromEntries(collections.map(row => [row.name, row]));
        assert.equal(byName[`c${target}`].coverMediaID, null);
        assert.ok(byName[`c${target}`].updatedAt >= before);
        assert.equal(byName[`c${other}`].coverMediaID, other);
        assert.equal(byName[`c${other}`].updatedAt, 0);
    });

    it('also touches a collection that held the item without it being the cover', async () => {
        const { lastID } = await db.run(
            `INSERT INTO Collections (userID, name, position, createdAt, updatedAt) VALUES (1, 'plain', 1, 0, 0)`
        );
        await db.run('INSERT INTO Collections_Media (collectionID, mediaID, position) VALUES (?, ?, 0)', [lastID, target]);
        await deleteMedia(db, null, [target]);
        assert.ok((await db.get('SELECT updatedAt FROM Collections WHERE id = ?', [lastID])).updatedAt > 0);
    });

    it('blacklists the hash with the name, extension and sorted tags', async () => {
        const { imageHash } = await db.get('SELECT imageHash FROM Media WHERE id = ?', [target]);
        const name = (await db.get('SELECT Local.name FROM Media JOIN Local ON Local.id = Media.sourceID WHERE Media.id = ?', [target])).name;
        await deleteMedia(db, null, [target]);
        const entry = await getDeletedMedia(db, imageHash);
        assert.equal(entry.name, name);
        assert.equal(entry.extension, 'png');
        assert.equal(entry.tags, '["blurry","cat"]');
        assert.ok(entry.deletedAt > 0);
    });

    it('snapshots NULL name and extension for a row with no file', async () => {
        const [bare] = await insertTestMedia(db, 1);
        const { imageHash } = await db.get('SELECT imageHash FROM Media WHERE id = ?', [bare]);
        await deleteMedia(db, null, [bare]);
        const entry = await getDeletedMedia(db, imageHash);
        assert.equal(entry.name, null);
        assert.equal(entry.extension, null);
        assert.equal(entry.tags, '[]');
    });

    it('reports unknown IDs in the order given, and de-duplicates', async () => {
        const result = await deleteMedia(db, null, [9999, other, target, 8888, target]);
        assert.deepEqual(result, { deleted: [other, target], notFound: [9999, 8888], skipped: [] });
        assert.equal((await listDeletedMedia(db)).length, 2);
    });

    it('purgeMediaRows alone writes no blacklist entry', async () => {
        await withTransaction(db, () => purgeMediaRows(db, [target]));
        assert.deepEqual(await dependents(db, target), ALL_ZERO);
        assert.deepEqual(await listDeletedMedia(db), []);
        assert.equal((await db.get('SELECT stale FROM RankState WHERE userID = ?', [users.b])).stale, 1);
        assert.deepEqual(await db.all('PRAGMA foreign_key_check'), []);
    });

    it('rolls back the whole delete if any step fails', async () => {
        // the last step, the blacklist insert, fails
        await db.run(`CREATE TEMP TRIGGER fail_blacklist BEFORE INSERT ON DeletedMedia BEGIN SELECT RAISE(ABORT, 'injected'); END`);
        await assert.rejects(deleteMedia(db, null, [target]), /injected/);
        assert.deepEqual(await dependents(db, target), ALL_ONE);
        assert.equal((await db.get('SELECT stale FROM RankState WHERE userID = ?', [users.b])).stale, 0);
        assert.equal((await db.get('SELECT COUNT(*) AS n FROM Local WHERE mediaID IS NULL')).n, 0);
    });

    it('removes each deleted hash\'s thumbnails after the commit, and a failure there does not fail the delete', async () => {
        const removed: string[] = [];
        const thumbnails = {
            remove: async (hex: string) => {
                // the row is gone by the time the thumbnails are removed
                assert.equal((await db.get('SELECT COUNT(*) AS n FROM Media WHERE imageHash = ?', [hex])).n, 0);
                removed.push(hex);
                throw new Error('disk on fire');
            },
            allow: () => {},
        };
        const hashes = (await db.all('SELECT imageHash FROM Media WHERE id IN (?, ?) ORDER BY id', [target, other])).map(row => row.imageHash);
        const result = await deleteMedia(db, thumbnails, [target, other]);
        assert.deepEqual(result.deleted, [target, other]);
        assert.deepEqual(removed, hashes);
    });
});

describe('parseDeleteBody', () => {
    it('takes 1 to 500 positive integers and drops duplicates', () => {
        assert.deepEqual(parseDeleteBody({ media: [3, 1, 3] }), [3, 1]);
        assert.equal(parseDeleteBody({ media: Array.from({ length: 500 }, (_, i) => i + 1) }).length, 500);
    });

    it('refuses anything else with a 400', () => {
        const bad = [
            undefined, null, [], [1], {}, { media: [] }, { media: 1 }, { media: [0] }, { media: [-1] }, { media: [1.5] },
            { media: ['1'] }, { media: [null] }, { media: [1], extra: true }, { media: Array.from({ length: 501 }, (_, i) => i + 1) },
        ];
        for (const body of bad) {
            assert.throws(() => parseDeleteBody(body), (err: any) => err.status === 400, JSON.stringify(body));
        }
    });
});

describe('deleteMedia with skipMounted', () => {
    let db;
    beforeEach(async () => { db = await createTestDb(); });
    afterEach(async () => { await db.close(); });

    it('with skipMounted, leaves rows with a local file alone and reports them', async () => {
        const [mounted] = await insertTestMedia(db, 1);
        const { lastID: unmounted } = await db.run(`INSERT INTO Media (type, isMounted, imageHash) VALUES ('Hydrus', 0, ?)`, ['c'.repeat(64)]);
        const result = await deleteMedia(db, null, [mounted, unmounted, 9999], { skipMounted: true });
        assert.deepEqual(result, { deleted: [unmounted], notFound: [9999], skipped: [mounted] });
        assert.ok(await db.get('SELECT 1 FROM Media WHERE id = ?', [mounted]));
        assert.equal(await db.get('SELECT 1 FROM DeletedMedia WHERE imageHash = (SELECT imageHash FROM Media WHERE id = ?)', [mounted]), undefined);
    });
});

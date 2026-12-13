import * as assert from 'node:assert/strict';
import {
    getHydrusConnection, setHydrusConnection, deleteHydrusConnection, getHydrusRecords, writeHydrusRecord, getHydrusSyncedAt,
    deleteHydrusRecordForMedia, deleteHydrusRecordForTagServices, deleteAllHydrusRecords, HydrusRecord,
} from '../../repository/hydrus';
import { createTestDb, insertTestMedia } from '../helpers';

const record = (mediaID: number, overrides: Partial<HydrusRecord> = {}): HydrusRecord => ({
    mediaID, userID: 1, tagServices: ['a', 'b'], tags: new Map([['a', ['cat', 'dog']], ['b', ['cat']]]),
    ratingService: 'score', rating: 0, reactionService: null, reaction: null, syncedAt: 1000, ...overrides,
});

describe('Hydrus repository', () => {
    let db;
    let ids: number[];
    beforeEach(async () => {
        db = await createTestDb();
        ids = await insertTestMedia(db, 3);
    });
    afterEach(async () => { await db.close(); });

    it('stores, reads and deletes the connection', async () => {
        assert.equal(await getHydrusConnection(db), null);
        const connection = {
            url: 'http://localhost:45869', accessKey: 'k'.repeat(64), userID: 1, tagServices: ['a'], pushTagService: 'a',
            ratingService: null, reactionService: 'fav',
        };
        await setHydrusConnection(db, connection);
        assert.deepEqual(await getHydrusConnection(db), connection);
        await setHydrusConnection(db, { ...connection, userID: null });
        assert.equal((await getHydrusConnection(db)).userID, null);
        await deleteHydrusConnection(db);
        assert.equal(await getHydrusConnection(db), null);
        // other settings are untouched
        assert.ok(await db.get("SELECT 1 FROM Settings WHERE key = 'jwtSecret'"));
    });

    it('round-trips a record, and replaces it whole on the next write', async () => {
        await writeHydrusRecord(db, record(ids[0]));
        const read = (await getHydrusRecords(db, [ids[0], ids[1]]));
        assert.equal(read.size, 1);
        assert.deepEqual(read.get(ids[0]), record(ids[0]));

        await writeHydrusRecord(db, record(ids[0], { tags: new Map([['a', ['fox']]]), rating: null, ratingService: null, syncedAt: 2000 }));
        const again = (await getHydrusRecords(db, [ids[0]])).get(ids[0]);
        assert.deepEqual([...again.tags], [['a', ['fox']]]);
        assert.equal(again.rating, null);
        assert.equal(again.ratingService, null);
        assert.equal(await getHydrusSyncedAt(db, ids[0]), 2000);
        assert.equal(await getHydrusSyncedAt(db, ids[1]), null);
    });

    it('deletes the record for one media item', async () => {
        await writeHydrusRecord(db, record(ids[0]));
        await writeHydrusRecord(db, record(ids[1]));
        await deleteHydrusRecordForMedia(db, ids[0]);
        assert.deepEqual([...(await getHydrusRecords(db, ids)).keys()], [ids[1]]);
        assert.equal((await db.get('SELECT COUNT(*) AS n FROM HydrusTags WHERE mediaID = ?', [ids[0]])).n, 0);
    });

    it('forgets removed tag services in every record', async () => {
        await writeHydrusRecord(db, record(ids[0]));
        await writeHydrusRecord(db, record(ids[1], { tagServices: ['b'], tags: new Map([['b', ['x']]]) }));
        await deleteHydrusRecordForTagServices(db, ['b']);
        const read = await getHydrusRecords(db, ids);
        assert.deepEqual(read.get(ids[0]).tagServices, ['a']);
        assert.deepEqual([...read.get(ids[0]).tags.keys()], ['a']);
        assert.deepEqual(read.get(ids[1]).tagServices, []);
        assert.equal(read.get(ids[1]).tags.size, 0);
    });

    it('deletes every record', async () => {
        await writeHydrusRecord(db, record(ids[0]));
        await deleteAllHydrusRecords(db);
        assert.equal((await getHydrusRecords(db, ids)).size, 0);
        assert.equal((await db.get('SELECT COUNT(*) AS n FROM HydrusTags')).n, 0);
    });
});

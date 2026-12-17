import * as assert from 'node:assert/strict';
import { createTestDb, insertTestMedia, insertTagLink, insertTestUser } from '../helpers';
import { FakeHydrus, HYDRUS_KEYS as K } from '../helpers/fakeHydrus';
import { runSync, newReport, syncNewRowsInTransaction } from '../../service/hydrusSync';
import { upsertHydrusFiles, getHydrusFilesForMedia, getHydrusFileDomains } from '../../repository/hydrusFiles';
import { withTransaction } from '../../util/transaction';
import { createHydrusSyncJob } from '../../service/hydrusSyncJob';
import { HydrusConnection, getHydrusRecords, writeHydrusRecord } from '../../repository/hydrus';
import { applyUserMediaChanges } from '../../service/userMediaService';
import { setMediaTags } from '../../service/tagService';

const DEFAULT_USER = { id: 1, username: 'default', displayName: 'Default User', hasPin: false };

const connectionFor = (overrides: Partial<HydrusConnection> = {}): HydrusConnection => ({
    url: 'http://localhost:45869', accessKey: 'a'.repeat(64), userID: 1,
    tagServices: [K.myTags, K.downloaderTags], pushTagService: K.myTags,
    ratingService: K.score, reactionService: K.favorites, ...overrides,
});

describe('hydrusSync', () => {
    let db, fake: FakeHydrus, ids: number[], hashes: string[];
    let connection: HydrusConnection;

    beforeEach(async () => {
        db = await createTestDb();
        fake = new FakeHydrus();
        ids = await insertTestMedia(db, 4);
        hashes = [];
        for (const id of ids) {
            hashes.push((await db.get('SELECT imageHash FROM Media WHERE id = ?', [id])).imageHash);
        }
        connection = connectionFor();
    });
    afterEach(async () => { await db.close(); });

    const sync = async (options: { dryRun?: boolean, mediaIDs?: number[] } = {}, conn = connection) => {
        const report = newReport(options.dryRun ?? false);
        await runSync(db, fake.client(), conn, { dryRun: options.dryRun ?? false, mediaIDs: options.mediaIDs }, report);
        return report;
    };
    const mimiTags = async (id: number) => (await db.all(
        'SELECT t.name FROM Media_Tags mt JOIN Tags t ON t.id = mt.tagID WHERE mt.mediaID = ? ORDER BY t.name', [id]
    )).map(row => row.name);
    const userRow = async (id: number, userID = 1) => db.get('SELECT rating, reaction FROM UserMedia WHERE userID = ? AND mediaID = ?', [userID, id]);
    const setUser = (id: number, values: { rating?: number | null, reaction?: string | null }, user = DEFAULT_USER) =>
        applyUserMediaChanges(db, user, [{ mediaID: id, ...values }]);
    const hydrusUnion = (hash: string) => [...new Set([...fake.tagsOf(hash, K.myTags), ...fake.tagsOf(hash, K.downloaderTags)])].sort();

    /* Media 0: tagged on both sides. Media 1: rated on both sides. Media 2: only in Mimi. Media 3: only in Hydrus's trash. */
    const setUpFirstSync = async () => {
        await insertTagLink(db, ids[0], 'shared');
        await insertTagLink(db, ids[0], 'mimi only');
        fake.addFile(hashes[0], { tags: { [K.myTags]: ['shared', 'mine'], [K.downloaderTags]: ['creator:owler'] }, ratings: { [K.score]: 4 } });
        await setUser(ids[1], { rating: 2, reaction: 'like' });
        fake.addFile(hashes[1], { domains: [K.repository], ratings: { [K.score]: 5, [K.favorites]: null } });
        fake.addFile(hashes[3], { domains: [K.trash], tags: { [K.myTags]: ['trashed'] } });
    };

    it('a dry run changes nothing on either side and reports what a real sync would do', async () => {
        await setUpFirstSync();
        const before = JSON.stringify([...fake.files]);
        const report = await sync({ dryRun: true });
        assert.equal(JSON.stringify([...fake.files]), before);
        assert.deepEqual(await mimiTags(ids[0]), ['mimi only', 'shared']);
        assert.equal((await db.get('SELECT COUNT(*) AS n FROM HydrusMedia')).n, 0);
        assert.equal(fake.callsTo('addTags').length + fake.callsTo('setRating').length, 0);
        assert.equal(report.dryRun, true);
        assert.deepEqual(report.totals, {
            checked: 4, linked: 2, mimiTagsAdded: 2, mimiTagsRemoved: 0, hydrusTagsAdded: 1, hydrusTagsRemoved: 0,
            mimiRatingsChanged: 1, hydrusRatingsChanged: 2, conflicts: 1, skippedItems: 0, created: 0, pruned: 0,
        });
    });

    it('a first sync leaves both sides with the union and copies ratings, with Mimi winning a disagreement', async () => {
        await setUpFirstSync();
        const report = await sync();
        assert.deepEqual(await mimiTags(ids[0]), ['creator:owler', 'mimi only', 'mine', 'shared']);
        assert.deepEqual(fake.tagsOf(hashes[0], K.myTags), ['mimi only', 'mine', 'shared'], 'Mimi\'s tag goes to my tags');
        assert.deepEqual(await userRow(ids[0]), { rating: 4, reaction: null }, 'Hydrus\'s score is copied');
        assert.equal(fake.ratingOf(hashes[1], K.score), 2, 'both rated: Mimi wins');
        assert.equal(fake.ratingOf(hashes[1], K.favorites), true, 'Mimi\'s like is copied');
        assert.deepEqual(report.items.find(item => item.mediaID === ids[1]).conflicts, ['rating']);
        assert.deepEqual(await mimiTags(ids[3]), [], 'a file only in the trash isn\'t linked');
        const records = await getHydrusRecords(db, ids);
        assert.deepEqual([...records.keys()].sort(), [ids[0], ids[1]]);
        assert.equal(records.get(ids[1]).rating, 2);
        assert.equal(records.get(ids[1]).reaction, 'like');
        assert.equal(report.state, 'running', 'runSync leaves the final state to the job');
    });

    it('after any sync, Mimi\'s tags equal the union of the synced services, and a second sync changes nothing', async () => {
        await setUpFirstSync();
        await sync();
        for (const [i, hash] of hashes.slice(0, 2).entries()) {
            assert.deepEqual(await mimiTags(ids[i]), hydrusUnion(hash));
        }
        const calls = fake.calls.length;
        const again = await sync();
        assert.deepEqual(again.items, []);
        assert.equal(again.totals.mimiTagsAdded + again.totals.hydrusTagsAdded + again.totals.mimiRatingsChanged + again.totals.hydrusRatingsChanged, 0);
        // the listing searches each mirrored domain (my files and repository), then the combined domains for the order
        assert.deepEqual(fake.calls.slice(calls).map(call => call.method), ['getServices', 'searchFiles', 'searchFiles', 'searchFiles', 'getMetadata'], 'no writes');
    });

    it('copies later changes each way: the worked example', async () => {
        await setUpFirstSync();
        await sync();
        // in Mimi: rate media 0 a 4 -> 3 and drop its tag "mine"; in Hydrus: the downloader tags media 1
        await setUser(ids[0], { rating: 3 });
        await setMediaTags(db, ids[0], (await mimiTags(ids[0])).filter(tag => tag !== 'mine'));
        fake.files.get(hashes[1]).tags.set(K.downloaderTags, new Set(['creator:owler']));
        const report = await sync();
        assert.equal(fake.ratingOf(hashes[0], K.score), 3);
        assert.deepEqual(fake.tagsOf(hashes[0], K.myTags), ['mimi only', 'shared']);
        assert.deepEqual(await mimiTags(ids[1]), ['creator:owler']);
        assert.deepEqual(report.items.map(item => item.mediaID), [ids[0], ids[1]]);

        // then both sides change media 0's rating: Mimi wins
        await setUser(ids[0], { rating: 2 });
        fake.files.get(hashes[0]).ratings[K.score] = 5;
        const conflict = await sync();
        assert.equal(fake.ratingOf(hashes[0], K.score), 2);
        assert.equal((await userRow(ids[0])).rating, 2);
        assert.equal(conflict.totals.conflicts, 1);
    });

    it('a Hydrus removal reaches Mimi, and a Mimi removal leaves every service that has the tag', async () => {
        await insertTagLink(db, ids[0], 'both');
        fake.addFile(hashes[0], { tags: { [K.myTags]: ['both', 'hydrus gone'], [K.downloaderTags]: ['both'] } });
        await sync();
        fake.files.get(hashes[0]).tags.get(K.myTags).delete('hydrus gone');
        await setMediaTags(db, ids[0], ['hydrus gone']);
        await sync();
        // "both" was removed in Mimi: gone from both services. "hydrus gone" was removed in Hydrus: gone from Mimi.
        assert.deepEqual(hydrusUnion(hashes[0]), []);
        assert.deepEqual(await mimiTags(ids[0]), []);
    });

    it('reads and writes only the linked user\'s ratings', async () => {
        const bob = await insertTestUser(db, 'bob');
        await setUser(ids[0], { rating: 1, reaction: 'dislike' }, bob);
        fake.addFile(hashes[0], { ratings: { [K.score]: 4, [K.favorites]: true } });
        await sync();
        assert.deepEqual(await userRow(ids[0], bob.id), { rating: 1, reaction: 'dislike' });
        assert.deepEqual(await userRow(ids[0]), { rating: 4, reaction: 'like' });
        assert.equal(fake.ratingOf(hashes[0]), 4);

        // linked to bob instead: the record's ratings were the default user's, so bob's sync starts fresh and Mimi wins
        await sync({}, connectionFor({ userID: bob.id }));
        assert.equal(fake.ratingOf(hashes[0]), 1);
        assert.equal(fake.ratingOf(hashes[0], K.favorites), false);
        assert.deepEqual(await userRow(ids[0]), { rating: 4, reaction: 'like' }, 'the default user is left alone');
    });

    it('with no linked user, or no rating services, only tags sync', async () => {
        await setUser(ids[0], { rating: 3 });
        fake.addFile(hashes[0], { tags: { [K.myTags]: ['x'] }, ratings: { [K.score]: 5 } });
        await sync({}, connectionFor({ userID: null }));
        assert.deepEqual(await mimiTags(ids[0]), ['x']);
        assert.equal((await userRow(ids[0])).rating, 3);
        assert.equal(fake.ratingOf(hashes[0]), 5);
        await sync({}, connectionFor({ ratingService: null, reactionService: null }));
        assert.equal((await userRow(ids[0])).rating, 3);
        const record = (await getHydrusRecords(db, [ids[0]])).get(ids[0]);
        assert.equal(record.ratingService, null);
    });

    it('a recorded rating from another rating service counts as no record', async () => {
        await setUser(ids[0], { rating: 3 });
        fake.addFile(hashes[0], { ratings: { [K.score]: 3 } });
        await writeHydrusRecord(db, {
            mediaID: ids[0], userID: 1, tagServices: [], tags: new Map(), ratingService: 'old-service', rating: 5,
            reactionService: null, reaction: null, syncedAt: 0,
        });
        await sync();
        // with the old record counted, Mimi 3 / Hydrus 3 / record 5 would agree anyway; check the record moved to the new service
        const record = (await getHydrusRecords(db, [ids[0]])).get(ids[0]);
        assert.equal(record.ratingService, K.score);
        assert.equal(record.rating, 3);
    });

    it('skips a file that left Hydrus, keeping its record, and carries on when it comes back', async () => {
        await insertTagLink(db, ids[0], 'cat');
        fake.addFile(hashes[0], { tags: { [K.myTags]: ['cat'] } });
        await sync();
        fake.files.get(hashes[0]).domains = new Set([K.trash]);
        await setMediaTags(db, ids[0], []);
        const report = await sync();
        assert.equal(report.totals.skippedItems, 1);
        assert.match(report.items[0].skipped, /no longer/);
        assert.ok((await getHydrusRecords(db, [ids[0]])).has(ids[0]));
        assert.deepEqual(fake.tagsOf(hashes[0]), ['cat'], 'untouched while trashed');
        fake.files.get(hashes[0]).domains = new Set([K.myFiles]);
        await sync();
        assert.deepEqual(fake.tagsOf(hashes[0]), [], 'the removal made meanwhile is sent once it\'s back');
    });

    it('never sends media Hydrus doesn\'t have', async () => {
        await insertTagLink(db, ids[2], 'only mimi');
        await setUser(ids[2], { rating: 5 });
        await sync();
        assert.equal(fake.callsTo('addTags').length + fake.callsTo('setRating').length, 0);
        assert.equal(fake.files.has(hashes[2]), false);
    });

    it('a failed Hydrus write leaves Mimi and the record unchanged, and the next sync removes nothing', async () => {
        await insertTagLink(db, ids[0], 'mimi tag');
        await setUser(ids[0], { rating: 4 });
        fake.addFile(hashes[0], { tags: { [K.myTags]: ['hydrus tag'] } });
        fake.addFile(hashes[1], { tags: { [K.myTags]: ['other'] } });
        fake.failNext('setRating');
        await assert.rejects(sync(), /fake setRating failure/);
        assert.deepEqual(await mimiTags(ids[0]), ['mimi tag']);
        assert.equal((await db.get('SELECT COUNT(*) AS n FROM HydrusMedia')).n, 0);
        // Hydrus took the tag write before the rating write failed
        assert.deepEqual(fake.tagsOf(hashes[0]), ['hydrus tag', 'mimi tag']);
        await sync();
        assert.deepEqual(await mimiTags(ids[0]), ['hydrus tag', 'mimi tag']);
        assert.deepEqual(fake.tagsOf(hashes[0]), ['hydrus tag', 'mimi tag']);
        assert.equal(fake.ratingOf(hashes[0]), 4);
        assert.deepEqual(await mimiTags(ids[1]), ['other']);
    });

    it('skips values Mimi can\'t hold, and counts display-only tags', async () => {
        fake.addFile(hashes[0], {
            tags: { [K.myTags]: ['ok', '-bad'] }, parents: { [K.myTags]: ['animal', 'ok'] }, ratings: { [K.score]: 7 },
        });
        const report = await sync();
        assert.deepEqual(report.skippedTags, [{ mediaID: ids[0], serviceKey: K.myTags, tag: '-bad' }]);
        assert.equal(report.displayOnlyTags, 1);
        assert.deepEqual(await mimiTags(ids[0]), ['ok']);
        assert.match(report.items[0].skipped, /isn't a 0-5 rating/);
        assert.equal(await userRow(ids[0]), undefined);
        const record = (await getHydrusRecords(db, [ids[0]])).get(ids[0]);
        assert.deepEqual(record.tags.get(K.myTags), ['ok'], 'skipped tags are never recorded');
        assert.equal(record.ratingService, null);
    });

    it('syncs only the media asked for', async () => {
        fake.addFile(hashes[0], { tags: { [K.myTags]: ['a'] } });
        fake.addFile(hashes[1], { tags: { [K.myTags]: ['b'] } });
        const report = await sync({ mediaIDs: [ids[1]] });
        assert.equal(report.totals.checked, 1);
        assert.deepEqual(await mimiTags(ids[0]), []);
        assert.deepEqual(await mimiTags(ids[1]), ['b']);
    });

    it('stops when a synced tag service is gone from Hydrus', async () => {
        fake.services = fake.services.filter(service => service.key !== K.downloaderTags);
        await assert.rejects(sync(), /no longer a local tag service/);
    });

    describe('the job', () => {
        it('runs in the background, reports progress, and refuses a second sync while one runs', async () => {
            fake.addFile(hashes[0], { tags: { [K.myTags]: ['a'] } });
            const job = createHydrusSyncJob(db);
            assert.equal(job.report(), null);
            const release = fake.blockNext('getMetadata');
            job.start(fake.client(), connection, { dryRun: false });
            assert.equal(job.status().state, 'running');
            assert.throws(() => job.start(fake.client(), connection, { dryRun: false }), (err: any) => err.status === 409);
            release();
            await job.whenIdle();
            assert.deepEqual(job.status(), { state: 'idle', done: 4, total: 4 });
            assert.equal(job.report().state, 'done');
            assert.ok(job.report().finishedAt >= job.report().startedAt);
        });

        it('records a failure in the status and the report', async () => {
            const job = createHydrusSyncJob(db);
            fake.unreachable = true;
            job.start(fake.client(), connection, { dryRun: true });
            await job.whenIdle();
            assert.equal(job.status().state, 'failed');
            assert.equal(job.report().state, 'failed');
            assert.match(job.report().error, /unreachable/);
        });

        it('an edit made in Mimi during a batch waits for it and isn\'t lost', async () => {
            await insertTagLink(db, ids[0], 'cat');
            fake.addFile(hashes[0], { tags: { [K.myTags]: ['dog'] }, ratings: { [K.score]: 1 } });
            const job = createHydrusSyncJob(db);
            const release = fake.blockNext('addTags');
            job.start(fake.client(), connection, { dryRun: false });
            while (fake.callsTo('addTags').length === 0) {
                await new Promise(resolve => setImmediate(resolve));
            }
            // the batch's transaction is open and waiting on Hydrus: this edit queues behind it
            const edit = setUser(ids[0], { rating: 5 });
            release();
            await job.whenIdle();
            await edit;
            assert.equal((await userRow(ids[0])).rating, 5, 'the edit landed after the batch');
            await sync();
            assert.equal(fake.ratingOf(hashes[0]), 5, 'and the next sync sends it');
        });
    });

    describe('HydrusFiles (specs/18-hydrus-loaned-media)', () => {
        const facts = { extension: 'png', isVideo: false, width: 1, height: 1, size: 1, inHydrus: true, seenAt: 0 };

        it('records every row Hydrus has, local rows included, with its domains and import time (specs/19-hydrus-mirror)', async () => {
            await upsertHydrusFiles(db, [{ mediaID: ids[0], ...facts }, { mediaID: ids[1], ...facts }]);
            fake.addFile(hashes[0], { mime: 'image/jpeg', width: 30, height: 40, bytes: Buffer.from('12345'), domains: [K.myFiles, K.repository], importedAt: 1_700_000_500 });
            fake.addFile(hashes[1], { domains: [K.trash] });
            fake.addFile(hashes[2]);
            await sync();
            const rows = await getHydrusFilesForMedia(db, ids);
            assert.deepEqual([...rows.keys()].sort((a, b) => a - b), [ids[0], ids[1], ids[2]], 'the local row Hydrus has gets one too');
            const first = rows.get(ids[0]);
            assert.deepEqual({ ...first, seenAt: 0 }, { mediaID: ids[0], extension: 'jpg', isVideo: false, width: 30, height: 40, size: 5, inHydrus: true, seenAt: 0, importedAt: 1_700_000_500_000 });
            assert.ok(first.seenAt > 0);
            assert.equal(rows.get(ids[1]).inHydrus, false, 'a file only in the trash is no longer in Hydrus');
            const domains = await getHydrusFileDomains(db, ids);
            assert.deepEqual(domains.get(ids[0]), [K.myFiles, K.repository].sort());
            assert.equal(domains.has(ids[1]), false, 'the trash is no domain');
            assert.deepEqual(domains.get(ids[2]), [K.myFiles]);
        });

        it('marks a file Hydrus has never seen as gone, keeping its facts', async () => {
            await upsertHydrusFiles(db, [{ mediaID: ids[0], ...facts }]);
            await sync();
            const row = (await getHydrusFilesForMedia(db, [ids[0]])).get(ids[0]);
            assert.equal(row.inHydrus, false);
            assert.equal(row.extension, 'png');
        });

        it('writes nothing to HydrusFiles in a dry run', async () => {
            await upsertHydrusFiles(db, [{ mediaID: ids[0], ...facts }]);
            fake.addFile(hashes[0], { domains: [K.trash] });
            await sync({ dryRun: true });
            assert.equal((await getHydrusFilesForMedia(db, [ids[0]])).get(ids[0]).inHydrus, true);
        });

        it('a pull-only sync copies Hydrus in and writes nothing to Hydrus', async () => {
            fake.addFile(hashes[0], { tags: { [K.myTags]: ['cat'] }, ratings: { [K.score]: 3 } });
            const metadata = new Map((await fake.client().getMetadata([hashes[0]])).map(meta => [meta.hash, meta]));
            await withTransaction(db, () => syncNewRowsInTransaction(db, fake.client(), connection, new Set([K.myFiles, K.repository]),
                [{ id: ids[0], imageHash: hashes[0] }], metadata));
            assert.deepEqual(await mimiTags(ids[0]), ['cat']);
            assert.equal((await userRow(ids[0])).rating, 3);
            assert.equal(fake.callsTo('addTags').length + fake.callsTo('setRating').length, 0);
            assert.ok((await getHydrusRecords(db, [ids[0]])).has(ids[0]), 'the first sync is recorded');
        });

        it('a pull-only sync throws, and rolls back, when it would write to Hydrus', async () => {
            await insertTagLink(db, ids[0], 'mimi only');
            fake.addFile(hashes[0], { tags: { [K.myTags]: ['cat'] } });
            const metadata = new Map((await fake.client().getMetadata([hashes[0]])).map(meta => [meta.hash, meta]));
            await assert.rejects(withTransaction(db, () => syncNewRowsInTransaction(db, fake.client(), connection, new Set([K.myFiles]),
                [{ id: ids[0], imageHash: hashes[0] }], metadata)), /pull-only/);
            assert.deepEqual(await mimiTags(ids[0]), ['mimi only']);
            assert.equal((await getHydrusRecords(db, [ids[0]])).size, 0);
            assert.equal(fake.callsTo('addTags').length, 0);
        });
    });
});

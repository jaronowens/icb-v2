import * as assert from 'node:assert/strict';
import { createTestDb, insertTestMedia, insertLoanedTestMedia, insertTagLink } from '../helpers';
import { FakeHydrus, HYDRUS_KEYS as K, FAKE_IMPORT_EPOCH } from '../helpers/fakeHydrus';
import { runSync, newReport } from '../../service/hydrusSync';
import { createHydrusSyncJob } from '../../service/hydrusSyncJob';
import { getHydrusFilesForMedia, getHydrusFileDomains } from '../../repository/hydrusFiles';
import { HydrusConnection, writeHydrusRecord } from '../../repository/hydrus';
import { applyUserMediaChanges } from '../../service/userMediaService';
import { renameOrMergeTag } from '../../service/tagService';
import { deleteMedia } from '../../service/mediaDeletionService';
import { insertDeletedMedia } from '../../repository/deletedMedia';

/* specs/19-hydrus-mirror: the sync's listing, the rows it makes, and pruning. */

const DEFAULT_USER = { id: 1, username: 'default', displayName: 'Default User', hasPin: false };

const connectionFor = (overrides: Partial<HydrusConnection> = {}): HydrusConnection => ({
    url: 'http://localhost:45869', accessKey: 'a'.repeat(64), userID: 1,
    tagServices: [K.myTags, K.downloaderTags], pushTagService: K.myTags,
    ratingService: K.score, reactionService: K.favorites, ...overrides,
});

const hash = (c: string) => c.repeat(64);

describe('the Hydrus mirror (specs/19-hydrus-mirror)', () => {
    let db, fake: FakeHydrus;
    let connection: HydrusConnection;

    beforeEach(async () => {
        db = await createTestDb();
        fake = new FakeHydrus();
        connection = connectionFor({ mirrorDomains: [K.myFiles] });
    });
    afterEach(async () => { await db.close(); });

    const sync = async (options: { dryRun?: boolean, mediaIDs?: number[] } = {}, conn = connection, pruned: string[] = []) => {
        const report = newReport(options.dryRun ?? false);
        await runSync(db, fake.client(), conn, { dryRun: options.dryRun ?? false, mediaIDs: options.mediaIDs }, report, () => {},
            { pruned: async (hashes) => { pruned.push(...hashes); } });
        return report;
    };
    const rowFor = (h: string) => db.get('SELECT id, type, isMounted FROM Media WHERE imageHash = ?', [h]);
    const mimiTags = async (id: number) => (await db.all(
        'SELECT t.name FROM Media_Tags mt JOIN Tags t ON t.id = mt.tagID WHERE mt.mediaID = ? ORDER BY t.name', [id]
    )).map(row => row.name);
    const waitFor = async (check: () => boolean) => {
        while (!check()) {
            await new Promise(resolve => setImmediate(resolve));
        }
    };

    describe('making rows', () => {
        it('makes one loaned row per supported file in the mirrored domains, in import order, with its first sync', async () => {
            fake.addFile(hash('c'), { importedAt: FAKE_IMPORT_EPOCH + 30, tags: { [K.myTags]: ['cat'] }, ratings: { [K.score]: 4 } });
            fake.addFile(hash('a'), { importedAt: FAKE_IMPORT_EPOCH + 10, domains: [K.myFiles, K.repository], mime: 'image/jpeg' });
            fake.addFile(hash('b'), { importedAt: FAKE_IMPORT_EPOCH + 20, mime: 'video/mp4' });
            const report = await sync();
            assert.equal(report.totals.created, 3);

            const rows = await db.all(`SELECT id, imageHash, type, isMounted, sourceID FROM Media ORDER BY id`);
            assert.deepEqual(rows.map(row => row.imageHash), [hash('a'), hash('b'), hash('c')], 'ids follow import order');
            assert.ok(rows.every(row => row.type === 'Hydrus' && row.isMounted === 0 && row.sourceID === null));
            const c = rows[2].id;
            assert.deepEqual(await mimiTags(c), ['cat']);
            assert.equal((await db.get('SELECT rating FROM UserMedia WHERE mediaID = ?', [c])).rating, 4);
            assert.equal(fake.callsTo('addTags').length + fake.callsTo('setRating').length, 0, 'a new row writes nothing to Hydrus');

            const files = await getHydrusFilesForMedia(db, rows.map(row => row.id));
            assert.equal(files.get(rows[0].id).extension, 'jpg');
            assert.equal(files.get(rows[1].id).isVideo, true);
            assert.equal(files.get(rows[0].id).importedAt, (FAKE_IMPORT_EPOCH + 10) * 1000);
            assert.deepEqual((await getHydrusFileDomains(db, [rows[0].id])).get(rows[0].id), [K.myFiles, K.repository].sort());
            assert.ok(await db.get('SELECT 1 FROM HydrusMedia WHERE mediaID = ?', [c]), 'the first sync wrote the record');

            const again = await sync();
            assert.equal(again.totals.created, 0, 'a second sync makes nothing');
        });

        it('leaves out blacklisted hashes, files outside the mirror and files that already have a row', async () => {
            const [local] = await insertTestMedia(db, 1);
            const localHash = (await db.get('SELECT imageHash FROM Media WHERE id = ?', [local])).imageHash;
            fake.addFile(localHash);
            fake.addFile(hash('a'));
            fake.addFile(hash('b'), { domains: [K.repository] });
            fake.addFile(hash('d'), { domains: [K.trash] });
            fake.addFile(hash('e'));
            await insertDeletedMedia(db, [{ imageHash: hash('e'), deletedAt: 1, name: null, extension: null, tags: '[]' }]);
            const report = await sync();
            assert.equal(report.totals.created, 1);
            assert.ok(await rowFor(hash('a')));
            for (const h of ['b', 'd', 'e']) {
                assert.equal(await rowFor(hash(h)), undefined, h);
            }
            assert.equal((await db.get('SELECT COUNT(*) AS n FROM Media WHERE imageHash = ?', [localHash])).n, 1);
        });

        it('mirrors every local file domain when mirrorDomains is null or missing', async () => {
            fake.addFile(hash('a'));
            fake.addFile(hash('b'), { domains: [K.repository] });
            await sync({}, connectionFor({ mirrorDomains: null }));
            fake.addFile(hash('c'), { domains: [K.repository] });
            await sync({}, connectionFor());
            for (const h of ['a', 'b', 'c']) {
                assert.ok(await rowFor(hash(h)), h);
            }
        });

        it('makes no rows with mirrorDomains: [], or in a sync over a list of media', async () => {
            const [id] = await insertTestMedia(db, 1);
            fake.addFile(hash('a'));
            assert.equal((await sync({}, connectionFor({ mirrorDomains: [] }))).totals.created, 0);
            assert.equal((await sync({ mediaIDs: [id] })).totals.created, 0);
            assert.equal(await rowFor(hash('a')), undefined);
            assert.equal(fake.callsTo('searchFiles').length, 0, 'no listing either');
        });

        it('a dry run counts the rows it would make and prune, and changes nothing', async () => {
            fake.addFile(hash('a'));
            fake.addFile(hash('b'));
            await insertLoanedTestMedia(db, 1, { hashes: [hash('c')] });
            const before = await db.get('SELECT COUNT(*) AS n FROM Media');
            const report = await sync({ dryRun: true });
            assert.equal(report.totals.created, 2);
            assert.equal(report.totals.pruned, 1);
            assert.deepEqual(await db.get('SELECT COUNT(*) AS n FROM Media'), before);
            assert.equal(fake.callsTo('addTags').length + fake.callsTo('setRating').length, 0);
        });

        it('skips a hash that gained a row between the listing and making the rows', async () => {
            fake.addFile(hash('a'));
            fake.addFile(hash('b'));
            const job = createHydrusSyncJob(db);
            // the database is empty, so the first metadata read is the one for the new rows
            const release = fake.blockNext('getMetadata');
            job.start(fake.client(), connection, { dryRun: false });
            await waitFor(() => fake.callsTo('getMetadata').length > 0);
            await db.run(`INSERT INTO Media (type, isMounted, imageHash) VALUES ('Local', 1, ?)`, [hash('a')]);
            release();
            await job.whenIdle();
            assert.equal(job.report().state, 'done');
            assert.equal(job.report().totals.created, 1);
            assert.equal((await rowFor(hash('a'))).type, 'Local', 'the row made meanwhile is left as it is');
            assert.equal((await rowFor(hash('b'))).type, 'Hydrus');
        });

        it('reports progress over the existing rows and the new ones', async () => {
            await insertTestMedia(db, 2);
            fake.addFile(hash('a'));
            const job = createHydrusSyncJob(db);
            job.start(fake.client(), connection, { dryRun: false });
            await job.whenIdle();
            assert.deepEqual(job.status(), { state: 'idle', done: 3, total: 3 });
        });
    });

    describe('pruning', () => {
        /* A mirrored row whose file has moved to repository, outside the mirror (my files). */
        const leftMirror = async (c = 'a') => {
            fake.addFile(hash(c));
            await sync();
            const { id } = await rowFor(hash(c));
            fake.files.get(hash(c)).domains = new Set([K.repository]);
            return id;
        };

        it('removes a row Mimi keeps nothing for once its file leaves the mirror, without blacklisting it', async () => {
            const id = await leftMirror();
            const pruned: string[] = [];
            const report = await sync({}, connection, pruned);
            assert.equal(report.totals.pruned, 1);
            assert.equal(await rowFor(hash('a')), undefined);
            assert.deepEqual(pruned, [hash('a')], 'its thumbnails go too');
            assert.equal(await db.get('SELECT 1 FROM DeletedMedia'), undefined, 'not blacklisted');
            for (const table of ['HydrusFiles', 'HydrusFileDomains', 'HydrusMedia', 'HydrusTags', 'Media_Tags']) {
                assert.equal(await db.get(`SELECT 1 FROM ${table} WHERE mediaID = ?`, [id]), undefined, table);
            }
            assert.deepEqual(await db.all('PRAGMA foreign_key_check'), []);

            fake.files.get(hash('a')).domains = new Set([K.myFiles]);
            await sync();
            const back = await rowFor(hash('a'));
            assert.ok(back && back.id !== id, 'it comes back as a new row');
        });

        it('removes a row whose file Hydrus no longer has at all', async () => {
            fake.addFile(hash('a'));
            await sync();
            fake.files.delete(hash('a'));
            assert.equal((await sync()).totals.pruned, 1);
            assert.equal(await rowFor(hash('a')), undefined);
        });

        for (const [label, keep] of [
            ['a view only', (id: number) => db.run('INSERT INTO UserMedia (userID, mediaID, views, createdAt, updatedAt) VALUES (1, ?, 1, 0, 0)', [id])],
            ['a rating', (id: number) => applyUserMediaChanges(db, DEFAULT_USER, [{ mediaID: id, rating: 3 }])],
            ['a collection', async (id: number) => {
                const { lastID } = await db.run(`INSERT INTO Collections (userID, name, position, createdAt, updatedAt) VALUES (1, 'c', 0, 0, 0)`);
                await db.run('INSERT INTO Collections_Media (collectionID, mediaID, position) VALUES (?, ?, 0)', [lastID, id]);
            }],
            ['app data', (id: number) => db.run(`INSERT INTO AppMediaData (userID, appID, mediaID, data, updatedAt) VALUES (1, 'discover', ?, '{}', 0)`, [id])],
            ['a tag edit in Mimi', (id: number) => db.run('UPDATE Media SET tagsEditedAt = 1 WHERE id = ?', [id])],
            ['being bought (type Local)', (id: number) => db.run(`UPDATE Media SET type = 'Local' WHERE id = ?`, [id])],
            ['a local file', (id: number) => db.run('UPDATE Media SET isMounted = 1 WHERE id = ?', [id])],
        ] as const) {
            it(`keeps a row with ${label}`, async () => {
                const id = await leftMirror();
                await keep(id);
                assert.equal((await sync()).totals.pruned, 0);
                assert.ok(await rowFor(hash('a')));
            });
        }

        it('a kept row only in an unmirrored domain stays loaned', async () => {
            const id = await leftMirror();
            await applyUserMediaChanges(db, DEFAULT_USER, [{ mediaID: id, reaction: 'like' }]);
            await sync();
            const file = (await getHydrusFilesForMedia(db, [id])).get(id);
            assert.equal(file.inHydrus, true);
            assert.deepEqual((await getHydrusFileDomains(db, [id])).get(id), [K.repository]);
        });

        it('never prunes a row made from a local file, even with its file gone', async () => {
            const { lastID } = await db.run(`INSERT INTO Media (type, isMounted, imageHash) VALUES ('Local', 0, ?)`, [hash('a')]);
            await sync();
            assert.ok(await db.get('SELECT 1 FROM Media WHERE id = ?', [lastID]));
        });

        it('prunes nothing with mirrorDomains: []', async () => {
            await leftMirror();
            assert.equal((await sync({}, connectionFor({ mirrorDomains: [] }))).totals.pruned, 0);
            assert.ok(await rowFor(hash('a')));
        });

        it('prunes nothing when the metadata read fails', async () => {
            await leftMirror();
            fake.failNext('getMetadata');
            await assert.rejects(sync());
            assert.ok(await rowFor(hash('a')));
        });

        it('a rating given while the batch waits keeps the row', async () => {
            const id = await leftMirror();
            const job = createHydrusSyncJob(db);
            const release = fake.blockNext('getMetadata');
            job.start(fake.client(), connection, { dryRun: false });
            await waitFor(() => fake.callsTo('getMetadata').length > 1);
            await applyUserMediaChanges(db, DEFAULT_USER, [{ mediaID: id, rating: 5 }]);
            release();
            await job.whenIdle();
            assert.equal(job.report().totals.pruned, 0);
            assert.ok(await rowFor(hash('a')));
        });

        it('sends a bulk tag rename to Hydrus before pruning the row', async () => {
            fake.addFile(hash('a'), { tags: { [K.myTags]: ['elf'] } });
            await sync();
            const { id } = await rowFor(hash('a'));
            fake.files.get(hash('a')).domains = new Set([K.repository]);
            await renameOrMergeTag(db, 'elf', 'pointy');
            assert.equal((await sync()).totals.pruned, 1);
            assert.deepEqual(fake.tagsOf(hash('a')), ['pointy']);
            assert.equal(await db.get('SELECT 1 FROM Media WHERE id = ?', [id]), undefined);
        });

        it('a row deleted in Mimi during a sync doesn\'t fail it', async () => {
            const ids = await insertTestMedia(db, 2);
            const job = createHydrusSyncJob(db);
            const release = fake.blockNext('getMetadata');
            job.start(fake.client(), connection, { dryRun: false });
            await waitFor(() => fake.callsTo('getMetadata').length > 0);
            await deleteMedia(db, null, [ids[0]]);
            release();
            await job.whenIdle();
            assert.equal(job.report().state, 'done', job.report().error);
            assert.equal(job.report().totals.checked, 1);
        });
    });

    describe('the job', () => {
        it('removes pruned thumbnails and allows them again, and runs onFinish after a real sync only', async () => {
            fake.addFile(hash('a'));
            const calls: string[] = [];
            const thumbnails = { remove: async (hex: string) => { calls.push(`remove ${hex}`); }, allow: (hex: string) => { calls.push(`allow ${hex}`); } };
            let finished = 0;
            const job = createHydrusSyncJob(db, { thumbnails, onFinish: () => { finished++; } });
            const run = async (dryRun = false) => {
                job.start(fake.client(), connection, { dryRun });
                await job.whenIdle();
            };
            await run(true);
            assert.equal(finished, 0, 'not after a dry run');
            await run();
            assert.equal(finished, 1);
            fake.files.get(hash('a')).domains = new Set([K.repository]);
            await run();
            assert.deepEqual(calls, [`remove ${hash('a')}`, `allow ${hash('a')}`]);
            fake.unreachable = true;
            await run();
            assert.equal(finished, 2, 'not after a failure');
        });
    });

    it('a sync with a record for a row it prunes still leaves foreign keys clean', async () => {
        const [loaned] = await insertLoanedTestMedia(db, 1, { hashes: [hash('a')], domains: [K.repository] });
        await insertTagLink(db, loaned.id, 'cat');
        await writeHydrusRecord(db, { mediaID: loaned.id, userID: 1, tagServices: [K.myTags], tags: new Map([[K.myTags, ['cat']]]),
            ratingService: null, rating: null, reactionService: null, reaction: null, syncedAt: 1 });
        fake.addFile(hash('a'), { domains: [K.repository], tags: { [K.myTags]: ['cat'] } });
        assert.equal((await sync()).totals.pruned, 1);
        assert.deepEqual(await db.all('PRAGMA foreign_key_check'), []);
    });
});

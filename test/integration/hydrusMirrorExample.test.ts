import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import request from 'supertest';
import sharp from 'sharp';
import { createTestApp, syncHydrus } from '../helpers';
import { FakeHydrus, HYDRUS_KEYS as K } from '../helpers/fakeHydrus';
import { createThumbnailJob } from '../../service/thumbnailJob';
import { THUMBNAIL_SIZE } from '../../service/thumbnailSettings';

const KEY = 'ab'.repeat(32);
const MIMI_TESTING = 'mimi-testing-domain';
const tags = (list: unknown[]) => encodeURIComponent(JSON.stringify(list));

/* The spec's worked example (specs/19-hydrus-mirror, "Worked example: browse and Discover"), end to end with the fake Hydrus. */
describe('the spec\'s worked example: browse and Discover', () => {
    let app, db, fake: FakeHydrus, thumbnails, thumbnailJob;

    beforeEach(async () => {
        fake = new FakeHydrus();
        fake.services.push({ key: MIMI_TESTING, name: 'mimi-testing', type: 2, typePretty: 'local file domain' });
        ({ app, db, thumbnails, thumbnailJob } = await createTestApp({
            hydrus: fake,
            thumbnailJob: (db, thumbnails) => createThumbnailJob(db, thumbnails, { hydrusClientFactory: () => fake.client() }),
        }));
    });
    afterEach(async () => {
        await app.locals.hydrusSync.whenIdle();
        await thumbnailJob.whenIdle();
        await db.close();
    });

    const page = async (qs: string) => (await request(app).get(`/media?${qs}`).expect(200)).body;
    const report = async () => (await request(app).get('/hydrus/sync').expect(200)).body.report;
    const image = (shade: number) =>
        sharp({ create: { width: 24 + shade % 7, height: 18, channels: 3, background: { r: shade, g: 120, b: 40 } } }).png().toBuffer();

    it('mirrors two domains, browses and Discovers across both sources, and prunes what Hydrus deleted', async () => {
        // Hydrus has some of Mimi's local files, a few files of its own in my files, and one in mimi-testing
        const locals = await db.all('SELECT id, imageHash FROM Media WHERE isMounted = 1 ORDER BY id LIMIT 3');
        for (const local of locals) {
            fake.addFile(local.imageHash, { domains: [K.myFiles], tags: { [K.myTags]: ['creator:owler'] } });
        }
        const mine: string[] = [];
        for (let i = 0; i < 4; i++) {
            mine.push(fake.addFileFromBytes(await image(10 * i), { mime: 'image/png', domains: [K.myFiles],
                tags: { [K.myTags]: i < 2 ? ['creator:owler', `scene ${i}`] : [`scene ${i}`] }, ratings: i === 0 ? { [K.score]: 4 } : {} }));
        }
        const testing = fake.addFileFromBytes(await image(99), { mime: 'image/png', domains: [MIMI_TESTING] });

        // 1. mirror my files and repository (empty for now), leaving mimi-testing out, and look first with a dry run
        await request(app).put('/hydrus').send({ accessKey: KEY, mirrorDomains: [K.myFiles, K.repository] }).expect(201);
        await request(app).post('/hydrus/sync').send({ dryRun: true }).expect(202);
        await app.locals.hydrusSync.whenIdle();
        let totals = (await report()).totals;
        assert.equal(totals.created, 4);
        assert.equal(totals.pruned, 0);
        assert.equal((await db.get('SELECT COUNT(*) AS n FROM Media WHERE type = \'Hydrus\'')).n, 0, 'a dry run makes nothing');

        // 2. the real sync makes the loaned rows with their tags and ratings, and records every file's domains
        await syncHydrus(app);
        totals = (await report()).totals;
        assert.equal(totals.created, 4);
        const loaned = await db.all('SELECT id, imageHash FROM Media WHERE type = \'Hydrus\' ORDER BY id');
        assert.deepEqual(loaned.map(row => row.imageHash).sort(), [...mine].sort());
        assert.equal(await db.get('SELECT id FROM Media WHERE imageHash = ?', [testing]), undefined, 'mimi-testing is not mirrored');
        const domainRows = await db.all('SELECT mediaID FROM HydrusFileDomains WHERE serviceKey = ?', [K.myFiles]);
        assert.equal(domainRows.length, locals.length + mine.length, 'local rows Hydrus has get their domains too');
        // and the thumbnail job, triggered by the sync, makes the loaned images' thumbnails
        await thumbnailJob.whenIdle();
        for (const hash of mine) {
            assert.ok(fs.existsSync(thumbnails.pathFor(hash, THUMBNAIL_SIZE)), hash);
        }
        assert.ok(fake.callsTo('addTags').length === 0 && fake.callsTo('setRating').length === 0, 'new rows never write to Hydrus');

        // 3. browse: local and loaned rows together, with a total for the pager
        const owler = await page(`tags=${tags(['creator:owler'])}&count=2&include=user`);
        assert.equal(owler.total, locals.length + 2);
        assert.equal(owler.items.length, 2);
        const next = await page(`tags=${tags(['creator:owler'])}&count=100&offset=2&include=user`);
        const owlerItems = [...owler.items, ...next.items];
        assert.equal(owlerItems.length, owler.total);
        assert.deepEqual(new Set(owlerItems.map(node => node.fileSource)), new Set(['local', 'hydrus']));
        assert.equal(owlerItems.find(node => node.imageHash === mine[0]).user.rating, 4, 'the Hydrus rating came across');

        // 4. Discover: the files in repository, when there are some. For now it's empty, so the queue is too
        const discover = `domain=${K.repository}&fileSource=hydrus&sort=rank&count=200&include=user,rank`;
        assert.deepEqual(await page(discover), { total: 0, items: [] });
        // subscriptions bring new files into repository; the next sync mirrors them, and Discover sees them
        const downloads: string[] = [];
        for (let i = 0; i < 4; i++) {
            downloads.push(fake.addFileFromBytes(await image(150 + i), { mime: 'image/png', domains: [K.repository],
                tags: { [K.myTags]: ['landscape', `artist:${i}`] } }));
        }
        await syncHydrus(app);
        const queue = await page(discover);
        assert.equal(queue.total, 4);
        assert.ok(queue.items.every(node => node.fileSource === 'hydrus' && 'rankScore' in node && node.user.views === 0));
        const byHash = new Map<string, any>(queue.items.map(node => [node.imageHash, node]));
        const [rated, retagged, saved, unseen] = downloads.map(hash => byHash.get(hash));

        // 5. rate one, fix the tags on another, save a third; Discover records a view for each item it showed
        await request(app).patch('/user/media').send([
            { mediaID: rated.id, rating: 5, inc: { views: 1 } },
            { mediaID: retagged.id, inc: { views: 1 } },
            { mediaID: saved.id, inc: { views: 1 } },
        ]).expect(200);
        await request(app).put(`/media/${retagged.id}?tags=${tags(['landscape', 'artist:2', 'sunset'])}`).expect(200);
        await request(app).post('/collection').send({ name: 'keepers', media: [saved.id] }).expect(201);

        // 6. in Hydrus the user deletes the repository downloads, and a my files image nobody looked at
        for (const hash of [...downloads, mine[3]]) {
            fake.files.get(hash)!.domains = new Set([K.trash]);
        }
        await request(app).post('/hydrus/sync').send({ dryRun: true }).expect(202);
        await app.locals.hydrusSync.whenIdle();
        assert.equal((await report()).totals.pruned, 2, 'the dry run counts the prunable rows');
        await syncHydrus(app);
        assert.equal((await report()).totals.pruned, 2);

        const exists = async (hash: string) => !!(await db.get('SELECT id FROM Media WHERE imageHash = ?', [hash]));
        assert.equal(await exists(unseen.imageHash), false, 'never looked at: pruned');
        assert.equal(await exists(mine[3]), false);
        for (const kept of [rated, retagged, saved]) {
            assert.equal(await exists(kept.imageHash), true, 'kept by a view, a tag edit or a collection');
        }
        // the kept rows Hydrus no longer has show up as lost, and pruning blacklisted nothing
        const lost = (await request(app).get('/media/unmounted').expect(200)).body;
        assert.deepEqual(lost.items.map(node => node.id).sort(), [rated.id, retagged.id, saved.id].sort((a, b) => a - b));
        assert.deepEqual((await request(app).get('/media/deleted').expect(200)).body, []);
        assert.deepEqual(await db.all('PRAGMA foreign_key_check'), []);

        // a pruned file that comes back gets a new row
        fake.files.get(unseen.imageHash)!.domains = new Set([K.repository]);
        await syncHydrus(app);
        assert.equal(await exists(unseen.imageHash), true);
    });
});

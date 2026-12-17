import * as assert from 'node:assert/strict';
import request from 'supertest';
import { createTestApp, insertLoanedTestMedia, TEST_ORIGIN } from '../helpers';
import { FakeHydrus } from '../helpers/fakeHydrus';

const KEY = 'ab'.repeat(32);

/* The file-source rule (specs/18-hydrus-loaned-media, "Media responses"), on rows seeded as loaned. */
describe('loaned media in media responses', () => {
    let app, db, fake: FakeHydrus;

    beforeEach(async () => {
        fake = new FakeHydrus();
        ({ app, db } = await createTestApp({ hydrus: fake }));
    });
    afterEach(async () => {
        await app.locals.hydrusSync.whenIdle();
        await db.close();
    });

    const connect = () => request(app).put('/hydrus').send({ accessKey: KEY }).expect(201);

    it('reads a loaned row as hydrus, with Hydrus URLs and no files, once there is a connection', async () => {
        const [image] = await insertLoanedTestMedia(db, 1, { extension: 'jpg' });
        const [video] = await insertLoanedTestMedia(db, 1, { extension: 'mp4' });

        let res = await request(app).get(`/media/${image.id}`).expect(200);
        assert.equal(res.body.fileSource, null, 'no connection: no file');
        assert.equal(res.body.imageURL, null);

        await connect();
        res = await request(app).get(`/media/${image.id}`).expect(200);
        assert.deepEqual(res.body, {
            id: image.id, name: `${image.hash}.jpg`, width: 640, height: 480, extension: 'jpg', isVideo: false, source: null,
            tags: [], imageURL: `${TEST_ORIGIN}/hydrus/files/${image.hash}`, imageHash: image.hash,
            previewURL: `${TEST_ORIGIN}/thumbnails/${image.hash.slice(0, 2)}/${image.hash}-900.webp`, fileSource: 'hydrus',
            isMounted: false, files: [], hydrus: null,
        });

        res = await request(app).get(`/media/${video.id}`).expect(200);
        assert.equal(res.body.isVideo, true);
        assert.equal(res.body.previewURL, res.body.imageURL, 'no thumbnails for videos, as for local files');
    });

    it('reads a row Hydrus no longer has as having no file', async () => {
        await connect();
        const [gone] = await insertLoanedTestMedia(db, 1, { inHydrus: false });
        const res = await request(app).get(`/media/${gone.id}`).expect(200);
        assert.equal(res.body.fileSource, null);
        assert.equal(res.body.name, null);
    });

    it('prefers a local file to Hydrus', async () => {
        await connect();
        const [local] = (await request(app).get('/media').expect(200)).body.items;
        await db.run(`INSERT INTO HydrusFiles (mediaID, extension, isVideo, size, inHydrus, seenAt) VALUES (?, 'png', 0, 1, 1, 1)`, [local.id]);
        const res = await request(app).get(`/media/${local.id}`).expect(200);
        assert.equal(res.body.fileSource, 'local');
        assert.equal(res.body.name, local.name);
        assert.ok(res.body.files.length > 0);
    });

    it('lists loaned rows in GET /media only while there is a connection (specs/19-hydrus-mirror)', async () => {
        const [loaned] = await insertLoanedTestMedia(db, 1);
        const sources = async () => new Map<number, string>((await request(app).get('/media?count=500').expect(200)).body.items
            .map(node => [node.id, node.fileSource]));
        let found = await sources();
        assert.ok(found.size > 0 && [...found.values()].every(source => source === 'local'));
        assert.ok(!found.has(loaned.id), 'no connection: no file, so no match');
        await connect();
        found = await sources();
        assert.equal(found.get(loaned.id), 'hydrus');
    });

    it('applies the rule in collections, covers included', async () => {
        await connect();
        const [loaned] = await insertLoanedTestMedia(db, 1, { extension: 'png' });
        const [local] = (await request(app).get('/media').expect(200)).body.items;
        const created = (await request(app).post('/collection').send({ name: 'mixed', media: [loaned.id, local.id], coverMediaID: loaned.id }).expect(201)).body;
        const res = await request(app).get(`/collection/${created.id}`).expect(200);
        assert.deepEqual(res.body.media.map(node => node.fileSource), ['hydrus', 'local']);
        const thumbnail = `${TEST_ORIGIN}/thumbnails/${loaned.hash.slice(0, 2)}/${loaned.hash}-900.webp`;
        assert.equal(res.body.media[0].previewURL, thumbnail);
        assert.equal(res.body.coverImage, thumbnail);

        const list = await request(app).get('/collection?thumbnails=true').expect(200);
        const summary = list.body.find(item => item.id === created.id);
        assert.equal(summary.coverImage, thumbnail);
        assert.ok(summary.thumbnails.includes(thumbnail));
    });

    it('leaves rows Hydrus has out of GET /media/unmounted, with or without a connection', async () => {
        const [loaned] = await insertLoanedTestMedia(db, 1);
        const [gone] = await insertLoanedTestMedia(db, 1, { inHydrus: false });
        const ids = async () => (await request(app).get('/media/unmounted').expect(200)).body.items.map(node => node.id);
        assert.ok(!(await ids()).includes(loaned.id));
        assert.ok((await ids()).includes(gone.id));
        await connect();
        assert.ok(!(await ids()).includes(loaned.id));
        assert.ok((await ids()).includes(gone.id));
    });

    it('snapshots a deleted loaned row as <hash>.<extension>', async () => {
        const [loaned] = await insertLoanedTestMedia(db, 1, { extension: 'webp' });
        await request(app).delete(`/media/${loaned.id}`).expect(204);
        const [entry] = (await request(app).get('/media/deleted').expect(200)).body;
        assert.equal(entry.imageHash, loaned.hash);
        assert.equal(entry.name, `${loaned.hash}.webp`);
        assert.equal(entry.extension, 'webp');
        assert.deepEqual(await db.all('SELECT * FROM HydrusFiles WHERE mediaID = ?', [loaned.id]), []);
        assert.deepEqual(await db.all('PRAGMA foreign_key_check'), []);
    });
});

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import request from 'supertest';
import { createTestApp, createFixtureUsers, FIXTURES_PATH, TEST_ORIGIN, syncHydrus } from '../helpers';
import { FakeHydrus } from '../helpers/fakeHydrus';
import { HydrusUnreachableError } from '../../service/hydrusClient';

const KEY = 'ab'.repeat(32);
const fixture = (name: string): Buffer => fs.readFileSync(path.join(FIXTURES_PATH, name));
const thumbnailPath = (hash: string) => `/thumbnails/${hash.slice(0, 2)}/${hash}-900.webp`;

/* GET /hydrus/files/:hash and thumbnails of loaned files (specs/18-hydrus-loaned-media, "Files and thumbnails"). */
describe('loaned files and thumbnails', () => {
    let app, db, thumbnails, fake: FakeHydrus;

    beforeEach(async () => {
        fake = new FakeHydrus();
        // no startup sync: the fixture images serve as Hydrus's files here, and must not be local media too
        ({ app, db, thumbnails } = await createTestApp({ hydrus: fake, sync: false }));
        await request(app).put('/hydrus').send({ accessKey: KEY }).expect(201);
    });
    afterEach(async () => {
        await app.locals.hydrusSync.whenIdle();
        await db.close();
    });

    /* Adds a file to the fake, makes its loaned row with a sync and finds it with a search. */
    const loan = async (bytes: Buffer, mime: string): Promise<{ hash: string, node: any }> => {
        const hash = fake.addFileFromBytes(bytes, { mime });
        await syncHydrus(app);
        const res = await request(app).get('/hydrus/files').expect(200);
        return { hash, node: res.body.items.find(item => item.imageHash === hash) };
    };
    const binary = (res, callback) => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => callback(null, Buffer.concat(chunks)));
    };

    it('streams a loaned file with its type, and passes Range through', async () => {
        const bytes = fixture('scene-a.png');
        const { hash, node } = await loan(bytes, 'image/png');
        assert.equal(node.imageURL, `${TEST_ORIGIN}/hydrus/files/${hash}`);

        const full = await request(app).get(`/hydrus/files/${hash}`).buffer(true).parse(binary).expect(200);
        assert.equal(full.headers['content-type'], 'image/png');
        assert.equal(full.headers['content-length'], String(bytes.length));
        assert.match(full.headers['cache-control'], /immutable/);
        assert.deepEqual(full.body, bytes);

        const part = await request(app).get(`/hydrus/files/${hash}`).set('Range', 'bytes=0-9').buffer(true).parse(binary).expect(206);
        assert.equal(part.headers['content-range'], `bytes 0-9/${bytes.length}`);
        assert.deepEqual(part.body, bytes.subarray(0, 10));
        assert.equal(fake.callsTo('getFile').at(-1).args[1], 'bytes=0-9');

        await request(app).get(`/hydrus/files/${hash}`).set('Range', `bytes=${bytes.length + 5}-`).expect(416);

        const head = await request(app).head(`/hydrus/files/${hash}`).expect(200);
        assert.equal(head.headers['content-type'], 'image/png');
    });

    it('needs no token, even with several users', async () => {
        const { hash } = await loan(fixture('scene-a.png'), 'image/png');
        await createFixtureUsers(app);
        await request(app).get('/hydrus/files').expect(401);
        await request(app).get(`/hydrus/files/${hash}`).expect(200);
        await request(app).get(thumbnailPath(hash)).expect(200);
    });

    it('serves only hashes with a HydrusFiles row: 404 for anything else, and with no connection', async () => {
        const { hash } = await loan(fixture('scene-a.png'), 'image/png');
        const other = fake.addFileFromBytes(fixture('checker-b.jpg'), { mime: 'image/jpeg' });
        await request(app).get(`/hydrus/files/${other}`).expect(404);
        await request(app).get('/hydrus/files/not-a-hash').expect(404);
        assert.equal(fake.callsTo('getFile').length, 0, 'Hydrus is never asked');
        await request(app).get(`/hydrus/files/${hash.toUpperCase()}`).expect(200);
        await request(app).delete('/hydrus').expect(204);
        await request(app).get(`/hydrus/files/${hash}`).expect(404);
    });

    it('answers 502 when Hydrus can\'t be reached or no longer has the file', async () => {
        const { hash } = await loan(fixture('scene-a.png'), 'image/png');
        fake.failNext('getFile', new HydrusUnreachableError('timed out after 5000ms'));
        await request(app).get(`/hydrus/files/${hash}`).expect(502);
        fake.files.delete(hash);
        await request(app).get(`/hydrus/files/${hash}`).expect(502);
    });

    it('makes a loaned image\'s thumbnail from Hydrus once, then serves it from disk', async () => {
        const { hash, node } = await loan(fixture('checker-b.jpg'), 'image/jpeg');
        assert.equal(node.previewURL, `${TEST_ORIGIN}${thumbnailPath(hash)}`);
        const first = await request(app).get(thumbnailPath(hash)).expect(200);
        assert.equal(first.headers['content-type'], 'image/webp');
        assert.equal(fake.callsTo('getFile').length, 1);

        fake.unreachable = true;
        await request(app).get(thumbnailPath(hash)).expect(200);
        assert.equal(fake.callsTo('getFile').length, 1, 'served from disk');
    });

    it('answers 502 for a thumbnail Hydrus can\'t provide, and redirects one that can\'t be decoded', async () => {
        const { hash } = await loan(fixture('checker-b.jpg'), 'image/jpeg');
        fake.unreachable = true;
        await request(app).get(thumbnailPath(hash)).expect(502);
        fake.unreachable = false;

        const { hash: broken } = await loan(fixture('not-an-image.png'), 'image/png');
        const res = await request(app).get(thumbnailPath(broken)).expect(302);
        assert.equal(res.headers.location, `${TEST_ORIGIN}/hydrus/files/${broken}`);
    });

    it('answers 404 for a loaned row\'s thumbnail with no connection, and for a video', async () => {
        const { hash: video } = await loan(Buffer.from('not really a video'), 'video/mp4');
        await request(app).get(thumbnailPath(video)).expect(404);
        const { hash } = await loan(fixture('checker-b.jpg'), 'image/jpeg');
        await request(app).delete('/hydrus').expect(204);
        await request(app).get(thumbnailPath(hash)).expect(404);
    });

    it('deleting a loaned row removes its thumbnail', async () => {
        const { hash, node } = await loan(fixture('checker-b.jpg'), 'image/jpeg');
        await request(app).get(thumbnailPath(hash)).expect(200);
        assert.ok(fs.existsSync(thumbnails.pathFor(hash, 900)));
        await request(app).delete(`/media/${node.id}`).expect(204);
        assert.ok(!fs.existsSync(thumbnails.pathFor(hash, 900)));
        await request(app).get(thumbnailPath(hash)).expect(404);
        await request(app).get(`/hydrus/files/${hash}`).expect(404);
    });
});

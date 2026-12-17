import * as assert from 'node:assert/strict';
import request from 'supertest';
import { createTestApp, insertTagLink } from '../helpers';
import { FakeHydrus, HYDRUS_KEYS as K } from '../helpers/fakeHydrus';
import { HydrusUnreachableError } from '../../service/hydrusClient';
import { insertDeletedMedia } from '../../repository/deletedMedia';
import { HYDRUS_FILETYPE_TERM } from '../../util/fileTypes';

const KEY = 'ab'.repeat(32);
/* A distinct lowercase hex hash for each n. */
const h = (n: number): string => n.toString(16).padStart(64, '0');
const q = (tags: string[]) => encodeURIComponent(JSON.stringify(tags));

/*
 * GET /hydrus/files (specs/18-hydrus-loaned-media, "Search"), read-only since specs/19-hydrus-mirror: it answers with
 * the rows the sync's mirror made, and makes none itself.
 */
describe('GET /hydrus/files', () => {
    let app, db, fake: FakeHydrus;

    beforeEach(async () => {
        fake = new FakeHydrus();
        ({ app, db } = await createTestApp({ hydrus: fake }));
        await request(app).put('/hydrus').send({ accessKey: KEY, mirrorDomains: [K.myFiles] }).expect(201);
    });
    afterEach(async () => {
        await app.locals.hydrusSync.whenIdle();
        await db.close();
    });

    const search = (query = '') => request(app).get(`/hydrus/files${query ? `?${query}` : ''}`);
    const mediaCount = async () => (await db.get('SELECT COUNT(*) AS n FROM Media')).n;
    const sync = async () => {
        await request(app).post('/hydrus/sync').send({}).expect(202);
        await app.locals.hydrusSync.whenIdle();
    };
    const firstLocal = () => db.get('SELECT id, imageHash FROM Media WHERE isMounted = 1 ORDER BY id LIMIT 1');

    it('answers with the mirrored rows in Hydrus\'s order, and makes no rows and runs no sync', async () => {
        fake.addFile(h(1), { tags: { [K.myTags]: ['cat'] } });
        fake.addFile(h(2), { mime: 'video/mp4', width: null, height: null });
        await sync();
        fake.addFile(h(3), { tags: { [K.myTags]: ['new'] } });
        const before = await mediaCount();
        const metadataReads = fake.callsTo('getMetadata').length;

        const res = await search().expect(200);
        assert.equal(res.body.total, 3);
        assert.equal(res.body.missing, 1, 'the file added since the sync has no row');
        assert.deepEqual(res.body.items.map(node => node.imageHash), [h(2), h(1)], 'newest import first');
        assert.ok(res.body.items.every(node => node.fileSource === 'hydrus'));
        assert.deepEqual(res.body.items[1].tags, ['cat']);
        assert.equal(res.body.items[0].isVideo, true);
        assert.equal(await mediaCount(), before);
        assert.equal(fake.callsTo('getMetadata').length, metadataReads, 'no metadata read, so no sync');
        assert.deepEqual(Object.keys(res.body).sort(), ['items', 'missing', 'total']);
    });

    it('sends system:everything for no terms and always the filetype term', async () => {
        await search().expect(200);
        await search(`tags=${q(['cat', 'system:limit=5'])}&sort=random`).expect(200);
        const calls = fake.callsTo('searchFiles').map(call => call.args[0] as any);
        assert.deepEqual(calls[0].tags, ['system:everything', HYDRUS_FILETYPE_TERM]);
        assert.equal(calls[0].fileServiceKey, K.combinedLocal, 'all: every local domain, not the trash');
        assert.equal(calls[0].sort, 'imported');
        assert.deepEqual(calls[1].tags, ['cat', 'system:limit=5', HYDRUS_FILETYPE_TERM]);
        assert.equal(calls[1].sort, 'random');
    });

    it('returns local rows Hydrus has as they are', async () => {
        const local = await firstLocal();
        await insertTagLink(db, local.id, 'mimi tag');
        fake.addFile(local.imageHash, { tags: { [K.myTags]: ['hydrus tag'] } });
        const res = await search().expect(200);
        assert.deepEqual(res.body.items.map(node => [node.id, node.fileSource]), [[local.id, 'local']]);
        assert.deepEqual(res.body.items[0].tags, ['mimi tag'], 'not synced');
        assert.equal(res.body.missing, 0);
    });

    it('counts files outside the mirror and blacklisted ones as missing', async () => {
        fake.addFile(h(1));
        fake.addFile(h(2), { domains: [K.repository] });
        fake.addFile(h(3));
        await insertDeletedMedia(db, [{ imageHash: h(3), deletedAt: 1, name: null, extension: null, tags: '[]' }]);
        await sync();
        const res = await search().expect(200);
        assert.equal(res.body.total, 3);
        assert.equal(res.body.missing, 2);
        assert.deepEqual(res.body.items.map(node => node.imageHash), [h(1)]);
    });

    it('searches one domain, and refuses anything that isn\'t a local file domain', async () => {
        await request(app).put('/hydrus').send({ mirrorDomains: null }).expect(200);
        fake.addFile(h(1), { domains: [K.repository] });
        fake.addFile(h(2), { domains: [K.myFiles] });
        fake.addFile(h(3), { domains: [K.trash] });
        await sync();
        const res = await search(`domain=${K.repository}`).expect(200);
        assert.deepEqual(res.body.items.map(node => node.imageHash), [h(1)]);
        assert.deepEqual((await search().expect(200)).body.items.map(node => node.imageHash).sort(), [h(1), h(2)], 'all leaves out the trash');
        await search(`domain=${K.trash}`).expect(400);
        await search(`domain=${K.myTags}`).expect(400);
        await search('domain=nope').expect(400);
    });

    it('pages with count and offset, and checks its parameters', async () => {
        for (let i = 1; i <= 5; i++) {
            fake.addFile(h(i));
        }
        await sync();
        let res = await search('count=2').expect(200);
        assert.equal(res.body.total, 5);
        assert.deepEqual(res.body.items.map(node => node.imageHash), [h(5), h(4)]);
        res = await search('count=2&offset=2').expect(200);
        assert.deepEqual(res.body.items.map(node => node.imageHash), [h(3), h(2)]);
        res = await search('offset=4').expect(200);
        assert.deepEqual(res.body.items.map(node => node.imageHash), [h(1)]);
        res = await search('offset=10').expect(200);
        assert.deepEqual([res.body.total, res.body.missing, res.body.items], [5, 0, []]);

        const searches = fake.callsTo('searchFiles').length;
        for (const bad of ['count=0', 'count=501', 'count=1.5', 'count=abc', 'sort=name', 'offset=-1', 'offset=1.5', 'offset=x',
            'tags=nope', `tags=${q([''])}`, 'include=bogus', 'apps=', 'count=1&count=2', 'fileSource=local']) {
            await search(bad).expect(400);
        }
        assert.equal(fake.callsTo('searchFiles').length, searches, 'a bad query never reaches Hydrus');
    });

    it('adds user data, rank scores and app data', async () => {
        fake.addFile(h(1), { tags: { [K.myTags]: ['cat'] } });
        await sync();
        const res = await search('include=user,rank&apps=discover').expect(200);
        const [node] = res.body.items;
        assert.deepEqual(node.user, { rating: null, reaction: null, views: 0, chances: 0, picks: 0 });
        assert.ok('rankScore' in node);
        assert.deepEqual(node.apps, { discover: {} });
    });

    it('works while a sync is running', async () => {
        const local = await firstLocal();
        await insertTagLink(db, local.id, 'to push');
        fake.addFile(local.imageHash);
        const release = fake.blockNext('addTags');
        await request(app).post('/hydrus/sync').send({ media: [local.id] }).expect(202);
        while (fake.callsTo('addTags').length === 0) {
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        const res = await search(`domain=${K.myFiles}`).expect(200);
        assert.deepEqual(res.body.items.map(node => node.id), [local.id]);
        release();
        await app.locals.hydrusSync.whenIdle();
        assert.deepEqual(fake.tagsOf(local.imageHash), ['to push'], 'the sync finished too');
    });

    it('answers 404 with no connection and 502 when Hydrus can\'t be reached', async () => {
        fake.failNext('searchFiles', new HydrusUnreachableError('fake Hydrus is unreachable'));
        await search().expect(502);
        await request(app).delete('/hydrus').expect(204);
        await search().expect(404);
    });
});

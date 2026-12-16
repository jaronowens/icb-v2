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

/* GET /hydrus/files (specs/18-hydrus-loaned-media, "Search"). */
describe('GET /hydrus/files', () => {
    let app, db, fake: FakeHydrus;

    beforeEach(async () => {
        fake = new FakeHydrus();
        ({ app, db } = await createTestApp({ hydrus: fake }));
        await request(app).put('/hydrus').send({ accessKey: KEY }).expect(201);
    });
    afterEach(async () => {
        await app.locals.hydrusSync.whenIdle();
        await db.close();
    });

    const search = (query = '') => request(app).get(`/hydrus/files${query ? `?${query}` : ''}`);
    const mediaCount = async () => (await db.get('SELECT COUNT(*) AS n FROM Media')).n;
    const hydrusWrites = () => fake.callsTo('addTags').length + fake.callsTo('setRating').length;

    it('makes one loaned row per new hash, with its Hydrus tags and rating, and writes nothing to Hydrus', async () => {
        fake.addFile(h(1), { tags: { [K.myTags]: ['cat'], [K.downloaderTags]: ['creator:someone'] }, ratings: { [K.score]: 4, [K.favorites]: true } });
        fake.addFile(h(2), { mime: 'video/mp4', width: null, height: null });
        const before = await mediaCount();

        const res = await search().expect(200);
        assert.equal(res.body.total, 2);
        assert.equal(res.body.unsupported, 0);
        assert.equal(res.body.deleted, 0);
        assert.deepEqual(res.body.items.map(node => node.imageHash), [h(2), h(1)], 'newest import first');
        assert.ok(res.body.items.every(node => node.fileSource === 'hydrus'));
        assert.deepEqual(res.body.items[1].tags, ['cat', 'creator:someone']);
        assert.equal(res.body.items[0].isVideo, true);
        assert.equal(await mediaCount(), before + 2);

        const row = await db.get('SELECT type, isMounted, sourceID FROM Media WHERE imageHash = ?', [h(1)]);
        assert.deepEqual({ ...row }, { type: 'Hydrus', isMounted: 0, sourceID: null });
        const user = (await request(app).get(`/media/${res.body.items[1].id}?include=user`).expect(200)).body.user;
        assert.equal(user.rating, 4);
        assert.equal(user.reaction, 'like');
        assert.equal(hydrusWrites(), 0);

        // a second search reuses the rows
        const again = await search().expect(200);
        assert.deepEqual(again.body.items.map(node => node.id), res.body.items.map(node => node.id));
        assert.equal(await mediaCount(), before + 2);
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

    it('reuses existing rows, local ones included, gives them a HydrusFiles row, and doesn\'t sync them', async () => {
        const [local] = (await request(app).get('/media').expect(200)).body;
        await insertTagLink(db, local.id, 'mimi tag');
        fake.addFile(local.imageHash, { tags: { [K.myTags]: ['hydrus tag'] } });
        const before = await mediaCount();

        const res = await search().expect(200);
        assert.equal(res.body.items.length, 1);
        assert.equal(res.body.items[0].id, local.id);
        assert.equal(res.body.items[0].fileSource, 'local');
        assert.deepEqual(res.body.items[0].tags, ['mimi tag'], 'not synced');
        assert.equal(await mediaCount(), before);
        assert.equal((await db.get('SELECT inHydrus FROM HydrusFiles WHERE mediaID = ?', [local.id])).inHydrus, 1);
        assert.equal(hydrusWrites(), 0);
    });

    it('makes no row for a blacklisted hash and counts it as deleted', async () => {
        fake.addFile(h(1));
        fake.addFile(h(2));
        await insertDeletedMedia(db, [{ imageHash: h(1), deletedAt: 1, name: null, extension: null, tags: '[]' }]);
        const res = await search().expect(200);
        assert.equal(res.body.total, 2);
        assert.equal(res.body.deleted, 1);
        assert.deepEqual(res.body.items.map(node => node.imageHash), [h(2)]);
        assert.equal(await db.get('SELECT id FROM Media WHERE imageHash = ?', [h(1)]), undefined);
    });

    it('makes no row for a hash blacklisted while it read metadata', async () => {
        fake.addFile(h(1));
        const release = fake.blockNext('getMetadata');
        const pending = search();
        const done = pending.then(res => res);
        while (fake.callsTo('getMetadata').length === 0) {
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        await insertDeletedMedia(db, [{ imageHash: h(1), deletedAt: 1, name: null, extension: null, tags: '[]' }]);
        release();
        const res = await done;
        assert.equal(res.status, 200);
        assert.equal(res.body.deleted, 1);
        assert.deepEqual(res.body.items, []);
        assert.equal(await db.get('SELECT id FROM Media WHERE imageHash = ?', [h(1)]), undefined);
    });

    it('counts a type the filter let through as unsupported', async () => {
        fake.addFile(h(1), { mime: 'image/apng' });
        // the fake's filter only knows supported mimes, so it would drop apng: let it through, as a Hydrus bug might
        const client = fake.client();
        const original = client.searchFiles;
        app.locals.hydrusClientFactory = () => ({ ...client, searchFiles: async options => [h(1), ...(await original(options))] });
        const res = await search().expect(200);
        assert.equal(res.body.unsupported, 1);
        assert.deepEqual(res.body.items, []);
        assert.equal(await db.get('SELECT id FROM Media WHERE imageHash = ?', [h(1)]), undefined);
    });

    it('searches one domain, and refuses anything that isn\'t a local file domain', async () => {
        fake.addFile(h(1), { domains: [K.repository] });
        fake.addFile(h(2), { domains: [K.myFiles] });
        fake.addFile(h(3), { domains: [K.trash] });
        const res = await search(`domain=${K.repository}`).expect(200);
        assert.deepEqual(res.body.items.map(node => node.imageHash), [h(1)]);
        assert.deepEqual((await search().expect(200)).body.items.map(node => node.imageHash).sort(), [h(1), h(2)], 'all leaves out the trash');
        await search(`domain=${K.trash}`).expect(400);
        await search(`domain=${K.myTags}`).expect(400);
        await search('domain=nope').expect(400);
    });

    it('keeps only the first count files, and checks its parameters', async () => {
        for (let i = 1; i <= 5; i++) {
            fake.addFile(h(i));
        }
        const res = await search('count=2').expect(200);
        assert.equal(res.body.total, 5);
        assert.deepEqual(res.body.items.map(node => node.imageHash), [h(5), h(4)]);
        assert.equal((fake.callsTo('getMetadata')[0].args[0] as string[]).length, 2, 'only the kept files are read');

        for (const bad of ['count=0', 'count=501', 'count=1.5', 'count=abc', 'sort=name', 'offset=10', 'tags=nope',
            `tags=${q([''])}`, 'include=bogus', 'apps=', 'count=1&count=2']) {
            await search(bad).expect(400);
        }
        assert.equal(fake.callsTo('searchFiles').length, 1, 'a bad query never reaches Hydrus');
    });

    it('adds user data and rank scores that reflect the new tags', async () => {
        fake.addFile(h(1), { tags: { [K.myTags]: ['cat'] } });
        const res = await search('include=user,rank&apps=discover').expect(200);
        const [node] = res.body.items;
        assert.deepEqual(node.user, { rating: null, reaction: null, views: 0, chances: 0, picks: 0 });
        assert.ok('rankScore' in node);
        assert.deepEqual(node.apps, { discover: {} });
    });

    it('makes one row per hash when two searches run at once', async () => {
        for (let i = 1; i <= 3; i++) {
            fake.addFile(h(i), { tags: { [K.myTags]: [`tag${i}`] } });
        }
        const before = await mediaCount();
        const [a, b] = await Promise.all([search(), search()]);
        assert.equal(a.status, 200);
        assert.equal(b.status, 200);
        assert.deepEqual(a.body.items.map(node => node.id), b.body.items.map(node => node.id));
        assert.equal(await mediaCount(), before + 3);
        assert.equal((await db.get(`SELECT COUNT(*) AS n FROM Media_Tags mt JOIN Media m ON m.id = mt.mediaID WHERE m.imageHash = ?`, [h(1)])).n, 1);
    });

    it('works while a manual sync is running', async () => {
        const [local] = (await request(app).get('/media').expect(200)).body;
        await insertTagLink(db, local.id, 'to push');
        fake.addFile(local.imageHash);
        fake.addFile(h(1));
        const release = fake.blockNext('addTags');
        await request(app).post('/hydrus/sync').send({ media: [local.id] }).expect(202);
        while (fake.callsTo('addTags').length === 0) {
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        const pending = search(`domain=${K.myFiles}`).then(res => res);
        setTimeout(release, 20);
        const res = await pending;
        assert.equal(res.status, 200);
        assert.ok(res.body.items.some(node => node.imageHash === h(1)));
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

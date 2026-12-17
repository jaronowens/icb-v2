import * as assert from 'node:assert/strict';
import request from 'supertest';
import { createTestApp, insertLoanedTestMedia, insertTagLink } from '../helpers';
import { FakeHydrus, HYDRUS_KEYS as K } from '../helpers/fakeHydrus';

const KEY = 'ab'.repeat(32);

/* GET /media on the file-source rule, paged (specs/19-hydrus-mirror, "Search"). */
describe('GET /media over local and loaned rows', () => {
    let app, db, fake: FakeHydrus;
    let localIDs: number[];

    beforeEach(async () => {
        fake = new FakeHydrus();
        ({ app, db } = await createTestApp({ hydrus: fake }));
        localIDs = (await db.all('SELECT id FROM Media WHERE isMounted = 1 ORDER BY id')).map(row => row.id);
    });
    afterEach(async () => {
        await app.locals.hydrusSync.whenIdle();
        await db.close();
    });

    const connect = () => request(app).put('/hydrus').send({ accessKey: KEY }).expect(201);
    const page = async (qs = '') => (await request(app).get(`/media${qs ? `?${qs}` : ''}`).expect(200)).body;
    const ids = async (qs = '') => (await page(qs)).items.map(node => node.id);

    it('answers { total, items }, with loaned rows only while there is a connection, and never calls Hydrus', async () => {
        const loaned = await insertLoanedTestMedia(db, 2);
        const [gone] = await insertLoanedTestMedia(db, 1, { inHydrus: false });
        let body = await page();
        assert.deepEqual(Object.keys(body).sort(), ['items', 'total']);
        assert.equal(body.total, localIDs.length);

        await connect();
        const calls = fake.calls.length;
        body = await page();
        assert.equal(body.total, localIDs.length + 2);
        assert.deepEqual(body.items.map(node => node.id), [...localIDs, ...loaned.map(row => row.id)]);
        assert.ok(!body.items.some(node => node.id === gone.id), 'a row Hydrus no longer has has no file');
        assert.deepEqual(body.items.slice(-2).map(node => node.fileSource), ['hydrus', 'hydrus']);
        assert.equal(fake.calls.length, calls, 'GET /media never calls Hydrus');
    });

    it('pages with count and offset, 100 by default, and counts every match in total', async () => {
        await connect();
        await insertLoanedTestMedia(db, 120);
        const all = (await page('count=500')).items.map(node => node.id);
        const total = all.length;
        assert.ok(total > 120);

        let body = await page();
        assert.equal(body.total, total);
        assert.equal(body.items.length, 100, 'count defaults to 100');
        body = await page('offset=100');
        assert.deepEqual(body.items.map(node => node.id), all.slice(100, 200));
        assert.equal(body.total, total);
        body = await page('count=7&offset=3');
        assert.deepEqual(body.items.map(node => node.id), all.slice(3, 10));
        body = await page(`offset=${total + 5}`);
        assert.deepEqual(body, { total, items: [] }, 'past the end: no items, but the real total');
        body = await page(`count=10&offset=${total - 4}`);
        assert.deepEqual([body.total, body.items.length], [total, 4]);

        for (const bad of ['count=501', 'count=0', 'offset=-1', 'offset=1.5', 'offset=x', 'offset=', 'offset=1&offset=2']) {
            await request(app).get(`/media?${bad}`).expect(400);
        }
    });

    it('counts matches with user-data filters and tags in total', async () => {
        await connect();
        const [a, b] = await insertLoanedTestMedia(db, 2);
        await insertTagLink(db, a.id, 'loaned tag');
        await insertTagLink(db, b.id, 'loaned tag');
        await request(app).patch('/user/media').send([{ mediaID: a.id, rating: 4 }, { mediaID: localIDs[0], rating: 4 }]).expect(200);
        const tags = encodeURIComponent(JSON.stringify(['loaned tag']));
        assert.deepEqual(await page(`tags=${tags}&count=1`), { total: 2, items: [(await page(`tags=${tags}`)).items[0]] });
        const rated = await page('rating=4&count=1&include=user');
        assert.equal(rated.total, 2);
        assert.equal(rated.items[0].id, localIDs[0]);
        assert.equal((await page('rating=4&offset=1')).items[0].id, a.id);
    });

    it('filters by fileSource', async () => {
        await connect();
        const loaned = (await insertLoanedTestMedia(db, 2)).map(row => row.id);
        assert.deepEqual(await ids('fileSource=local&count=500'), localIDs);
        assert.deepEqual(await ids('fileSource=hydrus'), loaned);
        assert.equal((await page('fileSource=hydrus')).total, 2);
        await request(app).get('/media?fileSource=both').expect(400);
        await request(app).delete('/hydrus').expect(204);
        assert.deepEqual(await ids('fileSource=hydrus'), [], 'no connection: no loaned files');
    });

    it('filters by Hydrus domain from the recorded domains, local rows included', async () => {
        await connect();
        const [inMine] = await insertLoanedTestMedia(db, 1, { domains: [K.myFiles] });
        const [inRepo] = await insertLoanedTestMedia(db, 1, { domains: [K.repository] });
        const [inBoth] = await insertLoanedTestMedia(db, 1, { domains: [K.myFiles, K.repository] });
        await db.run('INSERT INTO HydrusFiles (mediaID, extension, isVideo, size, inHydrus, seenAt) VALUES (?, \'png\', 0, 1, 1, 1)', [localIDs[0]]);
        await db.run('INSERT INTO HydrusFileDomains (mediaID, serviceKey) VALUES (?, ?)', [localIDs[0], K.repository]);

        assert.deepEqual(await ids(`domain=${K.myFiles}`), [inMine.id, inBoth.id]);
        assert.deepEqual(await ids(`domain=${K.repository}`), [localIDs[0], inRepo.id, inBoth.id]);
        assert.deepEqual(await ids(`domain=${K.myFiles},${K.repository}`), [localIDs[0], inMine.id, inRepo.id, inBoth.id]);
        assert.deepEqual(await ids(`domain=${K.repository}&fileSource=hydrus`), [inRepo.id, inBoth.id]);
        assert.deepEqual(await ids('domain=unknown-key'), []);
        await request(app).get('/media?domain=').expect(400);

        await request(app).delete('/hydrus').expect(204);
        assert.deepEqual(await ids(`domain=${K.repository}`), [], 'no connection: no Hydrus domains');
    });

    it('sorts newest first by id', async () => {
        await connect();
        const loaned = (await insertLoanedTestMedia(db, 2)).map(row => row.id);
        assert.deepEqual(await ids('sort=newest&count=3'), [loaned[1], loaned[0], localIDs[localIDs.length - 1]]);
        assert.deepEqual(await ids('sort=newest&count=500'), [...localIDs, ...loaned].reverse());
    });

    it('matches a loaned row\'s name, extension and isVideo from its HydrusFiles row', async () => {
        await connect();
        const [image] = await insertLoanedTestMedia(db, 1, { extension: 'webp' });
        const [video] = await insertLoanedTestMedia(db, 1, { extension: 'mp4' });
        assert.deepEqual(await ids(`name=${image.hash.slice(0, 12)}`), [image.id]);
        assert.deepEqual(await ids('extension=webp&fileSource=hydrus'), [image.id]);
        assert.deepEqual(await ids('isVideo=true&fileSource=hydrus'), [video.id]);
        assert.deepEqual(await ids('isVideo=false&fileSource=hydrus'), [image.id]);
        assert.deepEqual(await ids('name=.mp4&fileSource=hydrus'), [video.id]);
    });

    it('applies the file-source rule to hash: 404 only when the row has no file', async () => {
        const [loaned] = await insertLoanedTestMedia(db, 1);
        const [gone] = await insertLoanedTestMedia(db, 1, { inHydrus: false });
        await request(app).get(`/media?hash=${loaned.hash}`).expect(404);
        await connect();
        assert.deepEqual(await ids(`hash=${loaned.hash}`), [loaned.id]);
        await request(app).get(`/media?hash=${gone.hash}`).expect(404);
        assert.deepEqual(await page(`hash=${loaned.hash}&fileSource=local`), { total: 0, items: [] }, 'ruled out by a filter: empty, not 404');
        assert.deepEqual(await page(`hash=${loaned.hash}&offset=1`), { total: 1, items: [] });
    });

    it('pages GET /media/unmounted', async () => {
        await db.run('UPDATE Media SET isMounted = 0 WHERE id IN (?, ?, ?)', localIDs.slice(0, 3));
        let body = (await request(app).get('/media/unmounted').expect(200)).body;
        assert.equal(body.total, 3);
        assert.deepEqual(body.items.map(node => node.id), localIDs.slice(0, 3));
        body = (await request(app).get('/media/unmounted?count=1&offset=1').expect(200)).body;
        assert.deepEqual([body.total, body.items.map(node => node.id)], [3, [localIDs[1]]]);
        for (const bad of ['count=501', 'offset=-1', 'tags=[]', 'include=user', 'sort=id']) {
            await request(app).get(`/media/unmounted?${bad}`).expect(400);
        }
    });

    describe('saved searches', () => {
        const save = async (query: object) => (await request(app).post('/search').send({ name: `s${Math.random()}`, query })).body;

        it('runs paged, takes offset per run, and refuses to save it', async () => {
            await connect();
            const loaned = (await insertLoanedTestMedia(db, 3)).map(row => row.id);
            const saved = await save({ fileSource: 'hydrus', count: '2' });
            assert.deepEqual(saved.query, { fileSource: 'hydrus', count: '2' });
            let body = (await request(app).get(`/search/${saved.id}/media`).expect(200)).body;
            assert.deepEqual([body.total, body.items.map(node => node.id)], [3, loaned.slice(0, 2)]);
            body = (await request(app).get(`/search/${saved.id}/media?offset=2`).expect(200)).body;
            assert.deepEqual(body.items.map(node => node.id), [loaned[2]]);
            await request(app).post('/search').send({ name: 'with offset', query: { offset: '5' } }).expect(400);
            await request(app).post('/search').send({ name: 'too many', query: { count: '501' } }).expect(400);
        });

        it('saves domain and newest, and runs a stored count over the cap as the cap', async () => {
            const saved = await save({ domain: `${K.repository},${K.myFiles}`, sort: 'newest' });
            assert.deepEqual(saved.query, { domain: `${K.repository},${K.myFiles}`, sort: 'newest' });
            const old = await save({});
            await db.run('UPDATE SavedSearches SET query = ? WHERE id = ?', [JSON.stringify({ count: '9999' }), old.id]);
            const body = (await request(app).get(`/search/${old.id}/media`).expect(200)).body;
            assert.equal(body.items.length, Math.min(500, body.total));
        });
    });

    it('lets rank matchups pick loaned images', async () => {
        await connect();
        const loaned = await insertLoanedTestMedia(db, 2);
        // a pair teaches something only through the tags they don't share
        const tagSets = [['mirror a', 'mirror b', 'mirror c', 'mirror d'], ['mirror a', 'mirror e', 'mirror f', 'mirror g']];
        for (const [i, { id }] of loaned.entries()) {
            for (const tag of tagSets[i]) {
                await insertTagLink(db, id, tag);
            }
        }
        const tags = encodeURIComponent(JSON.stringify(['mirror a']));
        const matchup = (await request(app).get(`/rank/matchup?tags=${tags}`).expect(200)).body;
        assert.deepEqual([matchup.left.id, matchup.right.id].sort((a, b) => a - b), loaned.map(row => row.id));
        await request(app).delete('/hydrus').expect(204);
        await request(app).get(`/rank/matchup?tags=${tags}`).expect(409);
    });
});

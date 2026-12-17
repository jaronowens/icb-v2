import * as assert from 'node:assert/strict';
import request from 'supertest';
import { createMultiUserApp, bearer } from '../helpers';
import { FakeHydrus, HYDRUS_KEYS as K } from '../helpers/fakeHydrus';

const KEY = 'ab'.repeat(32);
const ALICE = 'screenshot-lover';
const BOB = 'photo_taker91';

describe('/hydrus', () => {
    let app, db, tokens: Record<string, string>, media: any[], fake: FakeHydrus;
    let aliceID: number, bobID: number;

    beforeEach(async () => {
        fake = new FakeHydrus();
        ({ app, db, tokens, media } = await createMultiUserApp({ hydrus: fake }));
        aliceID = (await db.get('SELECT id FROM Users WHERE username = ?', [ALICE])).id;
        bobID = (await db.get('SELECT id FROM Users WHERE username = ?', [BOB])).id;
    });
    afterEach(async () => {
        await app.locals.hydrusSync.whenIdle();
        await db.close();
    });

    const as = (username: string) => ({ Authorization: bearer(tokens[username]) });
    const connect = (body: object = { accessKey: KEY }, username = ALICE) => request(app).put('/hydrus').set(as(username)).send(body);
    const syncNow = async (body: object = {}, username = ALICE) => {
        await request(app).post('/hydrus/sync').set(as(username)).send(body).expect(202);
        await app.locals.hydrusSync.whenIdle();
        return (await request(app).get('/hydrus/sync').set(as(username)).expect(200)).body.report;
    };
    const tagsOf = async (id: number) => (await request(app).get(`/media/${id}`).set(as(ALICE)).expect(200)).body.tags;

    describe('with no connection', () => {
        it('answers 404 on every route but PUT, and needs a token', async () => {
            await request(app).get('/hydrus').expect(401);
            for (const [method, path] of [['get', '/hydrus'], ['delete', '/hydrus'], ['get', '/hydrus/services'], ['post', '/hydrus/sync'], ['get', '/hydrus/sync']]) {
                await request(app)[method](path).set(as(BOB)).expect(404);
            }
            assert.equal(fake.calls.length, 0, 'Hydrus isn\'t contacted');
            assert.equal((await request(app).get(`/media/${media[0].id}`).set(as(ALICE)).expect(200)).body.hydrus, null);
        });
    });

    describe('PUT /hydrus', () => {
        it('saves the connection with defaults, makes the caller the linked user, and never returns the key', async () => {
            const res = await connect().expect(201);
            assert.deepEqual(res.body, {
                url: 'http://localhost:45869', userID: aliceID, tagServices: [K.myTags, K.downloaderTags], pushTagService: K.myTags,
                ratingService: K.score, reactionService: K.favorites, hasAccessKey: true, importDirectory: null, mirrorDomains: null,
                state: 'connected', hydrusVersion: 693, apiVersion: 96, missingPermissions: [],
            });
            assert.deepEqual(fake.settings.at(-1), { url: 'http://localhost:45869', accessKey: KEY });
            const read = await request(app).get('/hydrus').set(as(BOB)).expect(200);
            assert.equal(read.body.state, 'connected');
            for (const body of [res.body, read.body]) {
                assert.ok(!JSON.stringify(body).includes(KEY), 'no access key in responses');
            }
        });

        it('keeps settings that are left out, and answers 200 on a change', async () => {
            await connect().expect(201);
            const res = await connect({ ratingService: null, url: 'http://127.0.0.1:45869/' }).expect(200);
            assert.equal(res.body.ratingService, null);
            assert.equal(res.body.reactionService, K.favorites);
            assert.equal(res.body.url, 'http://127.0.0.1:45869');
            assert.deepEqual(fake.settings.at(-1), { url: 'http://127.0.0.1:45869', accessKey: KEY }, 'the saved key is reused');
        });

        it('rejects bad bodies and services with 400, saving nothing', async () => {
            const bad = [
                {},
                { accessKey: 'short' },
                { accessKey: KEY, extra: 1 },
                { accessKey: KEY, url: 'ftp://x' },
                { accessKey: KEY, url: 'not a url' },
                { accessKey: KEY, tagServices: [] },
                { accessKey: KEY, tagServices: ['nope'] },
                { accessKey: KEY, tagServices: [K.myFiles] },
                { accessKey: KEY, tagServices: [K.downloaderTags], pushTagService: K.myTags },
                { accessKey: KEY, ratingService: K.favorites },
                { accessKey: KEY, ratingService: K.came },
                { accessKey: KEY, reactionService: K.score },
                { accessKey: KEY, userID: 999 },
                { accessKey: KEY, userID: 'alice' },
                { accessKey: KEY, mirrorDomains: K.myFiles },
                { accessKey: KEY, mirrorDomains: [K.myTags] },
                { accessKey: KEY, mirrorDomains: [K.trash] },
                { accessKey: KEY, mirrorDomains: [K.combinedLocal] },
                { accessKey: KEY, mirrorDomains: ['nope'] },
                { accessKey: KEY, mirrorDomains: [1] },
            ];
            for (const body of bad) {
                await connect(body).expect(400);
            }
            await request(app).get('/hydrus').set(as(ALICE)).expect(404);
        });

        it('saves mirrorDomains: a list of local file domains, [] or null for every one (specs/19-hydrus-mirror)', async () => {
            await connect().expect(201);
            let res = await connect({ mirrorDomains: [K.repository, K.myFiles, K.myFiles] }).expect(200);
            assert.deepEqual(res.body.mirrorDomains, [K.repository, K.myFiles]);
            res = await connect({ ratingService: null }).expect(200);
            assert.deepEqual(res.body.mirrorDomains, [K.repository, K.myFiles], 'kept when left out');
            res = await connect({ mirrorDomains: [] }).expect(200);
            assert.deepEqual(res.body.mirrorDomains, []);
            res = await connect({ mirrorDomains: null }).expect(200);
            assert.equal(res.body.mirrorDomains, null);
            assert.equal((await request(app).get('/hydrus').set(as(BOB)).expect(200)).body.mirrorDomains, null);
        });

        it('a sync refuses to start while a mirrored domain is gone from Hydrus, changing nothing', async () => {
            await connect({ accessKey: KEY, mirrorDomains: [K.repository] }).expect(201);
            fake.services = fake.services.filter(service => service.key !== K.repository);
            fake.addFile('a'.repeat(64), { domains: [K.myFiles], tags: { [K.myTags]: ['cat'] } });
            const before = await db.get('SELECT COUNT(*) AS n FROM Media');
            const report = await syncNow();
            assert.equal(report.state, 'failed');
            assert.match(report.error, /repository-domain.*update the connection/);
            assert.deepEqual(await db.get('SELECT COUNT(*) AS n FROM Media'), before);
        });

        it('rejects a rating service whose scale isn\'t 0 to 5', async () => {
            fake.services.find(service => service.key === K.score).maxStars = 10;
            const res = await connect().expect(201);
            assert.equal(res.body.ratingService, null, 'no valid default');
            await connect({ ratingService: K.score }).expect(400);
        });

        it('answers 502 when Hydrus can\'t be reached, and 400 when it refuses the key', async () => {
            fake.unreachable = true;
            await connect().expect(502);
            fake.unreachable = false;
            fake.unauthorized = true;
            await connect().expect(400);
            await request(app).get('/hydrus').set(as(ALICE)).expect(404);
        });

        it('saves with missing permissions but reports them, and refuses to sync until they\'re given', async () => {
            fake.permissions = [3];
            const res = await connect().expect(201);
            assert.deepEqual(res.body.missingPermissions, ['edit file tags', 'edit file ratings', 'import and delete files']);
            await request(app).post('/hydrus/sync').set(as(ALICE)).send({}).expect(400, /missing permissions/);
            // the file actions' permission isn't needed to sync
            fake.permissions = [2, 3, 9];
            assert.deepEqual((await request(app).get('/hydrus').set(as(ALICE)).expect(200)).body.missingPermissions, ['import and delete files']);
            await request(app).post('/hydrus/sync').set(as(ALICE)).send({ dryRun: true }).expect(202);
            await app.locals.hydrusSync.whenIdle();
            fake.permissions = [];
            fake.permitsEverything = true;
            await request(app).post('/hydrus/sync').set(as(ALICE)).send({ dryRun: true }).expect(202);
        });

        it('lets only the linked user change it, until they hand the link on', async () => {
            await connect().expect(201);
            await connect({ ratingService: null }, BOB).expect(403);
            await connect({ userID: bobID }).expect(200);
            await connect({ ratingService: null }, ALICE).expect(403);
            await connect({ ratingService: null }, BOB).expect(200);
        });

        it('removing a tag service forgets its part of the record', async () => {
            fake.addFile(media[0].imageHash, { tags: { [K.myTags]: ['a'], [K.downloaderTags]: ['b'] } });
            await connect().expect(201);
            await syncNow();
            await connect({ tagServices: [K.myTags] }).expect(200);
            const rows = await db.all('SELECT serviceKey FROM HydrusTags');
            assert.deepEqual([...new Set(rows.map(row => row.serviceKey))], [K.myTags]);
            assert.deepEqual(await tagsOf(media[0].id), ['a', 'b'], 'Mimi keeps the tags');
        });
    });

    describe('GET /hydrus', () => {
        it('reports whether Hydrus answers', async () => {
            await connect().expect(201);
            fake.unreachable = true;
            const unreachable = (await request(app).get('/hydrus').set(as(BOB)).expect(200)).body;
            assert.equal(unreachable.state, 'unreachable');
            assert.equal(unreachable.hydrusVersion, null);
            fake.unreachable = false;
            fake.unauthorized = true;
            assert.equal((await request(app).get('/hydrus').set(as(BOB)).expect(200)).body.state, 'unauthorized');
        });
    });

    describe('linked-user routes', () => {
        beforeEach(async () => { await connect().expect(201); });

        it('answer 403 to everyone else', async () => {
            for (const [method, path] of [['delete', '/hydrus'], ['get', '/hydrus/services'], ['post', '/hydrus/sync'], ['get', '/hydrus/sync']]) {
                await request(app)[method](path).set(as(BOB)).expect(403);
            }
        });

        it('GET /hydrus/services lists Hydrus\'s services, or 502', async () => {
            const res = await request(app).get('/hydrus/services').set(as(ALICE)).expect(200);
            assert.ok(res.body.some(service => service.key === K.score && service.maxStars === 5));
            fake.unreachable = true;
            await request(app).get('/hydrus/services').set(as(ALICE)).expect(502);
        });

        it('POST /hydrus/sync checks its body', async () => {
            for (const body of [{ dryRun: 'yes' }, { media: [0] }, { media: 'all' }, { other: 1 }, [1], { media: [999999] }]) {
                await request(app).post('/hydrus/sync').set(as(ALICE)).send(body).expect(400);
            }
            fake.unreachable = true;
            await request(app).post('/hydrus/sync').set(as(ALICE)).send({}).expect(502);
        });

        it('runs a sync in the background, refuses a second one, and reports it', async () => {
            fake.addFile(media[0].imageHash, { tags: { [K.myTags]: ['from hydrus'] } });
            assert.deepEqual((await request(app).get('/hydrus/sync').set(as(ALICE)).expect(200)).body,
                { status: { state: 'idle', done: 0, total: 0 }, report: null });
            const release = fake.blockNext('getServices');
            const started = await request(app).post('/hydrus/sync').set(as(ALICE)).send({}).expect(202);
            assert.equal(started.body.status.state, 'running');
            await request(app).post('/hydrus/sync').set(as(ALICE)).send({}).expect(409);
            await request(app).delete('/hydrus').set(as(ALICE)).expect(409);
            await connect({ ratingService: null }).expect(409);
            assert.equal((await request(app).get('/status').expect(200)).body.hydrusSync.state, 'running');
            release();
            await app.locals.hydrusSync.whenIdle();
            const { status, report } = (await request(app).get('/hydrus/sync').set(as(ALICE)).expect(200)).body;
            assert.equal(status.state, 'idle');
            assert.equal(status.total, media.length);
            assert.equal(report.state, 'done');
            assert.equal(report.totals.linked, 1);
            assert.ok(report.items.some(item => item.mediaID === media[0].id));
            assert.deepEqual(await tagsOf(media[0].id), ['from hydrus']);
            const detail = (await request(app).get(`/media/${media[0].id}`).set(as(BOB)).expect(200)).body;
            assert.equal(typeof detail.hydrus.syncedAt, 'number');
        });

        it('DELETE /hydrus clears the connection and the record, but not Mimi\'s data', async () => {
            fake.addFile(media[0].imageHash, { tags: { [K.myTags]: ['kept'] }, ratings: { [K.score]: 4 } });
            await syncNow();
            await request(app).delete('/hydrus').set(as(ALICE)).expect(204);
            assert.equal((await db.get('SELECT COUNT(*) AS n FROM HydrusMedia')).n, 0);
            assert.equal((await db.get('SELECT COUNT(*) AS n FROM HydrusTags')).n, 0);
            assert.deepEqual(await tagsOf(media[0].id), ['kept']);
            const rating = (await request(app).get(`/user/media/${media[0].id}`).set(as(ALICE)).expect(200)).body.rating;
            assert.equal(rating, 4);
            await request(app).get('/hydrus').set(as(ALICE)).expect(404);
            // connecting again starts over with a first sync: nothing is removed anywhere
            fake.files.get(media[0].imageHash).tags.set(K.myTags, new Set());
            await connect().expect(201);
            await syncNow();
            assert.deepEqual(await tagsOf(media[0].id), ['kept']);
            assert.deepEqual(fake.tagsOf(media[0].imageHash), ['kept']);
        });
    });

    describe('the spec\'s worked example', () => {
        it('connects, previews, syncs, and copies later changes each way with Mimi winning a conflict', async () => {
            const [first, second] = media;
            fake.addFile(first.imageHash, { tags: { [K.myTags]: ['legs', 'character:asami sato'] }, ratings: { [K.score]: 3, [K.favorites]: true } });
            fake.addFile(second.imageHash, { domains: [K.repository], tags: { [K.downloaderTags]: ['creator:someone'] } });
            await request(app).put(`/media/${second.id}?tags=${encodeURIComponent(JSON.stringify(['mimi tag']))}`).set(as(ALICE)).expect(200);

            // 2: connect with only the key; everything else is a default
            const connected = (await connect().expect(201)).body;
            assert.equal(connected.userID, aliceID);

            // 3: a dry run changes nothing and shows the first sync's union
            const preview = await syncNow({ dryRun: true });
            assert.equal(preview.dryRun, true);
            assert.equal(preview.totals.linked, 2);
            assert.equal(preview.totals.mimiTagsRemoved + preview.totals.hydrusTagsRemoved, 0);
            assert.deepEqual(await tagsOf(first.id), []);

            // 4: the real sync
            await syncNow();
            assert.deepEqual(await tagsOf(first.id), ['character:asami sato', 'legs']);
            assert.deepEqual(await tagsOf(second.id), ['creator:someone', 'mimi tag']);
            assert.deepEqual(fake.tagsOf(second.imageHash, K.myTags), ['mimi tag']);
            const data = (await request(app).get(`/user/media/${first.id}`).set(as(ALICE)).expect(200)).body;
            assert.equal(data.rating, 3);
            assert.equal(data.reaction, 'like');

            // 5-6: Mimi rates the first item 4 and drops "legs"; Hydrus's downloader tags the second item
            await request(app).patch('/user/media').set(as(ALICE)).send([{ mediaID: first.id, rating: 4 }]).expect(200);
            await request(app).put(`/media/${first.id}?tags=${encodeURIComponent(JSON.stringify(['character:asami sato']))}`).set(as(ALICE)).expect(200);
            fake.files.get(second.imageHash).tags.get(K.downloaderTags).add('creator:owler');
            await syncNow();
            assert.equal(fake.ratingOf(first.imageHash), 4);
            assert.deepEqual(fake.tagsOf(first.imageHash, K.myTags), ['character:asami sato']);
            assert.deepEqual(await tagsOf(second.id), ['creator:owler', 'creator:someone', 'mimi tag']);

            // 7: both sides change the rating: Mimi wins
            await request(app).patch('/user/media').set(as(ALICE)).send([{ mediaID: first.id, rating: 2 }]).expect(200);
            fake.files.get(first.imageHash).ratings[K.score] = 5;
            const report = await syncNow();
            assert.equal(report.totals.conflicts, 1);
            assert.equal(fake.ratingOf(first.imageHash), 2);

            // another user's ratings were never touched
            const bobs = (await request(app).get(`/user/media/${first.id}`).set(as(BOB)).expect(200)).body;
            assert.equal(bobs.rating, null);
        });
    });
});

import * as assert from 'node:assert/strict';
import request from 'supertest';
import { createTestApp, deferred, createFixtureUsers, createFixtureCollections, loginAs, bearer } from '../helpers';
import { FIXTURE_COLLECTIONS } from '../fixtures/collections';
import { FIXTURE_USERS } from '../fixtures/users';

const DETAIL_KEYS = [
    'coverImage', 'coverMediaID', 'createdAt', 'description', 'id', 'isPublic', 'media', 'mediaCount', 'name', 'owner', 'tags', 'updatedAt',
];
const SUMMARY_KEYS = DETAIL_KEYS.map(key => key === 'media' ? 'mediaIDs' : key).sort();
const THUMBNAIL_URL = /^http:\/\/.+\/thumbnails\/[0-9a-f]{2}\/[0-9a-f]+-900\.webp$/;

/* Request helpers: each takes the caller's token. */
let app;
const get = (path: string, token: string) => request(app).get(path).set('Authorization', bearer(token));
const post = (token: string, body?: unknown) => {
    const test = request(app).post('/collection').set('Authorization', bearer(token));
    return body === undefined ? test : test.send(body as object);
};
const put = (path: string, token: string, body?: unknown) => {
    const test = request(app).put(path).set('Authorization', bearer(token));
    return body === undefined ? test : test.send(body as object);
};
const del = (path: string, token: string) => request(app).delete(path).set('Authorization', bearer(token));

/* Asserts a 401 with the Bearer challenge. */
const expectUnauthorized = (test: request.Test) => test.expect(401).expect('WWW-Authenticate', 'Bearer');

describe('/collection in single-user mode', () => {
    let db;
    before(async () => { ({ app, db } = await createTestApp()); });
    after(async () => { await db.close(); });

    it('works without a token, as the default user', async () => {
        await request(app).get('/collection').expect(200, []);
        const media = (await request(app).get('/media').expect(200)).body.items;
        const created = await request(app).post('/collection').send({ name: 'Mine', media: [media[0].id] })
            .expect(201).expect('Location', /^\/collection\/\d+$/);
        assert.deepEqual(created.body.owner, { username: 'default', displayName: 'Default User' });
        const id = created.body.id;
        await request(app).get(`/collection/${id}`).expect(200);
        await request(app).put(`/collection/${id}`).send({ description: 'edited' }).expect(200);
        const second = await request(app).post('/collection').expect(201);
        await request(app).put('/collection/order').send({ order: [second.body.id, id] }).expect(204);
        assert.deepEqual((await request(app).get('/collection').expect(200)).body.map(item => item.id), [second.body.id, id]);
        await request(app).delete(`/collection/${id}`).expect(204);
        await request(app).get(`/collection/${id}`).expect(404);
    });

    it('ignores a garbage Authorization header', async () => {
        await request(app).get('/collection').set('Authorization', 'Bearer not.a.token').expect(200);
    });
});

describe('/collection in multi-user mode', () => {
    let db;
    let tokens: Record<string, string>;
    let mediaIDs: Record<string, number>;
    /* Signs up a user of this test's own, so tests that count or reorder a user's collections don't disturb each other. */
    let userCount = 0;
    const newUser = async (): Promise<{ username: string, displayName: string, token: string }> => {
        const username = `tester_${++userCount}`;
        const displayName = `Tester ${userCount}`;
        await request(app).post('/user').send({ username, displayName, pin: '4321' }).expect(201);
        return { username, displayName, token: await loginAs(app, username, '4321') };
    };
    const ids = (...names: string[]) => names.map(name => mediaIDs[name]);
    const list = async (token: string) => (await get('/collection', token).expect(200)).body;

    before(async () => {
        ({ app, db } = await createTestApp());
        await createFixtureUsers(app);
        tokens = {};
        for (const { username } of FIXTURE_USERS) {
            tokens[username] = await loginAs(app, username);
        }
        const res = await request(app).get('/media').set('Authorization', bearer(tokens[FIXTURE_USERS[0].username])).expect(200);
        mediaIDs = Object.fromEntries(res.body.items.map(entry => [entry.name, entry.id]));
        // scene-a.png and its copy are one Media row; GET /media lists it under one of the two names
        mediaIDs['scene-a.png'] = mediaIDs['scene-a.png'] ?? mediaIDs['scene-a-copy.png'];
    });
    after(async () => { await db.close(); });

    describe('without a token', () => {
        it('answers 401 on all six routes', async () => {
            await expectUnauthorized(request(app).get('/collection'));
            await expectUnauthorized(request(app).get('/collection/1'));
            await expectUnauthorized(request(app).post('/collection').send({ name: 'x' }));
            await expectUnauthorized(request(app).put('/collection/1').send({ name: 'x' }));
            await expectUnauthorized(request(app).put('/collection/order').send({ order: [] }));
            await expectUnauthorized(request(app).delete('/collection/1'));
        });

        it('answers 401 for an invalid token, and creates nothing', async () => {
            await expectUnauthorized(request(app).post('/collection').set('Authorization', 'Bearer nope').send({ name: 'x' }));
            await expectUnauthorized(request(app).get('/collection').set('Authorization', 'garbage'));
            assert.equal((await db.get('SELECT COUNT(*) AS n FROM Collections')).n, 0);
        });
    });

    describe('GET /collection and POST /collection', () => {
        let token: string;
        let user: { username: string, displayName: string };
        before(async () => {
            const created = await newUser();
            token = created.token;
            user = created;
        });

        it('returns [] for a user with no collections', async () => {
            await get('/collection', token).expect(200, []);
        });

        it('gives blank collections the names "Collection 1", "Collection 2", ...', async () => {
            // no body at all, and an empty object
            const first = await post(token).expect(201);
            assert.equal(first.body.name, 'Collection 1');
            const second = await post(token, {}).expect(201);
            assert.equal(second.body.name, 'Collection 2');
            const third = await post(token, {}).expect(201);
            assert.equal(third.body.name, 'Collection 3');
            // the lowest free number is used again after a delete
            await del(`/collection/${second.body.id}`, token).expect(204);
            assert.equal((await post(token, {}).expect(201)).body.name, 'Collection 2');
            // an explicit name that takes a default one's place, ignoring case
            await post(token, { name: 'collection 4' }).expect(201);
            assert.equal((await post(token, {}).expect(201)).body.name, 'Collection 5');
        });

        it('doesn\'t make names unique', async () => {
            const a = await post(token, { name: 'Twin' }).expect(201);
            const b = await post(token, { name: 'Twin' }).expect(201);
            assert.notEqual(a.body.id, b.body.id);
        });

        it('answers 201 with Location and the blank collection\'s defaults', async () => {
            const res = await post(token, {}).expect(201).expect('Location', /^\/collection\/\d+$/).expect('Content-Type', /json/);
            assert.equal(res.headers.location, `/collection/${res.body.id}`);
            assert.deepEqual(Object.keys(res.body).sort(), DETAIL_KEYS);
            const { id, name, createdAt, updatedAt, ...rest } = res.body;
            assert.deepEqual(rest, {
                description: null, coverMediaID: null, coverImage: null, tags: [], isPublic: false,
                owner: { username: user.username, displayName: user.displayName }, mediaCount: 0, media: [],
            });
            assert.equal(typeof createdAt, 'number');
            assert.equal(updatedAt, createdAt);
            assert.ok(Math.abs(Date.now() - createdAt) < 60_000);
            await get(res.headers.location, token).expect(200, res.body);
        });

        it('stores every field, and returns the media nodes in the order given', async () => {
            const order = ids('gradient-c.jpeg', 'exif-rotated.jpg', 'scene-a.png', 'Roxanne.webp');
            const res = await post(token, {
                name: '  All fields  ', description: '  A description.  ', coverMediaID: order[2],
                tags: ['  Claude ', 'scenes', 'CLAUDE', '', 'a, b'], media: order, isPublic: true,
            }).expect(201);
            assert.equal(res.body.name, 'All fields');
            assert.equal(res.body.description, 'A description.');
            assert.deepEqual(res.body.tags, ['Claude', 'scenes', 'a, b']);
            assert.equal(res.body.isPublic, true);
            assert.equal(res.body.coverMediaID, order[2]);
            assert.match(res.body.coverImage, THUMBNAIL_URL);
            assert.equal(res.body.mediaCount, 4);
            assert.deepEqual(res.body.media.map(node => node.id), order);
            // the nodes are the same ones GET /media returns
            const all = (await request(app).get('/media').set('Authorization', bearer(token)).expect(200)).body.items;
            for (const node of res.body.media) {
                assert.deepEqual(node, all.find(entry => entry.id === node.id));
            }
            assert.equal(res.body.coverImage, res.body.media[2].previewURL);
        });

        it('stores an empty or null description as null', async () => {
            assert.equal((await post(token, { description: '' }).expect(201)).body.description, null);
            assert.equal((await post(token, { description: null }).expect(201)).body.description, null);
        });

        it('lists the caller\'s collections in creation order, with mediaIDs and mediaCount instead of media', async () => {
            const { token: own } = await newUser();
            const order = ids('checker-b.jpg', 'scene-a-small.png');
            const one = await post(own, { name: 'One', media: order, coverMediaID: order[1] }).expect(201);
            const two = await post(own, { name: 'Two' }).expect(201);
            const listed = await list(own);
            assert.deepEqual(listed.map(item => item.id), [one.body.id, two.body.id]);
            for (const item of listed) {
                assert.deepEqual(Object.keys(item).sort(), SUMMARY_KEYS);
                assert.ok(!('thumbnails' in item));
            }
            assert.deepEqual(listed[0].mediaIDs, order);
            assert.equal(listed[0].mediaCount, 2);
            assert.equal(listed[0].coverMediaID, order[1]);
            assert.equal(listed[0].coverImage, one.body.coverImage);
            assert.match(listed[0].coverImage, THUMBNAIL_URL);
            assert.deepEqual(listed[1].mediaIDs, []);
            assert.equal(listed[1].coverImage, null);
        });

        it('lists only the caller\'s own collections, including the caller\'s private ones and not others\' public ones', async () => {
            const alice = await newUser();
            const bob = await newUser();
            const mine = await post(alice.token, { name: 'Mine', isPublic: false }).expect(201);
            await post(bob.token, { name: 'Bobs public', isPublic: true }).expect(201);
            assert.deepEqual((await list(alice.token)).map(item => item.id), [mine.body.id]);
        });

        it('answers 400 for bad bodies, naming the problem, and creates nothing', async () => {
            const { token: own } = await newUser();
            const [a, b] = ids('checker-b.jpg', 'scene-a-small.png');
            const bad: [string, unknown, RegExp][] = [
                ['unknown media id', { media: [a, 99999] }, /99999/],
                ['media id 0', { media: [0] }, /media/],
                ['string media id', { media: ['1'] }, /media/],
                ['fractional media id', { media: [1.5] }, /media/],
                ['media not an array', { media: a }, /media/],
                ['repeated media id', { media: [a, b, a] }, /more than once/],
                ['cover not in list', { media: [a], coverMediaID: b }, /coverMediaID/],
                ['cover with no media', { coverMediaID: a }, /coverMediaID/],
                ['cover not a number', { media: [a], coverMediaID: String(a) }, /coverMediaID/],
                ['unknown body key', { name: 'x', colour: 'red' }, /colour/],
                ['empty name', { name: '' }, /name/],
                ['blank name', { name: '   ' }, /name/],
                ['numeric name', { name: 5 }, /name/],
                ['null name', { name: null }, /name/],
                ['129 character name', { name: 'x'.repeat(129) }, /name/],
                ['name with a control character', { name: 'a\u0000b' }, /name/],
                ['tags not an array', { tags: 'claude' }, /tags/],
                ['non-string tag', { tags: ['ok', 5] }, /tags/],
                ['65 character tag', { tags: ['x'.repeat(65)] }, /tag/i],
                ['tag with a control character', { tags: ['a\nb'] }, /tag/i],
                ['21 tags', { tags: Array.from({ length: 21 }, (_, i) => `t${i}`) }, /tags/],
                ['description not a string', { description: 5 }, /description/],
                ['2001 character description', { description: 'x'.repeat(2001) }, /description/],
                ['isPublic not a boolean', { isPublic: 'yes' }, /isPublic/],
                ['body an array', [], /request body/],
                ['body a string', 'name', /./],
            ];
            for (const [label, body, message] of bad) {
                const res = await post(own).set('Content-Type', 'application/json').send(JSON.stringify(body)).expect(400).expect('Content-Type', /json/);
                assert.match(res.body.error, message, label);
            }
            await get('/collection', own).expect(200, []);
            assert.equal((await db.get('SELECT COUNT(*) AS n FROM Collections_Media WHERE collectionID NOT IN (SELECT id FROM Collections)')).n, 0);
        });

        it('answers 400 for malformed JSON', async () => {
            await post(token).set('Content-Type', 'application/json').send('{"name":').expect(400);
        });

        it('accepts the boundaries: a 128 character name, 20 tags of 64 characters, a 2000 character description', async () => {
            const tags = Array.from({ length: 20 }, (_, i) => String(i).padStart(2, '0') + 'x'.repeat(62));
            const res = await post(token, { name: '😀'.repeat(128), tags, description: 'd'.repeat(2000) }).expect(201);
            assert.equal([...res.body.name].length, 128);
            assert.deepEqual(res.body.tags, tags);
            assert.equal(res.body.description.length, 2000);
        });

        it('accepts a collection that contains unmounted media', async () => {
            const { token: own } = await newUser();
            const unmounted = await db.run("INSERT INTO Media (type, isMounted, imageHash, sourceID) VALUES ('Local', 0, 'gone-for-create', NULL)");
            const res = await post(own, { media: [unmounted.lastID], coverMediaID: unmounted.lastID }).expect(201);
            assert.equal(res.body.mediaCount, 1);
            assert.equal(res.body.coverImage, null);
        });
    });

    describe('GET /collection/:id', () => {
        let token: string;
        before(async () => { ({ token } = await newUser()); });

        it('answers 404 for a collection that doesn\'t exist', async () => {
            const res = await get('/collection/99999', token).expect(404).expect('Content-Type', /json/);
            assert.equal(typeof res.body.error, 'string');
        });

        it('answers 400 for an id that isn\'t a positive integer', async () => {
            for (const id of ['abc', '0', '-1', '1.5', '01', '1e3', '%20']) {
                await get(`/collection/${id}`, token).expect(400);
            }
            await put('/collection/abc', token, { name: 'x' }).expect(400);
            await del('/collection/abc', token).expect(400);
        });

        it('returns the media in collection order, not id order', async () => {
            const order = ids('1337.jpg', 'checker-b.jpg', 'Roxanne.webp', 'scene-a-small.png');
            const created = await post(token, { media: order }).expect(201);
            const res = await get(`/collection/${created.body.id}`, token).expect(200);
            assert.deepEqual(res.body.media.map(node => node.id), order);
            assert.deepEqual(res.body, created.body);
            assert.ok(!('thumbnails' in res.body));
        });

        it('returns unmounted media in the unmounted shape, and a null coverImage when the cover is unmounted', async () => {
            const mountedID = mediaIDs['checker-b.jpg'];
            const goneID = mediaIDs['amberlyn.jpg'];
            const created = await post(token, { media: [mountedID, goneID], coverMediaID: goneID }).expect(201);
            assert.match(created.body.media[1].previewURL, THUMBNAIL_URL);
            // the file goes away: its Media row stays, unmounted
            await db.run('UPDATE Media SET isMounted = 0 WHERE id = ?', [goneID]);
            try {
                for (const body of [
                    (await get(`/collection/${created.body.id}`, token).expect(200)).body,
                    (await put(`/collection/${created.body.id}`, token, { name: 'Still here' }).expect(200)).body,
                ]) {
                    assert.deepEqual(body.media.map(node => node.id), [mountedID, goneID]);
                    assert.equal(body.mediaCount, 2);
                    assert.deepEqual(body.media[1], {
                        id: goneID, name: null, width: null, height: null, extension: null, isVideo: null, source: null,
                        tags: body.media[1].tags, imageURL: null, imageHash: body.media[1].imageHash, previewURL: null, fileSource: null,
                    });
                    assert.match(body.media[0].previewURL, THUMBNAIL_URL);
                    assert.equal(body.coverMediaID, goneID);
                    assert.equal(body.coverImage, null);
                }
                const listed = (await list(token)).find(item => item.id === created.body.id);
                assert.deepEqual(listed.mediaIDs, [mountedID, goneID]);
                assert.equal(listed.coverImage, null);
                // thumbnails skip the unmounted media
                const withThumbnails = await get('/collection?thumbnails=true', token).expect(200);
                const thumbnails = withThumbnails.body.find(item => item.id === created.body.id).thumbnails;
                assert.deepEqual(thumbnails, [created.body.media[0].previewURL]);
            } finally {
                await db.run('UPDATE Media SET isMounted = 1 WHERE id = ?', [goneID]);
            }
        });
    });

    describe('visibility', () => {
        let owner: { username: string, displayName: string, token: string };
        let other: { username: string, displayName: string, token: string };
        let privateID: number, publicID: number;
        before(async () => {
            owner = await newUser();
            other = await newUser();
            privateID = (await post(owner.token, { name: 'Private', media: ids('checker-b.jpg'), isPublic: false }).expect(201)).body.id;
            publicID = (await post(owner.token, { name: 'Public', media: ids('checker-b.jpg'), isPublic: true }).expect(201)).body.id;
        });

        it('lets the owner read, change and delete their own private collection', async () => {
            const own = await post(owner.token, { name: 'Own private' }).expect(201);
            await get(`/collection/${own.body.id}`, owner.token).expect(200);
            await put(`/collection/${own.body.id}`, owner.token, { name: 'Renamed' }).expect(200);
            await del(`/collection/${own.body.id}`, owner.token).expect(204);
        });

        it('answers 404 to another user for GET, PUT and DELETE of a private collection, as for a missing one', async () => {
            const missing = (await get('/collection/99999', other.token).expect(404)).body;
            const got = (await get(`/collection/${privateID}`, other.token).expect(404)).body;
            assert.equal(got.error.replace(String(privateID), 'N'), missing.error.replace('99999', 'N'));
            await put(`/collection/${privateID}`, other.token, { name: 'Hijacked' }).expect(404);
            await del(`/collection/${privateID}`, other.token).expect(404);
            const still = (await get(`/collection/${privateID}`, owner.token).expect(200)).body;
            assert.equal(still.name, 'Private');
        });

        it('shows another user\'s public collection on GET, with its media and owner', async () => {
            const res = await get(`/collection/${publicID}`, other.token).expect(200);
            assert.equal(res.body.name, 'Public');
            assert.equal(res.body.isPublic, true);
            assert.deepEqual(res.body.owner, { username: owner.username, displayName: owner.displayName });
            assert.deepEqual(res.body.media.map(node => node.id), ids('checker-b.jpg'));
            // ... with ?thumbnails=true too
            const withThumbnails = await get(`/collection/${publicID}?thumbnails=true`, other.token).expect(200);
            assert.equal(withThumbnails.body.thumbnails.length, 1);
        });

        it('answers 403 to another user for PUT and DELETE of a public collection, and changes nothing', async () => {
            const put403 = await put(`/collection/${publicID}`, other.token, { name: 'Hijacked' }).expect(403);
            assert.equal(typeof put403.body.error, 'string');
            await put(`/collection/${publicID}`, other.token, { isPublic: false }).expect(403);
            await del(`/collection/${publicID}`, other.token).expect(403);
            const still = (await get(`/collection/${publicID}`, owner.token).expect(200)).body;
            assert.equal(still.name, 'Public');
            assert.equal(still.isPublic, true);
            assert.equal(still.mediaCount, 1);
        });

        it('doesn\'t list another user\'s public collection in GET /collection', async () => {
            assert.ok(!(await list(other.token)).some(item => item.id === publicID));
        });

        it('checks visibility before the body: another user\'s private collection is 404 even for an invalid PUT', async () => {
            await put(`/collection/${privateID}`, other.token, { media: [99999] }).expect(404);
        });

        it('turns a private collection into one other users can read when isPublic is set, and back', async () => {
            const created = await post(owner.token, { name: 'Toggle' }).expect(201);
            await get(`/collection/${created.body.id}`, other.token).expect(404);
            await put(`/collection/${created.body.id}`, owner.token, { isPublic: true }).expect(200);
            await get(`/collection/${created.body.id}`, other.token).expect(200);
            await put(`/collection/${created.body.id}`, owner.token, { isPublic: false }).expect(200);
            await get(`/collection/${created.body.id}`, other.token).expect(404);
        });
    });

    describe('PUT /collection/:id', () => {
        let token: string;
        const [a, b, c, d] = ['checker-b.jpg', 'scene-a-small.png', 'gradient-c.jpeg', 'Roxanne.webp'];
        let id: number, original;
        before(async () => { ({ token } = await newUser()); });
        beforeEach(async () => {
            original = (await post(token, {
                name: 'Original', description: 'Described', tags: ['one', 'two'], isPublic: true,
                media: ids(a, b, c), coverMediaID: mediaIDs[b],
            }).expect(201)).body;
            id = original.id;
        });

        it('changes only the fields that are present', async () => {
            const res = await put(`/collection/${id}`, token, { name: '  Renamed  ' }).expect(200);
            const { name, updatedAt, ...rest } = res.body;
            const { name: oldName, updatedAt: oldUpdatedAt, ...oldRest } = original;
            assert.equal(name, 'Renamed');
            assert.deepEqual(rest, oldRest);
            assert.ok(updatedAt > oldUpdatedAt);
            // and the other fields one at a time
            assert.equal((await put(`/collection/${id}`, token, { description: 'New' }).expect(200)).body.description, 'New');
            assert.equal((await put(`/collection/${id}`, token, { description: '' }).expect(200)).body.description, null);
            assert.deepEqual((await put(`/collection/${id}`, token, { tags: ['x', 'X', 'y'] }).expect(200)).body.tags, ['x', 'y']);
            assert.deepEqual((await put(`/collection/${id}`, token, { tags: [] }).expect(200)).body.tags, []);
            const final = (await get(`/collection/${id}`, token).expect(200)).body;
            assert.equal(final.name, 'Renamed');
            assert.equal(final.description, null);
            assert.deepEqual(final.media.map(node => node.id), ids(a, b, c));
            assert.equal(final.coverMediaID, mediaIDs[b]);
            assert.equal(final.isPublic, true);
        });

        it('replaces the media list and reorders it', async () => {
            const reordered = await put(`/collection/${id}`, token, { media: ids(c, a, b) }).expect(200);
            assert.deepEqual(reordered.body.media.map(node => node.id), ids(c, a, b));
            assert.equal(reordered.body.coverMediaID, mediaIDs[b], 'the cover stays when it is still in the list');
            const replaced = await put(`/collection/${id}`, token, { media: ids(d, b) }).expect(200);
            assert.deepEqual(replaced.body.media.map(node => node.id), ids(d, b));
            assert.equal(replaced.body.mediaCount, 2);
            const links = await db.all('SELECT mediaID, position FROM Collections_Media WHERE collectionID = ? ORDER BY position', [id]);
            assert.deepEqual(links, [{ mediaID: mediaIDs[d], position: 0 }, { mediaID: mediaIDs[b], position: 1 }]);
            const emptied = await put(`/collection/${id}`, token, { media: [] }).expect(200);
            assert.deepEqual(emptied.body.media, []);
            assert.equal(emptied.body.mediaCount, 0);
            assert.equal(emptied.body.coverMediaID, null);
        });

        it('clears the cover when the new media list drops it, and keeps it when the list keeps it', async () => {
            const res = await put(`/collection/${id}`, token, { media: ids(a, c) }).expect(200);
            assert.equal(res.body.coverMediaID, null);
            assert.equal(res.body.coverImage, null);
            assert.equal((await get(`/collection/${id}`, token).expect(200)).body.coverMediaID, null);
        });

        it('sets a new cover, in the same request as a media change', async () => {
            const res = await put(`/collection/${id}`, token, { media: ids(d, a), coverMediaID: mediaIDs[d] }).expect(200);
            assert.equal(res.body.coverMediaID, mediaIDs[d]);
            assert.equal(res.body.coverImage, res.body.media[0].previewURL);
        });

        it('removes the cover with coverMediaID: null, leaving the media', async () => {
            const res = await put(`/collection/${id}`, token, { coverMediaID: null }).expect(200);
            assert.equal(res.body.coverMediaID, null);
            assert.equal(res.body.coverImage, null);
            assert.equal(res.body.mediaCount, 3);
        });

        it('answers 400 for a cover that isn\'t in the (new) list, and changes nothing', async () => {
            await put(`/collection/${id}`, token, { coverMediaID: mediaIDs[d] }).expect(400);
            await put(`/collection/${id}`, token, { media: ids(a, b), coverMediaID: mediaIDs[c] }).expect(400);
            await put(`/collection/${id}`, token, { name: 'Nope', media: ids(a), coverMediaID: mediaIDs[b] }).expect(400);
            const after = (await get(`/collection/${id}`, token).expect(200)).body;
            assert.deepEqual(after, original);
        });

        it('toggles isPublic', async () => {
            assert.equal((await put(`/collection/${id}`, token, { isPublic: false }).expect(200)).body.isPublic, false);
            assert.equal((await put(`/collection/${id}`, token, { isPublic: true }).expect(200)).body.isPublic, true);
        });

        it('increases updatedAt on every change, even two in a row, and keeps createdAt', async () => {
            let previous = original.updatedAt;
            for (const body of [{ name: 'A' }, { name: 'B' }, { isPublic: false }]) {
                const res = await put(`/collection/${id}`, token, body).expect(200);
                assert.ok(res.body.updatedAt > previous, `updatedAt ${res.body.updatedAt} > ${previous}`);
                assert.equal(res.body.createdAt, original.createdAt);
                previous = res.body.updatedAt;
            }
        });

        it('answers 400 for an empty body, and for no body', async () => {
            await put(`/collection/${id}`, token, {}).expect(400);
            await put(`/collection/${id}`, token).expect(400);
        });

        it('answers 400 for bad values, and applies none of the fields', async () => {
            const bad: unknown[] = [
                { name: 'Changed', media: [99999] },
                { name: 'Changed', media: [mediaIDs[a], mediaIDs[a]] },
                { name: 'Changed', unknown: 1 },
                { name: '' },
                { name: null },
                { name: 'Changed', tags: 'x' },
                { name: 'Changed', tags: ['x'.repeat(65)] },
                { name: 'Changed', description: 'x'.repeat(2001) },
                { name: 'Changed', isPublic: 1 },
                { name: 'Changed', coverMediaID: 'x' },
                { name: 'Changed', coverMediaID: 0 },
            ];
            for (const body of bad) {
                await put(`/collection/${id}`, token, body).expect(400);
            }
            assert.deepEqual((await get(`/collection/${id}`, token).expect(200)).body, original);
        });

        it('answers 404 for a collection that doesn\'t exist', async () => {
            await put('/collection/99999', token, { name: 'x' }).expect(404);
        });
    });

    describe('PUT /collection/order', () => {
        let token: string;
        let first: number, second: number, third: number;
        before(async () => {
            ({ token } = await newUser());
            first = (await post(token, { name: 'First' }).expect(201)).body.id;
            second = (await post(token, { name: 'Second' }).expect(201)).body.id;
            third = (await post(token, { name: 'Third' }).expect(201)).body.id;
        });
        const orderOf = async () => (await list(token)).map(item => item.id);

        it('lists new collections at the end', async () => {
            assert.deepEqual(await orderOf(), [first, second, third]);
        });

        it('reorders the list, answering 204 with no body, and the order sticks', async () => {
            const res = await put('/collection/order', token, { order: [third, first, second] }).expect(204);
            assert.deepEqual(res.body, {});
            assert.deepEqual(await orderOf(), [third, first, second]);
            // a new collection still goes last
            const fourth = (await post(token, { name: 'Fourth' }).expect(201)).body.id;
            assert.deepEqual(await orderOf(), [third, first, second, fourth]);
            await put('/collection/order', token, { order: [first, second, third, fourth] }).expect(204);
            assert.deepEqual(await orderOf(), [first, second, third, fourth]);
            await del(`/collection/${fourth}`, token).expect(204);
        });

        it('answers 400 for anything that isn\'t a permutation of the caller\'s collections, and changes nothing', async () => {
            const stranger = await newUser();
            const theirs = (await post(stranger.token, { name: 'Theirs', isPublic: true }).expect(201)).body.id;
            const privateOfTheirs = (await post(stranger.token, { name: 'Theirs private' }).expect(201)).body.id;
            const bad: unknown[] = [
                { order: [first, second] },                          // missing one
                { order: [] },                                       // missing all
                { order: [first, second, third, third] },            // repeated
                { order: [first, first, second] },                   // repeated, and a different one missing
                { order: [first, second, third, 99999] },            // unknown
                { order: [first, second, theirs] },                  // another user's public collection
                { order: [first, second, third, theirs] },           // another user's, as an extra
                { order: [first, second, privateOfTheirs] },         // another user's private collection
                { order: [first, second, '3'] },                     // not numbers
                { order: [first, second, 0] },
                { order: 'first,second' },                           // not an array
                { order: null },
                {},                                                  // missing
                { order: [first, second, third], extra: true },      // unknown key
            ];
            for (const body of bad) {
                await put('/collection/order', token, body).expect(400);
            }
            await put('/collection/order', token).expect(400);
            assert.deepEqual(await orderOf(), [first, second, third]);
            assert.deepEqual((await list(stranger.token)).map(item => item.id), [theirs, privateOfTheirs]);
        });

        it('is not read as a collection id', async () => {
            // PUT /collection/order must not reach PUT /:id, which would answer 400 for the id
            await put('/collection/order', token, { order: [first, second, third] }).expect(204);
        });

        it('accepts [] for a user with no collections', async () => {
            const { token: empty } = await newUser();
            await put('/collection/order', empty, { order: [] }).expect(204);
        });

        it('keeps the order after a delete, and accepts the shorter list', async () => {
            await del(`/collection/${second}`, token).expect(204);
            assert.deepEqual(await orderOf(), [first, third]);
            await put('/collection/order', token, { order: [third, first] }).expect(204);
            assert.deepEqual(await orderOf(), [third, first]);
        });
    });

    describe('DELETE /collection/:id', () => {
        let token: string;
        before(async () => { ({ token } = await newUser()); });

        it('answers 204, removes the collection and its media links, and a following GET is 404', async () => {
            const keep = (await post(token, { name: 'Keep', media: ids('checker-b.jpg', 'Roxanne.webp') }).expect(201)).body;
            const doomed = (await post(token, { name: 'Doomed', media: ids('checker-b.jpg', 'gradient-c.jpeg'), coverMediaID: mediaIDs['checker-b.jpg'] }).expect(201)).body;
            assert.equal((await db.get('SELECT COUNT(*) AS n FROM Collections_Media WHERE collectionID = ?', [doomed.id])).n, 2);
            const res = await del(`/collection/${doomed.id}`, token).expect(204);
            assert.deepEqual(res.body, {});
            await get(`/collection/${doomed.id}`, token).expect(404);
            assert.equal((await db.get('SELECT COUNT(*) AS n FROM Collections WHERE id = ?', [doomed.id])).n, 0);
            assert.equal((await db.get('SELECT COUNT(*) AS n FROM Collections_Media WHERE collectionID = ?', [doomed.id])).n, 0);
            // the other collection, and the Media rows, are untouched
            assert.equal((await db.get('SELECT COUNT(*) AS n FROM Collections_Media WHERE collectionID = ?', [keep.id])).n, 2);
            assert.deepEqual((await get(`/collection/${keep.id}`, token).expect(200)).body, keep);
            await get(`/media/${mediaIDs['checker-b.jpg']}`, token).expect(200);
            assert.deepEqual((await list(token)).map(item => item.id), [keep.id]);
        });

        it('answers 404 for a second delete, and for a collection that never existed', async () => {
            const created = (await post(token, {}).expect(201)).body;
            await del(`/collection/${created.id}`, token).expect(204);
            await del(`/collection/${created.id}`, token).expect(404);
            await del('/collection/99999', token).expect(404);
        });
    });

    describe('?thumbnails=true', () => {
        let token: string;
        before(async () => { ({ token } = await newUser()); });

        /* The thumbnail files in a collection: jpg, jpeg, png and webp. */
        const imageNames = ['checker-b.jpg', 'scene-a-small.png', 'gradient-c.jpeg', 'Roxanne.webp', 'exif-rotated.jpg'];

        it('adds up to 3 distinct thumbnail URLs, the cover first, to both GET routes', async () => {
            const media = ids(...imageNames);
            const created = (await post(token, { media, coverMediaID: media[3] }).expect(201)).body;
            const coverPreview = created.media[3].previewURL;
            const previews = new Set(created.media.map(node => node.previewURL));
            for (let i = 0; i < 10; i++) {
                const detail = (await get(`/collection/${created.id}?thumbnails=true`, token).expect(200)).body;
                const summary = (await get('/collection?thumbnails=true', token).expect(200)).body.find(item => item.id === created.id);
                for (const body of [detail, summary]) {
                    assert.equal(body.thumbnails.length, 3);
                    assert.equal(body.thumbnails[0], coverPreview);
                    assert.equal(new Set(body.thumbnails).size, 3);
                    for (const url of body.thumbnails) {
                        assert.match(url, THUMBNAIL_URL);
                        assert.ok(previews.has(url));
                    }
                }
            }
        });

        it('is absent without the parameter, and with thumbnails=false', async () => {
            const created = (await post(token, { media: ids(...imageNames) }).expect(201)).body;
            for (const query of ['', '?thumbnails=false']) {
                assert.ok(!('thumbnails' in (await get(`/collection/${created.id}${query}`, token).expect(200)).body), query);
                for (const item of (await get(`/collection${query}`, token).expect(200)).body) {
                    assert.ok(!('thumbnails' in item), query);
                }
            }
        });

        it('picks different media on different requests when there are more than 3', async () => {
            const created = (await post(token, { media: ids(...imageNames) }).expect(201)).body;
            const seen = new Set<string>();
            for (let i = 0; i < 40; i++) {
                const body = (await get(`/collection/${created.id}?thumbnails=true`, token).expect(200)).body;
                seen.add([...body.thumbnails].sort().join());
            }
            assert.ok(seen.size > 1, 'the random pick varies');
        });

        it('returns every thumbnail there is when there are fewer than 3, and [] for an empty collection', async () => {
            const two = (await post(token, { media: ids('checker-b.jpg', 'Roxanne.webp') }).expect(201)).body;
            const res = (await get(`/collection/${two.id}?thumbnails=true`, token).expect(200)).body;
            assert.deepEqual([...res.thumbnails].sort(), [two.media[0].previewURL, two.media[1].previewURL].sort());
            const empty = (await post(token, {}).expect(201)).body;
            assert.deepEqual((await get(`/collection/${empty.id}?thumbnails=true`, token).expect(200)).body.thumbnails, []);
        });

        it('skips GIFs and videos, whose preview is the full file', async () => {
            const gif = mediaIDs['2148362390_preview_success-small-flip.gif'];
            const video = mediaIDs['RsniFBN.mp4'];
            const onlyFiles = (await post(token, { media: [gif, video], coverMediaID: gif }).expect(201)).body;
            assert.ok(onlyFiles.coverImage, 'a GIF cover still has a coverImage: the file');
            assert.ok(!THUMBNAIL_URL.test(onlyFiles.coverImage));
            assert.deepEqual((await get(`/collection/${onlyFiles.id}?thumbnails=true`, token).expect(200)).body.thumbnails, []);
            const mixed = (await post(token, { media: [gif, mediaIDs['checker-b.jpg'], video], coverMediaID: gif }).expect(201)).body;
            const res = (await get(`/collection/${mixed.id}?thumbnails=true`, token).expect(200)).body;
            assert.deepEqual(res.thumbnails, [mixed.media[1].previewURL]);
        });

        it('answers 400 for any other value or parameter, on both routes', async () => {
            const created = (await post(token, {}).expect(201)).body;
            for (const query of ['?thumbnails=yes', '?thumbnails=', '?thumbnails=1', '?thumbnails=TRUE', '?thumbnails=true&thumbnails=true', '?other=1', '?thumbnails=true&other=1']) {
                await get(`/collection/${created.id}${query}`, token).expect(400);
                await get(`/collection${query}`, token).expect(400);
            }
        });
    });

    describe('the README fixture collections', () => {
        let created: Record<string, any>;
        before(async () => {
            const fixtureTokens = {};
            for (const collection of FIXTURE_COLLECTIONS) {
                fixtureTokens[collection.owner] = tokens[collection.owner];
            }
            created = await createFixtureCollections(app, fixtureTokens);
        });

        it('creates all three, each owned by its user', () => {
            assert.deepEqual(Object.keys(created), FIXTURE_COLLECTIONS.map(collection => collection.name));
            for (const collection of FIXTURE_COLLECTIONS) {
                const owner = FIXTURE_USERS.find(user => user.username === collection.owner);
                assert.deepEqual(created[collection.name].owner, { username: owner.username, displayName: owner.displayName });
            }
        });

        for (const fixture of FIXTURE_COLLECTIONS) {
            it(`reads "${fixture.name}" back as ${fixture.owner}, with its fields, media in order and a thumbnail cover`, async () => {
                const id = created[fixture.name].id;
                const body = (await get(`/collection/${id}`, tokens[fixture.owner]).expect(200)).body;
                assert.equal(body.name, fixture.name);
                assert.equal(body.description, fixture.description);
                assert.deepEqual(body.tags, fixture.tags);
                assert.equal(body.isPublic, false);
                assert.equal(body.mediaCount, fixture.media.length);
                assert.deepEqual(body.media.map(node => node.id), ids(...fixture.media));
                assert.equal(body.coverMediaID, mediaIDs[fixture.cover]);
                assert.match(body.coverImage, THUMBNAIL_URL);
                assert.equal(body.coverImage, body.media.find(node => node.id === body.coverMediaID).previewURL);
                // the media nodes' own names (scene-a.png may be listed as its copy)
                body.media.forEach((node, i) => {
                    const expected = fixture.media[i];
                    assert.ok(node.name === expected || (expected === 'scene-a.png' && node.name === 'scene-a-copy.png'), `${node.name} is ${expected}`);
                });
                const listed = (await list(tokens[fixture.owner])).find(item => item.id === id);
                assert.deepEqual(listed.mediaIDs, body.media.map(node => node.id));
                assert.equal(listed.coverImage, body.coverImage);
            });

            it(`keeps "${fixture.name}" private from the other fixture users`, async () => {
                const id = created[fixture.name].id;
                for (const { username } of FIXTURE_USERS) {
                    if (username !== fixture.owner) {
                        await get(`/collection/${id}`, tokens[username]).expect(404);
                    }
                }
            });
        }

        it('lists each owner\'s collection, and nothing for a fixture user who owns none', async () => {
            for (const fixture of FIXTURE_COLLECTIONS) {
                assert.deepEqual((await list(tokens[fixture.owner])).map(item => item.name), [fixture.name]);
            }
            await get('/collection', tokens['photo_taker91']).expect(200, []);
        });

        it('shares Media rows between collections: 1337.jpg is in two, and deleting one keeps the other', async () => {
            const waifus = created['Waifus!! >_<'];
            const lenny = created['(¬‿¬)'];
            const shared = mediaIDs['1337.jpg'];
            assert.ok(waifus.media.some(node => node.id === shared) && lenny.media.some(node => node.id === shared));
            const copy = (await post(tokens['hopeless_degen'], { name: 'Temp', media: [shared] }).expect(201)).body;
            await del(`/collection/${copy.id}`, tokens['hopeless_degen']).expect(204);
            const body = (await get(`/collection/${lenny.id}`, tokens['lenny_face']).expect(200)).body;
            assert.ok(body.media.some(node => node.id === shared));
        });
    });
});

describe('/collection while the database is starting', () => {
    it('answers 503 on every route until ready', async () => {
        const ready = deferred();
        const { app: startingApp, db } = await createTestApp({ ready: ready.promise });
        try {
            for (const test of [
                request(startingApp).get('/collection'),
                request(startingApp).get('/collection/1'),
                request(startingApp).post('/collection').send({}),
                request(startingApp).put('/collection/1').send({ name: 'x' }),
                request(startingApp).put('/collection/order').send({ order: [] }),
                request(startingApp).delete('/collection/1'),
            ]) {
                await test.expect(503).expect('Retry-After', '5');
            }
            ready.resolve();
            await ready.promise;
            await request(startingApp).get('/collection').expect(200, []);
        } finally {
            await db.close();
        }
    });
});

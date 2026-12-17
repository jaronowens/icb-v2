import * as assert from 'node:assert/strict';
import request from 'supertest';
import { createTestApp, createMultiUserApp, insertTestMedia, deferred, bearer } from '../helpers';

const KEYS = ['chances', 'mediaID', 'picks', 'rating', 'reaction', 'views'];
const untouched = (mediaID: number) => ({ mediaID, rating: null, reaction: null, views: 0, chances: 0, picks: 0 });

/* Asserts a 401 with the Bearer challenge. */
const expectUnauthorized = (test: request.Test) => test.expect(401).expect('WWW-Authenticate', 'Bearer');

describe('/user/media in single-user mode', () => {
    let app, db, media: any[];
    before(async () => {
        ({ app, db } = await createTestApp());
        media = (await request(app).get('/media').expect(200)).body.items;
    });
    after(async () => { await db.close(); });

    it('works without a token, as the default user', async () => {
        const id = media[0].id;
        await request(app).get(`/user/media/${id}`).expect(200, untouched(id));
        const patched = await request(app).patch('/user/media').send([{ mediaID: id, rating: 4, reaction: 'like', inc: { views: 1, picks: 2 } }]).expect(200);
        assert.deepEqual(patched.body, [{ mediaID: id, rating: 4, reaction: 'like', views: 1, chances: 0, picks: 2 }]);
        await request(app).get(`/user/media?ids=${id}`).expect(200, patched.body);
        // the data belongs to the default user
        const row = await db.get('SELECT u.username FROM UserMedia um JOIN Users u ON u.id = um.userID WHERE um.mediaID = ?', [id]);
        assert.equal(row.username, 'default');
    });

    it('ignores a garbage Authorization header', async () => {
        await request(app).get(`/user/media/${media[0].id}`).set('Authorization', 'Bearer not.a.token').expect(200);
    });
});

describe('/user/media in multi-user mode', () => {
    let app, db, tokens: Record<string, string>, media: any[], ids: number[];
    const alice = 'screenshot-lover';
    const bob = 'photo_taker91';
    const get = (path: string, user = alice) => request(app).get(path).set('Authorization', bearer(tokens[user]));
    const patch = (body: unknown, user = alice) => request(app).patch('/user/media').set('Authorization', bearer(tokens[user])).send(body as object);

    before(async () => {
        ({ app, db, tokens, media } = await createMultiUserApp());
        ids = media.map(entry => entry.id);
    });
    after(async () => { await db.close(); });

    describe('without a token', () => {
        it('answers 401 on every route', async () => {
            await expectUnauthorized(request(app).get(`/user/media?ids=${ids[0]}`));
            await expectUnauthorized(request(app).get(`/user/media/${ids[0]}`));
            await expectUnauthorized(request(app).patch('/user/media').send([{ mediaID: ids[0], rating: 1 }]));
        });

        it('answers 401 for an invalid token, and writes nothing', async () => {
            await expectUnauthorized(request(app).patch('/user/media').set('Authorization', 'Bearer nope').send([{ mediaID: ids[0], rating: 1 }]));
            await expectUnauthorized(request(app).get(`/user/media/${ids[0]}`).set('Authorization', 'garbage'));
            assert.equal((await db.get('SELECT COUNT(*) AS n FROM UserMedia')).n, 0);
        });
    });

    describe('GET /user/media/:mediaID', () => {
        it('returns the defaults for a media node the user hasn\'t touched', async () => {
            const res = await get(`/user/media/${ids[0]}`).expect(200);
            assert.deepEqual(res.body, untouched(ids[0]));
            assert.deepEqual(Object.keys(res.body).sort(), KEYS);
        });

        it('404s for a media node that doesn\'t exist, and 400s for a bad id', async () => {
            await get('/user/media/999999').expect(404);
            await get('/user/media/abc').expect(400);
            await get('/user/media/0').expect(400);
            await get('/user/media/1.5').expect(400);
        });

        it('is not shadowed by /user: GET /user still answers with the profile', async () => {
            const res = await get('/user').expect(200);
            assert.equal(res.body.username, alice);
        });
    });

    describe('PATCH /user/media', () => {
        it('sets and clears rating and reaction, increments views and picks, and returns the rows', async () => {
            const id = ids[1];
            let res = await patch([{ mediaID: id, rating: 3, reaction: 'like', inc: { views: 1, picks: 1 } }]).expect(200);
            assert.deepEqual(res.body, [{ mediaID: id, rating: 3, reaction: 'like', views: 1, chances: 0, picks: 1 }]);
            res = await patch([{ mediaID: id, inc: { views: 4 } }]).expect(200);
            assert.deepEqual(res.body, [{ mediaID: id, rating: 3, reaction: 'like', views: 5, chances: 0, picks: 1 }]);
            res = await patch([{ mediaID: id, reaction: 'dislike', rating: 0 }]).expect(200);
            assert.deepEqual(res.body, [{ mediaID: id, rating: 0, reaction: 'dislike', views: 5, chances: 0, picks: 1 }]);
            res = await patch([{ mediaID: id, rating: null, reaction: null }]).expect(200);
            assert.deepEqual(res.body, [{ mediaID: id, rating: null, reaction: null, views: 5, chances: 0, picks: 1 }]);
            // what was written is what GET reads
            await get(`/user/media/${id}`).expect(200, res.body[0]);
        });

        it('increments chances on its own, returns it from every read, and never sets or lowers it', async () => {
            const id = ids[5];
            const user = 'lenny_face';
            let res = await patch([{ mediaID: id, inc: { chances: 2 } }], user).expect(200);
            assert.deepEqual(res.body, [{ mediaID: id, rating: null, reaction: null, views: 0, chances: 2, picks: 0 }]);
            res = await patch([{ mediaID: id, inc: { views: 1, chances: 1, picks: 1 } }], user).expect(200);
            assert.deepEqual(res.body, [{ mediaID: id, rating: null, reaction: null, views: 1, chances: 3, picks: 1 }]);
            await get(`/user/media/${id}`, user).expect(200, res.body[0]);
            await get(`/user/media?ids=${id}`, user).expect(200, res.body);
            const node = (await get(`/media/${id}?include=user`, user).expect(200)).body;
            assert.deepEqual(node.user, { rating: null, reaction: null, views: 1, chances: 3, picks: 1 });
            for (const change of [{ chances: 5 }, { inc: { chances: 0 } }, { inc: { chances: -1 } }, { inc: { chances: 1.5 } }, { inc: { chances: 10001 } }]) {
                await patch([{ mediaID: id, ...change }], user).expect(400);
            }
            await get(`/user/media/${id}`, user).expect(200, res.body[0]);
        });

        it('answers a batch in batch order', async () => {
            const res = await patch([{ mediaID: ids[4], rating: 1 }, { mediaID: ids[2], rating: 2 }, { mediaID: ids[3], rating: 3 }]).expect(200);
            assert.deepEqual(res.body.map(row => row.mediaID), [ids[4], ids[2], ids[3]]);
        });

        it('accepts an empty batch', async () => {
            await patch([]).expect(200, []);
        });

        it('400s with the bad entries in the message, and saves none of the batch', async () => {
            const id = ids[5];
            const res = await patch([
                { mediaID: id, rating: 5 },
                { mediaID: ids[6], rating: 7 },
                { mediaID: 999999, rating: 1 },
                { mediaID: ids[7], inc: { picks: 0 } },
            ]).expect(400);
            assert.match(res.body.error, /3 invalid entries, nothing was saved/);
            assert.match(res.body.error, /"index":1/);
            assert.match(res.body.error, /"index":2/);
            assert.match(res.body.error, /"index":3/);
            assert.doesNotMatch(res.body.error, /"index":0/);
            await get(`/user/media/${id}`).expect(200, untouched(id));
        });

        it('400s on a duplicate media ID in one batch', async () => {
            const res = await patch([{ mediaID: ids[0], rating: 1 }, { mediaID: ids[0], rating: 2 }]).expect(400);
            assert.match(res.body.error, /more than once/);
        });

        it('400s when the body is not an array, and when the entries have unknown keys', async () => {
            await patch({ mediaID: ids[0], rating: 1 }).expect(400);
            await patch([{ mediaID: ids[0], rating: 1, extra: true }]).expect(400);
            await request(app).patch('/user/media').set('Authorization', bearer(tokens[alice])).expect(400);
            await request(app).patch('/user/media').set('Authorization', bearer(tokens[alice])).set('Content-Type', 'application/json').send('{bad').expect(400);
        });

        it('400s on a batch of 5,001 entries, and accepts 5,000 in one request (the body limit is above 100 KB)', async () => {
            const extra = await insertTestMedia(db, 5000 - ids.length);
            const all = [...ids, ...extra];
            const entries = all.map(mediaID => ({ mediaID, rating: 2, reaction: 'like', inc: { views: 1, picks: 1 } }));
            assert.ok(JSON.stringify(entries).length > 100 * 1024);
            const res = await patch(entries, bob).expect(200);
            assert.equal(res.body.length, 5000);
            const [more] = await insertTestMedia(db, 1);
            await patch([...entries, { mediaID: more, rating: 1 }], bob).expect(400);
        });
    });

    describe('GET /user/media?ids=', () => {
        it('returns every id in the order asked for, defaults included', async () => {
            const user = 'hopeless_degen';
            await patch([{ mediaID: ids[2], rating: 5 }, { mediaID: ids[0], reaction: 'like' }], user).expect(200);
            const asked = [ids[3], ids[0], ids[2], ids[1]];
            const res = await get(`/user/media?ids=${asked.join(',')}`, user).expect(200);
            assert.deepEqual(res.body, [
                untouched(ids[3]),
                { mediaID: ids[0], rating: null, reaction: 'like', views: 0, chances: 0, picks: 0 },
                { mediaID: ids[2], rating: 5, reaction: null, views: 0, chances: 0, picks: 0 },
                untouched(ids[1]),
            ]);
            const reversed = await get(`/user/media?ids=${[...asked].reverse().join(',')}`, user).expect(200);
            assert.deepEqual(reversed.body.map(row => row.mediaID), [...asked].reverse());
        });

        it('400s on a missing, malformed, repeated or unknown id', async () => {
            await get('/user/media').expect(400);
            await get('/user/media?ids=').expect(400);
            await get('/user/media?ids=abc').expect(400);
            await get(`/user/media?ids=${ids[0]},${ids[0]}`).expect(400);
            await get(`/user/media?ids=${ids[0]},,${ids[1]}`).expect(400);
            const missing = await get(`/user/media?ids=${ids[0]},999999`).expect(400);
            assert.match(missing.body.error, /999999/);
            await get(`/user/media?ids=${ids[0]}&ids=${ids[1]}`).expect(400);
        });
    });

    describe('isolation between users', () => {
        it('keeps each user\'s data to themselves', async () => {
            const id = ids[8];
            const first = 'lenny_face';
            const second = 'hopeless_degen';
            await patch([{ mediaID: id, rating: 5, reaction: 'like', inc: { views: 3, picks: 2 } }], first).expect(200);
            await get(`/user/media/${id}`, second).expect(200, untouched(id));
            await get(`/user/media?ids=${id}`, second).expect(200, [untouched(id)]);
            await patch([{ mediaID: id, rating: 1, reaction: 'dislike', inc: { views: 1 } }], second).expect(200);
            await get(`/user/media/${id}`, first).expect(200, { mediaID: id, rating: 5, reaction: 'like', views: 3, chances: 0, picks: 2 });
            await get(`/user/media/${id}`, second).expect(200, { mediaID: id, rating: 1, reaction: 'dislike', views: 1, chances: 0, picks: 0 });
        });
    });

    describe('concurrency', () => {
        it('counts every one of 25 concurrent PATCHes that increment picks, views and chances', async () => {
            const id = ids[9];
            const user = 'screenshot-lover';
            const results = await Promise.all(Array.from({ length: 25 }, () =>
                patch([{ mediaID: id, inc: { picks: 1, views: 2, chances: 3 } }], user)
            ));
            results.forEach(res => assert.equal(res.status, 200));
            await get(`/user/media/${id}`, user).expect(200, { mediaID: id, rating: null, reaction: null, views: 50, chances: 75, picks: 25 });
            // each response saw a distinct running total: no two requests read the same value
            const totals = results.map(res => res.body[0].picks).sort((a, b) => a - b);
            assert.deepEqual(totals, Array.from({ length: 25 }, (_, i) => i + 1));
        });

        it('keeps concurrent PATCHes from two users separate', async () => {
            const id = ids[10];
            await Promise.all([
                ...Array.from({ length: 10 }, () => patch([{ mediaID: id, inc: { picks: 1 } }], 'screenshot-lover')),
                ...Array.from({ length: 6 }, () => patch([{ mediaID: id, inc: { picks: 1 } }], 'hopeless_degen')),
            ]);
            assert.equal((await get(`/user/media/${id}`, 'screenshot-lover').expect(200)).body.picks, 10);
            assert.equal((await get(`/user/media/${id}`, 'hopeless_degen').expect(200)).body.picks, 6);
        });

        it('lets a bad concurrent batch fail without losing the good ones', async () => {
            const id = ids[11];
            const user = 'lenny_face';
            const responses = await Promise.all([
                patch([{ mediaID: id, inc: { picks: 1 } }], user),
                patch([{ mediaID: id, inc: { picks: 0 } }], user),
                patch([{ mediaID: id, inc: { picks: 1 } }], user),
            ]);
            assert.deepEqual(responses.map(res => res.status), [200, 400, 200]);
            assert.equal((await get(`/user/media/${id}`, user).expect(200)).body.picks, 2);
        });
    });
});

describe('/user/media while the database is starting', () => {
    it('answers 503', async () => {
        const ready = deferred();
        const { app, db } = await createTestApp({ ready: ready.promise });
        try {
            await request(app).get('/user/media/1').expect(503);
            await request(app).patch('/user/media').send([]).expect(503);
        } finally {
            ready.resolve();
            await db.close();
        }
    });
});

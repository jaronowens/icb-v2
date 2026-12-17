import * as assert from 'node:assert/strict';
import request from 'supertest';
import { createTestApp, createMultiUserApp, insertTestMedia, deferred, bearer } from '../helpers';

const APP_KEYS = ['appID', 'createdAt', 'enabled', 'settings', 'updatedAt'];

/* Asserts a 401 with the Bearer challenge. */
const expectUnauthorized = (test: request.Test) => test.expect(401).expect('WWW-Authenticate', 'Bearer');

/* A string value that makes the JSON of { x: value } exactly `bytes` long. */
const filler = (bytes: number): string => 'a'.repeat(bytes - Buffer.byteLength(JSON.stringify({ x: '' })));

describe('/user/apps and /apps in single-user mode', () => {
    let app, db, media: any[];
    before(async () => {
        ({ app, db } = await createTestApp());
        media = (await request(app).get('/media').expect(200)).body.items;
    });
    after(async () => { await db.close(); });

    it('works without a token, as the default user', async () => {
        await request(app).get('/user/apps').expect(200, []);
        const installed = await request(app).put('/user/apps/session').send({ settings: { a: 1 } }).expect(201);
        assert.equal(installed.body.appID, 'session');
        await request(app).patch('/apps/session/media').send([{ mediaID: media[0].id, set: { n: 1 } }]).expect(200);
        await request(app).put('/apps/session/documents/notes').send({ text: 'hi' }).expect(201);
        await request(app).get('/apps/session/documents/notes').expect(200);
        await request(app).get(`/apps/session/media?ids=${media[0].id}`).expect(200, { [media[0].id]: { n: 1 } });
        const owner = await db.get('SELECT u.username FROM AppMediaData d JOIN Users u ON u.id = d.userID');
        assert.equal(owner.username, 'default');
    });
});

describe('/user/apps and /apps in multi-user mode', () => {
    let app, db, tokens: Record<string, string>, media: any[], ids: number[];
    const U1 = 'screenshot-lover';
    const U2 = 'photo_taker91';
    const U3 = 'hopeless_degen';
    const U4 = 'lenny_face';

    const call = (method: 'get' | 'put' | 'patch' | 'delete' | 'post', path: string, user: string, body?: unknown) => {
        const test = request(app)[method](path).set('Authorization', bearer(tokens[user]));
        if (body === undefined) {
            return test;
        }
        // a bare string, number or boolean body has to be sent as JSON text
        return typeof body === 'object' && body !== null ? test.send(body) : test.set('Content-Type', 'application/json').send(JSON.stringify(body));
    };
    const get = (path: string, user: string) => call('get', path, user);
    const put = (path: string, user: string, body?: unknown) => call('put', path, user, body);
    const patch = (path: string, user: string, body: unknown) => call('patch', path, user, body);
    const del = (path: string, user: string) => call('delete', path, user);
    const appIDs = async (user: string) => (await get('/user/apps', user).expect(200)).body.map(item => item.appID);

    before(async () => {
        ({ app, db, tokens, media } = await createMultiUserApp());
        ids = media.map(entry => entry.id);
    });
    after(async () => { await db.close(); });

    describe('without a token', () => {
        it('answers 401 on every route', async () => {
            const id = ids[0];
            await expectUnauthorized(request(app).get('/user/apps'));
            await expectUnauthorized(request(app).put('/user/apps/order').send({ order: [] }));
            await expectUnauthorized(request(app).put('/user/apps/session').send({}));
            await expectUnauthorized(request(app).delete('/user/apps/session'));
            await expectUnauthorized(request(app).delete('/user/apps/session?purge=true'));
            await expectUnauthorized(request(app).get('/apps/session/media'));
            await expectUnauthorized(request(app).get(`/apps/session/media?ids=${id}`));
            await expectUnauthorized(request(app).get(`/apps/session/media/${id}`));
            await expectUnauthorized(request(app).patch('/apps/session/media').send([{ mediaID: id, set: { a: 1 } }]));
            await expectUnauthorized(request(app).get('/apps/session/documents'));
            await expectUnauthorized(request(app).get('/apps/session/documents/a/b'));
            await expectUnauthorized(request(app).put('/apps/session/documents/a/b').send({ a: 1 }));
            await expectUnauthorized(request(app).delete('/apps/session/documents/a/b'));
        });

        it('answers 401 for an invalid token, and writes nothing', async () => {
            await expectUnauthorized(request(app).put('/user/apps/session').set('Authorization', 'Bearer nope').send({}));
            await expectUnauthorized(request(app).patch('/apps/session/media').set('Authorization', 'garbage').send([]));
            for (const table of ['UserApps', 'AppMediaData', 'AppDocuments']) {
                assert.equal((await db.get(`SELECT COUNT(*) AS n FROM ${table}`)).n, 0, table);
            }
        });
    });

    describe('installing apps', () => {
        const user = U1;

        it('installs a new app: 201, a Location header, enabled, empty settings', async () => {
            const res = await put('/user/apps/session', user, {}).expect(201).expect('Location', '/user/apps/session');
            assert.deepEqual(Object.keys(res.body).sort(), APP_KEYS);
            assert.equal(res.body.appID, 'session');
            assert.equal(res.body.enabled, true);
            assert.deepEqual(res.body.settings, {});
            assert.equal(typeof res.body.createdAt, 'number');
        });

        it('lists the apps in install order', async () => {
            await put('/user/apps/trueskill', user, { settings: { k: 1 }, enabled: false }).expect(201);
            await put('/user/apps/blurbs', user, {}).expect(201);
            const list = (await get('/user/apps', user).expect(200)).body;
            assert.deepEqual(list.map(item => item.appID), ['session', 'trueskill', 'blurbs']);
            assert.deepEqual(list[1].settings, { k: 1 });
            assert.equal(list[1].enabled, false);
        });

        it('updates with 200: settings are replaced whole and enabled is kept unless given', async () => {
            const first = (await get('/user/apps', user).expect(200)).body.find(item => item.appID === 'trueskill');
            const res = await put('/user/apps/trueskill', user, { settings: { other: true } }).expect(200);
            assert.deepEqual(res.body.settings, { other: true });
            assert.equal(res.body.enabled, false);
            assert.equal(res.body.createdAt, first.createdAt);
            assert.ok(res.body.updatedAt > first.updatedAt);
            const enabled = await put('/user/apps/trueskill', user, { enabled: true }).expect(200);
            assert.equal(enabled.body.enabled, true);
            assert.deepEqual(enabled.body.settings, { other: true });
            assert.deepEqual(await appIDs(user), ['session', 'trueskill', 'blurbs']);
        });

        it('400s on a bad app ID, including the reserved ones', async () => {
            for (const bad of ['Session', 'a_b', 'core', 'user', 'x'.repeat(33)]) {
                await put(`/user/apps/${bad}`, user, {}).expect(400);
            }
            // "order" is the reorder route, so it can't be installed
            await put('/user/apps/order', user, {}).expect(400);
        });

        it('400s on a bad body', async () => {
            await put('/user/apps/session', user, { enabled: 'yes' }).expect(400);
            await put('/user/apps/session', user, { settings: [1] }).expect(400);
            await put('/user/apps/session', user, { settings: 'x' }).expect(400);
            await put('/user/apps/session', user, { settings: { $op: 1 } }).expect(400);
            await put('/user/apps/session', user, { other: 1 }).expect(400);
            await put('/user/apps/session', user, [1]).expect(400);
            await request(app).put('/user/apps/session').set('Authorization', bearer(tokens[user])).expect(400);
        });

        it('413s on settings over 64 KiB, and accepts exactly 64 KiB', async () => {
            await put('/user/apps/big', user, { settings: { x: filler(64 * 1024) } }).expect(201);
            await put('/user/apps/big', user, { settings: { x: filler(64 * 1024 + 1) } }).expect(413);
            await del('/user/apps/big', user).expect(204);
        });
    });

    describe('reordering apps', () => {
        const user = U2;
        before(async () => {
            for (const id of ['a', 'b', 'c']) {
                await put(`/user/apps/${id}`, user, {}).expect(201);
            }
        });

        it('applies a permutation with 204', async () => {
            await put('/user/apps/order', user, { order: ['c', 'a', 'b'] }).expect(204);
            assert.deepEqual(await appIDs(user), ['c', 'a', 'b']);
        });

        it('400s on anything but a full permutation of the installed apps', async () => {
            for (const order of [['a', 'b'], ['a', 'b', 'c', 'd'], ['a', 'a', 'b'], 'abc', [1, 2, 3]]) {
                await put('/user/apps/order', user, { order }).expect(400);
            }
            await put('/user/apps/order', user, {}).expect(400);
            await put('/user/apps/order', user, { order: ['a', 'b', 'c'], more: 1 }).expect(400);
            assert.deepEqual(await appIDs(user), ['c', 'a', 'b']);
        });

        it('does not take another user\'s apps', async () => {
            await put('/user/apps/theirs', U1, {}).expect(201);
            await put('/user/apps/order', user, { order: ['a', 'b', 'c', 'theirs'] }).expect(400);
            await put('/user/apps/order', user, { order: ['a', 'b', 'theirs'] }).expect(400);
            assert.deepEqual(await appIDs(user), ['c', 'a', 'b']);
        });

        it('keeps the order after an update, and puts a reinstall at the end', async () => {
            await put('/user/apps/a', user, { enabled: false }).expect(200);
            assert.deepEqual(await appIDs(user), ['c', 'a', 'b']);
            await del('/user/apps/c', user).expect(204);
            await put('/user/apps/c', user, {}).expect(201);
            assert.deepEqual(await appIDs(user), ['a', 'b', 'c']);
        });

        it('is the route "order", not an app', async () => {
            await del('/user/apps/order', user).expect(400);
            await get('/user/apps/order', user).expect(404);
        });
    });

    describe('uninstalling and purging', () => {
        const user = U3;
        const mediaID = () => ids[1];
        before(async () => {
            await put('/user/apps/session', user, {}).expect(201);
            await patch('/apps/session/media', user, [{ mediaID: mediaID(), set: { viewed: 2 } }]).expect(200);
            await put('/apps/session/documents/saves/one', user, { slot: 1 }).expect(201);
            // another user's data for the same app must survive everything here
            await put('/user/apps/session', U4, {}).expect(201);
            await patch('/apps/session/media', U4, [{ mediaID: mediaID(), set: { viewed: 50 } }]).expect(200);
            await put('/apps/session/documents/saves/one', U4, { slot: 'u4' }).expect(201);
        });

        it('404s for an app that isn\'t installed, and for a bad purge value', async () => {
            await del('/user/apps/never', user).expect(404);
            await del('/user/apps/session?purge=maybe', user).expect(400);
            await del('/user/apps/session?other=1', user).expect(400);
            await del('/user/apps/session?purge=true&purge=true', user).expect(400);
            await del('/user/apps/Bad', user).expect(400);
        });

        it('keeps the data when uninstalled, and it is there again after reinstalling', async () => {
            await del('/user/apps/session', user).expect(204);
            assert.deepEqual(await appIDs(user), []);
            await del('/user/apps/session', user).expect(404);
            await get(`/apps/session/media/${mediaID()}`, user).expect(200, { viewed: 2 });
            await get('/apps/session/documents/saves/one', user).expect(200);
            // data can be written for an app that isn't installed
            await patch('/apps/session/media', user, [{ mediaID: mediaID(), inc: { viewed: 1 } }]).expect(200);
            await put('/user/apps/session', user, {}).expect(201);
            await get(`/apps/session/media/${mediaID()}`, user).expect(200, { viewed: 3 });
            await get('/apps/session/documents/saves/one', user).expect(200);
        });

        it('purge removes the data and documents, for this user only', async () => {
            await del('/user/apps/session?purge=true', user).expect(204);
            assert.deepEqual(await appIDs(user), []);
            await get(`/apps/session/media/${mediaID()}`, user).expect(200, {});
            await get('/apps/session/documents/saves/one', user).expect(404);
            assert.deepEqual((await get('/apps/session/documents', user).expect(200)).body, []);
            assert.deepEqual((await get('/apps/session/media', user).expect(200)).body, { items: {}, next: null });
            await get(`/apps/session/media/${mediaID()}`, U4).expect(200, { viewed: 50 });
            assert.equal((await get('/apps/session/documents/saves/one', U4).expect(200)).body.data.slot, 'u4');
            assert.deepEqual(await appIDs(U4), ['session']);
        });

        it('purge succeeds with 204 for an app that isn\'t installed, even one with data', async () => {
            await patch('/apps/ghost/media', user, [{ mediaID: mediaID(), set: { boo: true } }]).expect(200);
            await put('/apps/ghost/documents/d', user, 'text').expect(201);
            await del('/user/apps/ghost', user).expect(404);
            await del('/user/apps/ghost?purge=true', user).expect(204);
            await get(`/apps/ghost/media/${mediaID()}`, user).expect(200, {});
            await get('/apps/ghost/documents/d', user).expect(404);
            // and for one that never had anything
            await del('/user/apps/never-existed?purge=true', user).expect(204);
        });

        it('purge leaves the same user\'s other apps alone', async () => {
            await patch('/apps/keeper/media', user, [{ mediaID: mediaID(), set: { k: 1 } }]).expect(200);
            await patch('/apps/other/media', user, [{ mediaID: mediaID(), set: { o: 1 } }]).expect(200);
            await del('/user/apps/other?purge=true', user).expect(204);
            await get(`/apps/keeper/media/${mediaID()}`, user).expect(200, { k: 1 });
            await get(`/apps/other/media/${mediaID()}`, user).expect(200, {});
        });
    });

    describe('PATCH /apps/:appID/media', () => {
        const user = U1;

        it('sets, merges and removes keys, and answers { mediaID: data }', async () => {
            const [a, b] = [ids[2], ids[3]];
            let res = await patch('/apps/patching/media', user, [{ mediaID: a, set: { x: 1, y: 'two', z: [3] } }, { mediaID: b, set: { x: 9 } }]).expect(200);
            assert.deepEqual(res.body, { [a]: { x: 1, y: 'two', z: [3] }, [b]: { x: 9 } });
            res = await patch('/apps/patching/media', user, [{ mediaID: a, set: { y: null, w: { deep: true } } }]).expect(200);
            assert.deepEqual(res.body, { [a]: { x: 1, z: [3], w: { deep: true } } });
            await get(`/apps/patching/media/${a}`, user).expect(200, { x: 1, z: [3], w: { deep: true } });
            await get(`/apps/patching/media/${b}`, user).expect(200, { x: 9 });
        });

        it('increments, treating a missing key as 0, with negative amounts allowed', async () => {
            const id = ids[4];
            await patch('/apps/counter/media', user, [{ mediaID: id, inc: { n: 5 } }]).expect(200, { [id]: { n: 5 } });
            await patch('/apps/counter/media', user, [{ mediaID: id, inc: { n: -7, m: 1 }, set: { label: 'x' } }]).expect(200, { [id]: { n: -2, m: 1, label: 'x' } });
        });

        it('400s on inc for a value that isn\'t a number, and on a key in both set and inc', async () => {
            const id = ids[5];
            await patch('/apps/typed/media', user, [{ mediaID: id, set: { name: 'text' } }]).expect(200);
            const res = await patch('/apps/typed/media', user, [{ mediaID: id, inc: { name: 1 } }]).expect(400);
            assert.match(res.body.error, /isn't a number/);
            await patch('/apps/typed/media', user, [{ mediaID: id, set: { n: 1 }, inc: { n: 1 } }]).expect(400);
            await get(`/apps/typed/media/${id}`, user).expect(200, { name: 'text' });
        });

        it('400s on bad entries with the list in the message, and writes none of the batch', async () => {
            const res = await patch('/apps/bad/media', user, [
                { mediaID: ids[0], set: { a: 1 } },
                { mediaID: ids[1] },
                { mediaID: ids[2], set: { $x: 1 } },
                { mediaID: ids[3], unknown: 1 },
            ]).expect(400);
            assert.match(res.body.error, /"index":1/);
            assert.match(res.body.error, /"index":2/);
            assert.match(res.body.error, /"index":3/);
            assert.doesNotMatch(res.body.error, /"index":0/);
            await get(`/apps/bad/media/${ids[0]}`, user).expect(200, {});
            await patch('/apps/bad/media', user, [{ mediaID: 999999, set: { a: 1 } }]).expect(400);
            await patch('/apps/bad/media', user, [{ mediaID: ids[0], set: { a: 1 } }, { mediaID: ids[0], set: { a: 2 } }]).expect(400);
            await patch('/apps/bad/media', user, { mediaID: ids[0], set: { a: 1 } }).expect(400);
            await request(app).patch('/apps/bad/media').set('Authorization', bearer(tokens[user])).expect(400);
            await patch('/apps/Bad/media', user, []).expect(400);
            await patch('/apps/core/media', user, []).expect(400);
        });

        it('413s when the merged data is over 64 KiB, writing nothing; accepts exactly 64 KiB', async () => {
            const [a, b] = [ids[6], ids[7]];
            await patch('/apps/size/media', user, [{ mediaID: a, set: { x: filler(64 * 1024) } }]).expect(200);
            await patch('/apps/size/media', user, [{ mediaID: b, set: { ok: 1 } }, { mediaID: a, set: { more: 1 } }]).expect(413);
            await get(`/apps/size/media/${b}`, user).expect(200, {});
            await patch('/apps/size/media', user, [{ mediaID: b, set: { x: filler(64 * 1024 + 1) } }]).expect(413);
        });

        it('accepts a batch of 5,000 entries (bigger than the default body limit) and 400s on 5,001', async () => {
            const extra = await insertTestMedia(db, 5001 - ids.length);
            const everyone = [...ids, ...extra];
            const entries = everyone.map(mediaID => ({ mediaID, set: { label: 'a fairly ordinary value', n: 1 }, inc: { count: 1 } }));
            assert.ok(JSON.stringify(entries.slice(0, 5000)).length > 100 * 1024);
            const res = await patch('/apps/bulk/media', user, entries.slice(0, 5000)).expect(200);
            assert.equal(Object.keys(res.body).length, 5000);
            await patch('/apps/bulk/media', user, entries).expect(400);
        });

        it('concurrent PATCHes that inc the same key all count (25 at once)', async () => {
            const id = ids[8];
            const results = await Promise.all(Array.from({ length: 25 }, () => patch('/apps/concurrent/media', user, [{ mediaID: id, inc: { n: 1 } }])));
            results.forEach(res => assert.equal(res.status, 200));
            await get(`/apps/concurrent/media/${id}`, user).expect(200, { n: 25 });
            const seen = results.map(res => res.body[id].n).sort((a, b) => a - b);
            assert.deepEqual(seen, Array.from({ length: 25 }, (_, i) => i + 1));
        });

        it('concurrent set and inc on different keys keep each other\'s changes', async () => {
            const id = ids[9];
            await Promise.all([
                ...Array.from({ length: 10 }, (_, i) => patch('/apps/mixed/media', user, [{ mediaID: id, set: { [`k${i}`]: i } }])),
                ...Array.from({ length: 10 }, () => patch('/apps/mixed/media', user, [{ mediaID: id, inc: { n: 2 } }])),
            ]);
            const data = (await get(`/apps/mixed/media/${id}`, user).expect(200)).body;
            assert.equal(data.n, 20);
            for (let i = 0; i < 10; i++) {
                assert.equal(data[`k${i}`], i);
            }
        });
    });

    describe('GET /apps/:appID/media', () => {
        const user = U2;
        let withData: number[];
        before(async () => {
            withData = [ids[0], ids[2], ids[3], ids[5], ids[6], ids[9], ids[10]];
            await patch('/apps/paged/media', user, withData.map(mediaID => ({ mediaID, set: { id: mediaID } }))).expect(200);
            // data for other apps and users that must never appear
            await patch('/apps/paged-other/media', user, [{ mediaID: ids[1], set: { no: 1 } }]).expect(200);
            await patch('/apps/paged/media', U4, [{ mediaID: ids[4], set: { no: 1 } }]).expect(200);
        });

        it('?ids= returns every id asked, {} where there is no data, keyed by id', async () => {
            const res = await get(`/apps/paged/media?ids=${ids[1]},${ids[0]},${ids[2]}`, user).expect(200);
            assert.deepEqual(res.body, { [ids[0]]: { id: ids[0] }, [ids[1]]: {}, [ids[2]]: { id: ids[2] } });
        });

        it('?ids= 400s on an unknown media, bad lists, and on limit or after beside it', async () => {
            await get(`/apps/paged/media?ids=${ids[0]},999999`, user).expect(400);
            await get('/apps/paged/media?ids=', user).expect(400);
            await get('/apps/paged/media?ids=a', user).expect(400);
            await get(`/apps/paged/media?ids=${ids[0]},${ids[0]}`, user).expect(400);
            await get(`/apps/paged/media?ids=${ids[0]}&limit=5`, user).expect(400);
            await get(`/apps/paged/media?ids=${ids[0]}&after=1`, user).expect(400);
            await get('/apps/paged/media?nope=1', user).expect(400);
        });

        it('pages with no ids, returning every entry exactly once across pages', async () => {
            const seen: string[] = [];
            let after: number | null = 0;
            let pages = 0;
            while (after !== null) {
                const res: any = await get(`/apps/paged/media?limit=3${after ? `&after=${after}` : ''}`, user).expect(200);
                assert.deepEqual(Object.keys(res.body).sort(), ['items', 'next']);
                pages++;
                const keys = Object.keys(res.body.items);
                seen.push(...keys);
                assert.ok(keys.length <= 3);
                if (res.body.next !== null) {
                    assert.equal(keys.length, 3);
                    assert.equal(res.body.next, Number(keys[keys.length - 1]));
                }
                after = res.body.next;
                assert.ok(pages < 10, 'paging ends');
            }
            assert.deepEqual(seen, [...withData].sort((a, b) => a - b).map(String));
            assert.equal(new Set(seen).size, seen.length);
            assert.equal(pages, 3);
        });

        it('pages of different sizes all cover everything once, and the default page covers all', async () => {
            for (const limit of [1, 2, 7, 50]) {
                const seen: string[] = [];
                let after = 0;
                for (;;) {
                    const res = (await get(`/apps/paged/media?limit=${limit}&after=${after}`, user).expect(200)).body;
                    seen.push(...Object.keys(res.items));
                    if (res.next === null) {
                        break;
                    }
                    after = res.next;
                }
                assert.deepEqual(seen, [...withData].sort((a, b) => a - b).map(String), `limit ${limit}`);
            }
            const all = (await get('/apps/paged/media', user).expect(200)).body;
            assert.equal(Object.keys(all.items).length, withData.length);
            assert.equal(all.next, null);
        });

        it('400s on a bad limit or after', async () => {
            for (const qs of ['limit=0', 'limit=5001', 'limit=-1', 'limit=x', 'after=-1', 'after=x', 'limit=1.5', 'limit=1&limit=2']) {
                await get(`/apps/paged/media?${qs}`, user).expect(400);
            }
        });

        it('GET /apps/:appID/media/:mediaID gives the data, {} for none, 404 for an unknown media, 400 for a bad id', async () => {
            await get(`/apps/paged/media/${ids[0]}`, user).expect(200, { id: ids[0] });
            await get(`/apps/paged/media/${ids[1]}`, user).expect(200, {});
            await get('/apps/paged/media/999999', user).expect(404);
            await get('/apps/paged/media/abc', user).expect(400);
            await get(`/apps/Bad/media/${ids[0]}`, user).expect(400);
        });
    });

    describe('documents', () => {
        const user = U1;
        const doc = (key: string) => `/apps/docs/documents/${key}`;

        it('creates with 201 and updates with 200, returning key, data, createdAt and updatedAt', async () => {
            const created = await put(doc('first'), user, { a: 1 }).expect(201);
            assert.deepEqual(Object.keys(created.body).sort(), ['createdAt', 'data', 'key', 'updatedAt']);
            assert.equal(created.body.key, 'first');
            assert.deepEqual(created.body.data, { a: 1 });
            await new Promise(resolve => setTimeout(resolve, 5));
            const updated = await put(doc('first'), user, { a: 2, b: [1] }).expect(200);
            assert.deepEqual(updated.body.data, { a: 2, b: [1] });
            assert.equal(updated.body.createdAt, created.body.createdAt);
            assert.ok(updated.body.updatedAt > created.body.updatedAt);
            const read = await get(doc('first'), user).expect(200);
            assert.deepEqual(read.body, updated.body);
        });

        it('keys can contain "/", and are matched whole', async () => {
            await put(doc('saves/slot-1'), user, 'one').expect(201);
            await put(doc('saves/slot-2/backup.json'), user, 'two').expect(201);
            await put(doc('saves'), user, 'plain').expect(201);
            assert.equal((await get(doc('saves/slot-1'), user).expect(200)).body.data, 'one');
            assert.equal((await get(doc('saves/slot-2/backup.json'), user).expect(200)).body.key, 'saves/slot-2/backup.json');
            assert.equal((await get(doc('saves'), user).expect(200)).body.data, 'plain');
            await get(doc('saves/slot'), user).expect(404);
            await get(doc('saves/slot-2'), user).expect(404);
        });

        it('stores any JSON value: strings, numbers, booleans, null, arrays', async () => {
            for (const [key, value] of Object.entries({ str: 'text', num: 12.5, zero: 0, no: false, nothing: null, list: [1, 'a', null], empty: {} })) {
                await put(doc(`types/${key}`), user, value).expect(201);
                assert.deepEqual((await get(doc(`types/${key}`), user).expect(200)).body.data, value, key);
            }
        });

        it('400s with no body, and 413s over 64 KiB', async () => {
            await request(app).put(doc('empty')).set('Authorization', bearer(tokens[user])).expect(400);
            await put(doc('big'), user, { x: filler(64 * 1024) }).expect(201);
            await put(doc('big'), user, { x: filler(64 * 1024 + 1) }).expect(413);
            await put(doc('bigger'), user, { x: filler(64 * 1024 + 1) }).expect(413);
            await get(doc('bigger'), user).expect(404);
            await put(doc('dollar'), user, { $set: 1 }).expect(400);
        });

        it('400s on a bad key: "..", empty segments, a trailing slash, upper case, characters outside the set', async () => {
            await put('/apps/docs/documents/a/../b', user, 1).expect(400);
            await put('/apps/docs/documents/a/./b', user, 1).expect(400);
            await put('/apps/docs/documents/a//b', user, 1).expect(400);
            await put('/apps/docs/documents/a/', user, 1).expect(400);
            await put('/apps/docs/documents/UPPER', user, 1).expect(400);
            await put('/apps/docs/documents/a%20b', user, 1).expect(400);
            await put(`/apps/docs/documents/${'x'.repeat(129)}`, user, 1).expect(400);
            await get('/apps/docs/documents/a//b', user).expect(400);
            await del('/apps/docs/documents/a/../b', user).expect(400);
            await put(doc('x'.repeat(128)), user, 1).expect(201);
        });

        it('lists keys with updatedAt, sorted, and filters by ?prefix=', async () => {
            const list = (await get('/apps/docs/documents', user).expect(200)).body;
            const keys = list.map(item => item.key);
            assert.deepEqual(keys, [...keys].sort());
            assert.ok(keys.includes('first') && keys.includes('saves/slot-1'));
            list.forEach(item => assert.deepEqual(Object.keys(item).sort(), ['key', 'updatedAt']));
            const saves = (await get('/apps/docs/documents?prefix=saves/', user).expect(200)).body.map(item => item.key);
            assert.deepEqual(saves, ['saves/slot-1', 'saves/slot-2/backup.json']);
            const all = (await get('/apps/docs/documents?prefix=saves', user).expect(200)).body.map(item => item.key);
            assert.deepEqual(all, ['saves', 'saves/slot-1', 'saves/slot-2/backup.json']);
            assert.deepEqual((await get('/apps/docs/documents?prefix=nothing', user).expect(200)).body, []);
            await get('/apps/docs/documents?prefix=A', user).expect(400);
            await get('/apps/docs/documents?other=1', user).expect(400);
            await get('/apps/docs/documents?prefix=a&prefix=b', user).expect(400);
        });

        it('404s for a missing document, and deletes with 204', async () => {
            await get(doc('missing'), user).expect(404);
            await del(doc('missing'), user).expect(404);
            await put(doc('temp'), user, 1).expect(201);
            await del(doc('temp'), user).expect(204);
            await get(doc('temp'), user).expect(404);
            await del(doc('temp'), user).expect(404);
            // a delete of a prefix doesn't remove what is under it
            await del(doc('saves'), user).expect(204);
            await get(doc('saves/slot-1'), user).expect(200);
        });
    });

    describe('isolation between users', () => {
        it('keeps installed apps, media data and documents private to each user', async () => {
            const id = ids[11];
            await put('/user/apps/shared-name', U3, { settings: { owner: 3 } }).expect(201);
            await put('/user/apps/shared-name', U4, { settings: { owner: 4 } }).expect(201);
            await patch('/apps/shared-name/media', U3, [{ mediaID: id, set: { who: 3, n: 1 } }]).expect(200);
            await patch('/apps/shared-name/media', U4, [{ mediaID: id, set: { who: 4 }, inc: { n: 10 } }]).expect(200);
            await put('/apps/shared-name/documents/profile', U3, { name: 'three' }).expect(201);
            await put('/apps/shared-name/documents/profile', U4, { name: 'four' }).expect(201);

            assert.deepEqual((await get('/user/apps', U3).expect(200)).body.find(item => item.appID === 'shared-name').settings, { owner: 3 });
            assert.deepEqual((await get('/user/apps', U4).expect(200)).body.find(item => item.appID === 'shared-name').settings, { owner: 4 });
            await get(`/apps/shared-name/media/${id}`, U3).expect(200, { who: 3, n: 1 });
            await get(`/apps/shared-name/media/${id}`, U4).expect(200, { who: 4, n: 10 });
            assert.equal((await get('/apps/shared-name/documents/profile', U3).expect(200)).body.data.name, 'three');
            assert.equal((await get('/apps/shared-name/documents/profile', U4).expect(200)).body.data.name, 'four');

            // a user with nothing sees nothing
            assert.deepEqual((await get('/user/apps', U2).expect(200)).body.find(item => item.appID === 'shared-name'), undefined);
            await get(`/apps/shared-name/media/${id}`, U2).expect(200, {});
            assert.deepEqual((await get('/apps/shared-name/media', U2).expect(200)).body, { items: {}, next: null });
            await get('/apps/shared-name/documents/profile', U2).expect(404);
            assert.deepEqual((await get('/apps/shared-name/documents', U2).expect(200)).body, []);

            // deleting one user's document or app doesn't touch the other's
            await del('/apps/shared-name/documents/profile', U3).expect(204);
            await del('/user/apps/shared-name?purge=true', U3).expect(204);
            await get(`/apps/shared-name/media/${id}`, U4).expect(200, { who: 4, n: 10 });
            assert.equal((await get('/apps/shared-name/documents/profile', U4).expect(200)).body.data.name, 'four');
        });

        it('shows app data on GET /media only for the caller', async () => {
            const id = ids[12];
            await patch('/apps/flavour/media', U1, [{ mediaID: id, set: { mine: true } }]).expect(200);
            await patch('/apps/flavour/media', U2, [{ mediaID: id, set: { theirs: true } }]).expect(200);
            const entry = (await get('/media?apps=flavour', U1).expect(200)).body.items.find(item => item.id === id);
            assert.deepEqual(entry.apps, { flavour: { mine: true } });
        });
    });

    describe('while the database is starting', () => {
        it('/user/apps and /apps answer 503', async () => {
            const ready = deferred();
            const starting = await createTestApp({ ready: ready.promise });
            try {
                await request(starting.app).get('/user/apps').expect(503);
                await request(starting.app).patch('/apps/session/media').send([]).expect(503);
                await request(starting.app).get('/apps/session/documents').expect(503);
            } finally {
                ready.resolve();
                await starting.db.close();
            }
        });
    });
});

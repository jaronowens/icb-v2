import * as assert from 'node:assert/strict';
import request from 'supertest';
import { createTestApp, createMultiUserApp, tagsQuery, deferred, bearer } from '../helpers';
import { FIXTURE_TAGS } from '../fixtures/tags';

const SEARCH_KEYS = ['createdAt', 'description', 'id', 'name', 'position', 'query', 'updatedAt'];
const HEX = 'ab'.repeat(32);

/* Asserts a 401 with the Bearer challenge. */
const expectUnauthorized = (test: request.Test) => test.expect(401).expect('WWW-Authenticate', 'Bearer');

describe('/search in single-user mode', () => {
    let app, db;
    before(async () => { ({ app, db } = await createTestApp()); });
    after(async () => { await db.close(); });

    it('works without a token, as the default user', async () => {
        await request(app).get('/search').expect(200, []);
        const created = await request(app).post('/search').send({ name: 'Pngs', query: { extension: 'png' } }).expect(201);
        const id = created.body.id;
        await request(app).get(`/search/${id}`).expect(200);
        const media = (await request(app).get(`/search/${id}/media`).expect(200)).body.items;
        assert.deepEqual(media, (await request(app).get('/media?extension=png').expect(200)).body.items);
        assert.ok(media.length > 0);
        await request(app).put(`/search/${id}`).send({ description: 'edited' }).expect(200);
        const second = await request(app).post('/search').send({ name: 'Second', query: {} }).expect(201);
        await request(app).put('/search/order').send({ order: [second.body.id, id] }).expect(204);
        assert.deepEqual((await request(app).get('/search').expect(200)).body.map(item => item.id), [second.body.id, id]);
        await request(app).delete(`/search/${id}`).expect(204);
        await request(app).get(`/search/${id}`).expect(404);
        const owner = await db.get('SELECT u.username FROM SavedSearches s JOIN Users u ON u.id = s.userID');
        assert.equal(owner.username, 'default');
    });
});

describe('/search in multi-user mode', () => {
    let app, db, tokens: Record<string, string>, media: any[];
    const U1 = 'screenshot-lover';
    const U2 = 'photo_taker91';
    const U3 = 'hopeless_degen';
    const U4 = 'lenny_face';

    const call = (method: 'get' | 'put' | 'post' | 'delete' | 'patch', path: string, user: string, body?: unknown) => {
        const test = request(app)[method](path).set('Authorization', bearer(tokens[user]));
        return body === undefined ? test : test.send(body as object);
    };
    const get = (path: string, user: string) => call('get', path, user);
    const post = (user: string, body?: unknown) => call('post', '/search', user, body);
    const put = (path: string, user: string, body?: unknown) => call('put', path, user, body);
    const del = (path: string, user: string) => call('delete', path, user);
    const list = async (user: string) => (await get('/search', user).expect(200)).body;
    const names = async (user: string) => (await list(user)).map(item => item.name);
    const ids = (entries: any[]) => entries.map(entry => entry.id);

    before(async () => {
        ({ app, db, tokens, media } = await createMultiUserApp());
        // tag every fixture, as the owner of the first token
        for (const entry of media) {
            const tags = FIXTURE_TAGS[entry.name];
            if (tags) {
                await put(`/media/${entry.id}?${tagsQuery(tags)}`, U1).expect(200);
            }
        }
        media = (await get('/media', U1).expect(200)).body.items;
    });
    after(async () => { await db.close(); });

    describe('without a token', () => {
        it('answers 401 on every route', async () => {
            await expectUnauthorized(request(app).get('/search'));
            await expectUnauthorized(request(app).put('/search/order').send({ order: [] }));
            await expectUnauthorized(request(app).get('/search/1'));
            await expectUnauthorized(request(app).get('/search/1/media'));
            await expectUnauthorized(request(app).post('/search').send({ name: 'x', query: {} }));
            await expectUnauthorized(request(app).put('/search/1').send({ name: 'x' }));
            await expectUnauthorized(request(app).delete('/search/1'));
        });

        it('answers 401 for an invalid token, and creates nothing', async () => {
            await expectUnauthorized(request(app).post('/search').set('Authorization', 'Bearer nope').send({ name: 'x', query: {} }));
            await expectUnauthorized(request(app).get('/search').set('Authorization', 'garbage'));
            assert.equal((await db.get('SELECT COUNT(*) AS n FROM SavedSearches')).n, 0);
        });
    });

    describe('POST /search', () => {
        it('creates a search: 201, Location, every field, at the end of the list', async () => {
            const res = await post(U1, { name: 'Elves', description: 'pointy ears', query: { tags: ['elf'], sort: 'picks' } })
                .expect(201).expect('Location', /^\/search\/\d+$/);
            assert.deepEqual(Object.keys(res.body).sort(), [...SEARCH_KEYS, 'unknownTags'].sort());
            assert.equal(res.body.name, 'Elves');
            assert.equal(res.body.description, 'pointy ears');
            assert.deepEqual(res.body.query, { tags: ['elf'], sort: 'picks' });
            assert.equal(res.body.position, 0);
            assert.deepEqual(res.body.unknownTags, []);
            assert.equal(typeof res.body.createdAt, 'number');
            assert.equal(res.body.updatedAt, res.body.createdAt);
            assert.equal(res.headers.location, `/search/${res.body.id}`);
            const second = await post(U1, { name: 'Second', query: {} }).expect(201);
            assert.equal(second.body.position, 1);
            assert.equal(second.body.description, null);
            assert.deepEqual(second.body.query, {});
        });

        it('stores the query normalized', async () => {
            const res = await post(U1, {
                name: 'Normalized',
                query: {
                    extension: 'JPEG', hash: HEX.toUpperCase(), tags: ['  Elf ', ['SFW', ' -NSFW'], '-  Broken'], count: '5',
                    rating: '3-3,none', reaction: 'like,none,like', picks: '2-5', isVideo: 'false', name: 'Rox',
                },
            }).expect(201);
            assert.deepEqual(res.body.query, {
                name: 'Rox',
                extension: 'jpg',
                isVideo: 'false',
                hash: HEX,
                tags: ['elf', ['sfw', '-nsfw'], '-broken'],
                count: '5',
                reaction: 'like,none',
                rating: '3,none',
                picks: '2-5',
            });
            // and what is stored is what is read back
            assert.deepEqual((await get(`/search/${res.body.id}`, U1).expect(200)).body.query, res.body.query);
            const row = await db.get('SELECT query FROM SavedSearches WHERE id = ?', [res.body.id]);
            assert.deepEqual(JSON.parse(row.query), res.body.query);
        });

        it('drops an empty tags list', async () => {
            const res = await post(U1, { name: 'No tags', query: { tags: [], name: 'x' } }).expect(201);
            assert.deepEqual(res.body.query, { name: 'x' });
        });

        it('trims the name, and turns an empty description into null', async () => {
            const res = await post(U1, { name: '  Padded  ', description: '   ', query: {} }).expect(201);
            assert.equal(res.body.name, 'Padded');
            assert.equal(res.body.description, null);
            const nullDescription = await post(U1, { name: 'Null description', description: null, query: {} }).expect(201);
            assert.equal(nullDescription.body.description, null);
        });

        it('400s on a bad name or description', async () => {
            await post(U1, { query: {} }).expect(400);
            await post(U1, { name: '', query: {} }).expect(400);
            await post(U1, { name: '   ', query: {} }).expect(400);
            await post(U1, { name: 5, query: {} }).expect(400);
            await post(U1, { name: 'x'.repeat(129), query: {} }).expect(400);
            await post(U1, { name: 'bad\u0007name', query: {} }).expect(400);
            await post(U1, { name: 'ok', description: 5, query: {} }).expect(400);
            await post(U1, { name: 'ok', description: 'x'.repeat(2001), query: {} }).expect(400);
            await post(U1, { name: 'x'.repeat(128), query: {} }).expect(201);
        });

        it('400s on a missing or invalid query, with the reason', async () => {
            await post(U1, { name: 'No query' }).expect(400);
            const cases: [string, unknown, RegExp][] = [
                ['an array', [], /object/],
                ['null', null, /object/],
                ['a string', 'tags', /object/],
                ['include', { include: 'user' }, /include/],
                ['apps', { apps: '*' }, /apps/],
                ['an unknown key', { colour: 'red' }, /colour/],
                ['tags that are not an array', { tags: 'elf' }, /tags/],
                ['tags with a bad item', { tags: [5] }, /tags/],
                ['tags with a double dash', { tags: ['--x'] }, /tags/],
                ['an empty OR group', { tags: [[]] }, /tags/],
                ['a number where a string goes', { count: 5 }, /count/],
                ['an array where a string goes', { rating: ['1'] }, /rating/],
                ['a rating above 5', { rating: '6' }, /rating/],
                ['an unknown reaction', { reaction: 'love' }, /reaction/],
                ['a reversed range', { picks: '5-2' }, /picks/],
                ['an unknown sort', { sort: 'name' }, /sort/],
                ['an unsupported extension', { extension: 'bmp' }, /extension/],
                ['a bad hash', { hash: 'abc' }, /hash/],
                ['an empty string', { name: '' }, /name/],
                ['too many tag terms', { tags: Array.from({ length: 101 }, (_, i) => `t${i}`) }, /tags/],
            ];
            for (const [label, query, message] of cases) {
                const res = await post(U1, { name: `bad ${label}`, query }).expect(400);
                assert.match(res.body.error, message, label);
            }
            assert.equal((await db.get("SELECT COUNT(*) AS n FROM SavedSearches WHERE name LIKE 'bad %'")).n, 0);
        });

        it('400s on unknown fields, and on a body that is not an object', async () => {
            await post(U1, { name: 'x', query: {}, extra: 1 }).expect(400);
            await post(U1, [{ name: 'x', query: {} }]).expect(400);
            await request(app).post('/search').set('Authorization', bearer(tokens[U1])).expect(400);
        });

        it('409s on a name the user already has, ignoring case, and creates nothing', async () => {
            await post(U2, { name: 'Taken', query: {} }).expect(201);
            const before = await names(U2);
            await post(U2, { name: 'Taken', query: {} }).expect(409);
            await post(U2, { name: 'TAKEN', query: {} }).expect(409);
            await post(U2, { name: '  taken ', query: {} }).expect(409);
            assert.deepEqual(await names(U2), before);
        });

        it('lets two users use the same name', async () => {
            await post(U3, { name: 'Shared name', query: {} }).expect(201);
            await post(U4, { name: 'shared NAME', query: {} }).expect(201);
        });

        it('lets only one of two concurrent creates with the same name through', async () => {
            const results = await Promise.all(Array.from({ length: 5 }, () => post(U3, { name: 'Race', query: {} })));
            assert.deepEqual(results.map(res => res.status).sort(), [201, 409, 409, 409, 409]);
        });
    });

    describe('GET /search and GET /search/:id', () => {
        const user = U4;
        const created: any[] = [];
        before(async () => {
            for (const name of ['Alpha', 'beta', 'Gamma']) {
                created.push((await post(user, { name, query: { extension: 'png' } }).expect(201)).body);
            }
        });

        it('lists the user\'s searches in order, without unknownTags', async () => {
            const got = (await list(user)).filter(item => ['Alpha', 'beta', 'Gamma'].includes(item.name));
            assert.deepEqual(got.map(item => item.name), ['Alpha', 'beta', 'Gamma']);
            for (const item of got) {
                assert.deepEqual(Object.keys(item).sort(), SEARCH_KEYS);
            }
        });

        it('reads one search, with unknownTags', async () => {
            const res = await get(`/search/${created[0].id}`, user).expect(200);
            assert.deepEqual(Object.keys(res.body).sort(), [...SEARCH_KEYS, 'unknownTags'].sort());
            assert.equal(res.body.name, 'Alpha');
        });

        it('404s for a missing one, and 400s for a bad id', async () => {
            await get('/search/999999', user).expect(404);
            await get('/search/abc', user).expect(400);
            await get('/search/0', user).expect(400);
            await get('/search/1.5', user).expect(400);
            await get('/search/999999/media', user).expect(404);
        });
    });

    describe('PUT /search/:id', () => {
        const user = U1;
        let id: number;
        before(async () => {
            id = (await post(user, { name: 'To edit', description: 'before', query: { extension: 'png', tags: ['claude'] } }).expect(201)).body.id;
            await post(user, { name: 'Other one', query: {} }).expect(201);
        });

        it('changes only the fields given, and moves updatedAt on', async () => {
            const before = (await get(`/search/${id}`, user).expect(200)).body;
            const res = await put(`/search/${id}`, user, { description: 'after' }).expect(200);
            assert.equal(res.body.description, 'after');
            assert.equal(res.body.name, 'To edit');
            assert.deepEqual(res.body.query, before.query);
            assert.equal(res.body.createdAt, before.createdAt);
            assert.ok(res.body.updatedAt > before.updatedAt);
            assert.ok(Array.isArray(res.body.unknownTags));
            const renamed = await put(`/search/${id}`, user, { name: 'Edited' }).expect(200);
            assert.equal(renamed.body.name, 'Edited');
            assert.equal(renamed.body.description, 'after');
        });

        it('replaces the whole query, normalized', async () => {
            const res = await put(`/search/${id}`, user, { query: { extension: 'jpeg', sort: 'rating' } }).expect(200);
            assert.deepEqual(res.body.query, { extension: 'jpg', sort: 'rating' });
        });

        it('clears the description with null or ""', async () => {
            assert.equal((await put(`/search/${id}`, user, { description: null }).expect(200)).body.description, null);
            await put(`/search/${id}`, user, { description: 'again' }).expect(200);
            assert.equal((await put(`/search/${id}`, user, { description: '' }).expect(200)).body.description, null);
        });

        it('400s on an empty body, unknown fields, and bad values, changing nothing', async () => {
            const before = (await get(`/search/${id}`, user).expect(200)).body;
            await put(`/search/${id}`, user, {}).expect(400);
            await put(`/search/${id}`, user, { other: 1 }).expect(400);
            await put(`/search/${id}`, user, { name: '' }).expect(400);
            await put(`/search/${id}`, user, { query: { include: 'user' } }).expect(400);
            await put(`/search/${id}`, user, { name: 'fine', query: { rating: '9' } }).expect(400);
            await request(app).put(`/search/${id}`).set('Authorization', bearer(tokens[user])).expect(400);
            assert.deepEqual((await get(`/search/${id}`, user).expect(200)).body, before);
        });

        it('409s on another of the user\'s names, ignoring case, but allows the search\'s own name in any case', async () => {
            await put(`/search/${id}`, user, { name: 'other ONE' }).expect(409);
            const own = await put(`/search/${id}`, user, { name: 'EDITED' }).expect(200);
            assert.equal(own.body.name, 'EDITED');
        });

        it('404s for a missing search', async () => {
            await put('/search/999999', user, { name: 'x' }).expect(404);
        });
    });

    describe('PUT /search/order', () => {
        const user = U2;
        let mine: number[];
        before(async () => {
            for (const name of ['One', 'Two', 'Three']) {
                await post(user, { name: `Order ${name}`, query: {} }).expect(201);
            }
            mine = ids(await list(user));
        });

        it('applies a permutation with 204', async () => {
            const reversed = [...mine].reverse();
            await put('/search/order', user, { order: reversed }).expect(204);
            assert.deepEqual(ids(await list(user)), reversed);
            assert.deepEqual((await list(user)).map(item => item.position), reversed.map((_, i) => i));
            mine = reversed;
        });

        it('400s on anything but all of the user\'s searches, each once', async () => {
            await put('/search/order', user, { order: mine.slice(1) }).expect(400);
            await put('/search/order', user, { order: [...mine, mine[0]] }).expect(400);
            await put('/search/order', user, { order: [mine[0], mine[0], ...mine.slice(2)] }).expect(400);
            await put('/search/order', user, { order: [...mine.slice(1), 999999] }).expect(400);
            await put('/search/order', user, { order: 'x' }).expect(400);
            await put('/search/order', user, { order: ['a', 'b', 'c'] }).expect(400);
            await put('/search/order', user, {}).expect(400);
            await put('/search/order', user, { order: mine, extra: 1 }).expect(400);
            assert.deepEqual(ids(await list(user)), mine);
        });

        it('does not accept another user\'s search IDs', async () => {
            const other = (await post(U3, { name: 'Order other', query: {} }).expect(201)).body.id;
            await put('/search/order', user, { order: [...mine, other] }).expect(400);
            await put('/search/order', user, { order: [other, ...mine.slice(1)] }).expect(400);
            assert.deepEqual(ids(await list(user)), mine);
        });

        it('puts a new search at the end of the new order', async () => {
            const added = (await post(user, { name: 'Order added', query: {} }).expect(201)).body;
            assert.deepEqual(ids(await list(user)), [...mine, added.id]);
        });
    });

    describe('DELETE /search/:id', () => {
        it('deletes with 204, then 404s; the others stay', async () => {
            const user = U3;
            const keep = (await post(user, { name: 'Keep me', query: {} }).expect(201)).body.id;
            const gone = (await post(user, { name: 'Delete me', query: {} }).expect(201)).body.id;
            await del(`/search/${gone}`, user).expect(204);
            await get(`/search/${gone}`, user).expect(404);
            await del(`/search/${gone}`, user).expect(404);
            await get(`/search/${keep}`, user).expect(200);
            await del('/search/abc', user).expect(400);
            // the name can be used again
            await post(user, { name: 'Delete me', query: {} }).expect(201);
        });
    });

    describe('isolation between users', () => {
        let mine: number;
        before(async () => {
            mine = (await post(U1, { name: 'Private', description: 'secret', query: { reaction: 'like' } }).expect(201)).body.id;
        });

        it('404s for every route on another user\'s search, and changes nothing', async () => {
            await get(`/search/${mine}`, U2).expect(404);
            await get(`/search/${mine}/media`, U2).expect(404);
            await put(`/search/${mine}`, U2, { name: 'Hijacked' }).expect(404);
            await del(`/search/${mine}`, U2).expect(404);
            const got = (await get(`/search/${mine}`, U1).expect(200)).body;
            assert.equal(got.name, 'Private');
            assert.equal(got.description, 'secret');
        });

        it('keeps another user\'s searches out of the list', async () => {
            assert.ok((await names(U1)).includes('Private'));
            assert.ok(!(await names(U2)).includes('Private'));
            assert.ok(!(await names('lenny_face')).includes('Private'));
        });

        it('runs a search on the caller\'s own user data, not the owner\'s', async () => {
            // the same query text under two users, with different reactions
            const first = media[0].id;
            await call('patch', '/user/media', U1, [{ mediaID: first, reaction: 'like' }]).expect(200);
            const theirs = (await post(U2, { name: 'Likes', query: { reaction: 'like' } }).expect(201)).body.id;
            assert.deepEqual(ids((await get(`/search/${mine}/media`, U1).expect(200)).body.items), [first]);
            assert.deepEqual((await get(`/search/${theirs}/media`, U2).expect(200)).body.items, []);
        });
    });

    describe('GET /search/:id/media', () => {
        const user = U1;
        let search: (query: object, name?: string) => Promise<number>;
        const media_ = (id: number, qs = '', as = user) => get(`/search/${id}/media${qs ? `?${qs}` : ''}`, as).expect(200).then(res => res.body.items);
        const direct = (qs: string, as = user) => get(`/media${qs ? `?${qs}` : ''}`, as).expect(200).then(res => res.body.items);
        let count = 0;

        before(async () => {
            search = async (query, name = `Run ${++count}`) => (await post(user, { name, query }).expect(201)).body.id;
            // user data to filter and sort on
            await call('patch', '/user/media', user, [
                { mediaID: media[0].id, rating: 5, reaction: 'like', inc: { picks: 4, views: 1, chances: 1 } },
                { mediaID: media[1].id, rating: 3, reaction: 'like', inc: { picks: 9, chances: 12 } },
                { mediaID: media[2].id, reaction: 'dislike', inc: { views: 6, chances: 3 } },
            ]).expect(200);
            await call('patch', '/apps/session/media', user, [{ mediaID: media[0].id, set: { seen: true } }]).expect(200);
        });

        it('matches GET /media with the same parameters', async () => {
            const cases: [Record<string, unknown>, string][] = [
                [{}, ''],
                [{ extension: 'png' }, 'extension=png'],
                [{ extension: 'jpeg' }, 'extension=jpg'],
                [{ tags: ['claude'] }, `tags=${encodeURIComponent(JSON.stringify(['claude']))}`],
                [{ tags: [['elf', 'claude'], '-broken'] }, `tags=${encodeURIComponent(JSON.stringify([['elf', 'claude'], '-broken']))}`],
                [{ name: 'scene' }, 'name=scene'],
                [{ isVideo: 'true' }, 'isVideo=true'],
                [{ reaction: 'like' }, 'reaction=like'],
                [{ reaction: 'like,none', rating: 'none,4-' }, 'reaction=like,none&rating=none,4-'],
                [{ picks: '1-' , sort: 'picks' }, 'picks=1-&sort=picks'],
                [{ sort: 'views', count: '2' }, 'sort=views&count=2'],
                [{ sort: 'rating' }, 'sort=rating'],
                [{ chances: '2-', sort: 'chances' }, 'chances=2-&sort=chances'],
                [{ chances: '0,3' }, 'chances=0,3'],
                [{ hash: media[0].imageHash }, `hash=${encodeURIComponent(media[0].imageHash)}`],
            ];
            for (const [query, qs] of cases) {
                const id = await search(query);
                assert.deepEqual(await media_(id), await direct(qs), qs || '(everything)');
            }
        });

        it('returns something for the saved filters, not everything', async () => {
            const id = await search({ reaction: 'like', sort: 'picks' });
            assert.deepEqual(ids(await media_(id)), [media[1].id, media[0].id]);
            const byChances = await search({ chances: '1-', sort: 'chances' });
            assert.deepEqual(ids(await media_(byChances)), [media[1].id, media[2].id, media[0].id]);
        });

        it('lays the request\'s parameters over the saved ones: a key replaces the saved key whole', async () => {
            const id = await search({ extension: 'png', tags: ['claude'], count: '5', reaction: 'like' });
            assert.deepEqual(await media_(id, 'extension=jpg'), await direct(`extension=jpg&tags=${encodeURIComponent(JSON.stringify(['claude']))}&count=5&reaction=like`));
            // tags is replaced as a whole, not merged with the saved tags
            const otherTags = encodeURIComponent(JSON.stringify(['elf']));
            assert.deepEqual(await media_(id, `tags=${otherTags}`), await direct(`extension=png&tags=${otherTags}&count=5&reaction=like`));
            assert.deepEqual(await media_(id, 'count=1'), await direct(`extension=png&tags=${encodeURIComponent(JSON.stringify(['claude']))}&count=1&reaction=like`));
            // an override doesn't change the saved search
            assert.equal((await get(`/search/${id}`, user).expect(200)).body.query.extension, 'png');
        });

        it('takes include and apps from the request', async () => {
            const id = await search({ reaction: 'like' });
            const got = await media_(id, 'include=user&apps=session');
            assert.deepEqual(got, await direct('reaction=like&include=user&apps=session'));
            assert.equal(got[0].user.rating, 5);
            assert.deepEqual(got[0].apps, { session: { seen: true } });
            assert.deepEqual(got[1].apps, { session: {} });
            // without them there is nothing extra
            assert.ok(!('user' in (await media_(id))[0]));
        });

        it('400s on an invalid request parameter, an unknown one, or a repeated one', async () => {
            const id = await search({});
            await get(`/search/${id}/media?rating=9`, user).expect(400);
            await get(`/search/${id}/media?colour=red`, user).expect(400);
            await get(`/search/${id}/media?extension=png&extension=jpg`, user).expect(400);
            await get(`/search/${id}/media?include=nope`, user).expect(400);
            await get(`/search/${id}/media?count=`, user).expect(400);
        });

        it('404s for a saved hash that no mounted media has, like GET /media', async () => {
            const id = await search({ hash: HEX });
            await get(`/media?hash=${HEX}`, user).expect(404);
            await get(`/search/${id}/media`, user).expect(404);
        });
    });

    describe('tags', () => {
        let rename: number, other: number, negated: number, group: number;
        before(async () => {
            // two users' searches use the tag: tags are global, so both must follow a rename
            rename = (await post(U1, { name: 'Tag plain', query: { tags: ['meta:exif', 'claude'] } }).expect(201)).body.id;
            negated = (await post(U1, { name: 'Tag negated', query: { tags: ['-meta:exif'], extension: 'jpg' } }).expect(201)).body.id;
            group = (await post(U2, { name: 'Tag group', query: { tags: [['meta:exif', 'broken'], 'claude'] } }).expect(201)).body.id;
            other = (await post(U2, { name: 'Tag unrelated', query: { tags: ['claude'] } }).expect(201)).body.id;
        });

        it('PUT /tags/:name rewrites the saved searches of every user, without touching updatedAt', async () => {
            const before = {
                rename: (await get(`/search/${rename}`, U1).expect(200)).body,
                group: (await get(`/search/${group}`, U2).expect(200)).body,
            };
            await put('/tags/meta%3Aexif', U1, { name: 'meta:rotated' }).expect(200);
            const renamed = (await get(`/search/${rename}`, U1).expect(200)).body;
            assert.deepEqual(renamed.query, { tags: ['meta:rotated', 'claude'] });
            assert.equal(renamed.updatedAt, before.rename.updatedAt);
            assert.deepEqual((await get(`/search/${negated}`, U1).expect(200)).body.query, { tags: ['-meta:rotated'], extension: 'jpg' });
            const grouped = (await get(`/search/${group}`, U2).expect(200)).body;
            assert.deepEqual(grouped.query, { tags: [['meta:rotated', 'broken'], 'claude'] });
            assert.equal(grouped.updatedAt, before.group.updatedAt);
            assert.deepEqual((await get(`/search/${other}`, U2).expect(200)).body.query, { tags: ['claude'] });
            assert.deepEqual(renamed.unknownTags, []);
        });

        it('a renamed tag still finds its media through the search', async () => {
            const found = await get(`/search/${rename}/media`, U1).expect(200);
            assert.deepEqual(ids(found.body.items), ids((await get(`/media?tags=${encodeURIComponent(JSON.stringify(['meta:rotated', 'claude']))}`, U1).expect(200)).body.items));
            assert.ok(found.body.items.length > 0);
        });

        it('merging a tag into an existing one rewrites and de-duplicates', async () => {
            const merged = (await post(U3, { name: 'Tag merge', query: { tags: ['animated', 'video', ['video', 'animated', '-claude']] } }).expect(201)).body.id;
            await put('/tags/video', U3, { name: 'animated' }).expect(200);
            assert.deepEqual((await get(`/search/${merged}`, U3).expect(200)).body.query, { tags: ['animated', ['animated', '-claude']] });
        });

        it('a rename that fails changes no saved search', async () => {
            const before = (await get(`/search/${other}`, U2).expect(200)).body;
            await put('/tags/does-not-exist', U1, { name: 'whatever' }).expect(404);
            await put('/tags/claude', U1, { name: '-bad' }).expect(400);
            assert.deepEqual((await get(`/search/${other}`, U2).expect(200)).body, before);
        });

        it('DELETE /tags/:name leaves the search alone and lists the tag in unknownTags', async () => {
            const id = (await post(U4, { name: 'Tag unknown', query: { tags: ['potionomics', ['roxanne', '-original'], 'never-existed'], count: '3' } }).expect(201)).body;
            // a tag that never existed is unknown from the start
            assert.deepEqual(id.unknownTags, ['never-existed']);
            await del('/tags/potionomics', U4).expect(204);
            await del('/tags/original', U4).expect(204);
            const after = (await get(`/search/${id.id}`, U4).expect(200)).body;
            assert.deepEqual(after.query, id.query);
            assert.deepEqual([...after.unknownTags].sort(), ['never-existed', 'original', 'potionomics']);
            assert.equal(after.updatedAt, id.updatedAt);
            // the list endpoint doesn't carry it, and running the search still works (it just matches nothing for the missing tag)
            assert.ok(!('unknownTags' in (await list(U4)).find(item => item.id === id.id)));
            assert.deepEqual((await get(`/search/${id.id}/media`, U4).expect(200)).body.items, []);
            // creating the tag again makes it known again
            await call('post', '/tags/potionomics', U4).expect(201);
            assert.deepEqual([...(await get(`/search/${id.id}`, U4).expect(200)).body.unknownTags].sort(), ['never-existed', 'original']);
        });

        it('unknownTags reports each name once, without the negation dash', async () => {
            const res = await post(U4, { name: 'Tag once', query: { tags: ['ghost', '-ghost', ['ghost', 'phantom']] } }).expect(201);
            assert.deepEqual([...res.body.unknownTags].sort(), ['ghost', 'phantom']);
        });
    });

    describe('while the database is starting', () => {
        it('answers 503', async () => {
            const ready = deferred();
            const starting = await createTestApp({ ready: ready.promise });
            try {
                await request(starting.app).get('/search').expect(503);
                await request(starting.app).post('/search').send({ name: 'x', query: {} }).expect(503);
            } finally {
                ready.resolve();
                await starting.db.close();
            }
        });
    });
});

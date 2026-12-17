import * as assert from 'node:assert/strict';
import request from 'supertest';
import { createTestApp, createMultiUserApp, tagFixtures, bearer } from '../helpers';
import { FIXTURE_TAGS } from '../fixtures/tags';

const enc = (value: unknown): string => encodeURIComponent(JSON.stringify(value));

describe('GET /media search', () => {
    let app, db, all: any[];
    before(async () => {
        ({ app, db } = await createTestApp());
        await tagFixtures(app);
        all = (await request(app).get('/media').expect(200)).body.items;
    });
    after(async () => { await db.close(); });

    const search = async (qs: string): Promise<any[]> => (await request(app).get(`/media?${qs}`).expect(200)).body.items;
    const names = (entries: any[]): string[] => entries.map(entry => entry.name);
    const ids = (entries: any[]): number[] => entries.map(entry => entry.id);
    /* ids from the unfiltered list that satisfy a predicate, in the same (id) order. */
    const expected = (predicate: (entry: any) => boolean): number[] => ids(all.filter(predicate));
    const hasTag = (entry: any, tag: string): boolean => entry.tags.includes(tag);
    const namesOf = (idList: number[]): string[] => names(all.filter(entry => idList.includes(entry.id))).sort();

    it('sanity: the fixtures are tagged as in FIXTURE_TAGS', () => {
        for (const entry of all) {
            assert.deepEqual([...entry.tags].sort(), [...FIXTURE_TAGS[entry.name]].sort(), entry.name);
        }
    });

    it('with no parameters returns every mounted node, ordered by id', async () => {
        const body = await search('');
        assert.deepEqual(body, all);
        assert.deepEqual(ids(body), [...ids(body)].sort((a, b) => a - b));
    });

    describe('extension', () => {
        it('returns only png entries, case-insensitively', async () => {
            const want = expected(entry => entry.extension === 'png');
            assert.ok(want.length > 0);
            assert.deepEqual(ids(await search('extension=png')), want);
            assert.deepEqual(ids(await search('extension=PNG')), want);
        });

        it('rejects unsupported extensions', async () => {
            await request(app).get('/media?extension=bmp').expect(400);
            await request(app).get('/media?extension=txt').expect(400);
        });

        it('treats jpg and jpeg as the same, matching both spellings', async () => {
            const want = expected(entry => entry.extension === 'jpg' || entry.extension === 'jpeg');
            const jpg = await search('extension=jpg');
            const jpeg = await search('extension=jpeg');
            assert.deepEqual(ids(jpg), want);
            assert.deepEqual(jpg, jpeg);
            assert.ok(jpg.some(entry => entry.extension === 'jpg'));
            assert.ok(jpg.some(entry => entry.extension === 'jpeg'));
            assert.ok(names(jpg).includes('gradient-c.jpeg'));
            assert.ok(names(jpg).includes('checker-b.jpg'));
            assert.deepEqual(ids(await search('extension=JPEG')), want);
        });
    });

    describe('count', () => {
        it('returns the first n ids of the unfiltered list', async () => {
            assert.deepEqual(ids(await search('count=2')), ids(all).slice(0, 2));
        });

        it('applies after the filters', async () => {
            const elves = expected(entry => hasTag(entry, 'elf'));
            assert.deepEqual(ids(await search(`count=2&tags=${enc(['elf'])}`)), elves.slice(0, 2));
        });

        it('returns everything when count is larger than the result set', async () => {
            assert.deepEqual(await search('count=500'), all);
        });

        it('rejects invalid counts', async () => {
            for (const bad of ['0', '-1', '1.5', '1e3', 'abc', '', '99999999999999999999']) {
                await request(app).get(`/media?count=${bad}`).expect(400);
            }
        });
    });

    describe('isVideo', () => {
        it('true returns only the mp4', async () => {
            assert.deepEqual(names(await search('isVideo=true')), ['RsniFBN.mp4']);
        });

        it('false returns everything else', async () => {
            const body = await search('isVideo=false');
            assert.deepEqual(ids(body), expected(entry => !entry.isVideo));
            assert.ok(!names(body).includes('RsniFBN.mp4'));
        });

        it('rejects other values', async () => {
            await request(app).get('/media?isVideo=yes').expect(400);
        });
    });

    describe('hash', () => {
        let known;
        before(() => { known = all.find(entry => entry.name === 'checker-b.jpg'); });

        it('finds a node by its full hash, with or without the prefix, in any case', async () => {
            const bare: string = known.imageHash;
            assert.match(bare, /^[0-9a-f]{64}$/);
            for (const value of [bare, `sha256:${bare}`, bare.toUpperCase(), `SHA256:${bare.toUpperCase()}`]) {
                assert.deepEqual(ids(await search(`hash=${value}`)), [known.id], value);
            }
        });

        it('404s for a well-formed hash nothing has', async () => {
            await request(app).get(`/media?hash=${'0'.repeat(64)}`).expect(404);
            await request(app).get(`/media?hash=sha256:${'0'.repeat(64)}`).expect(404);
        });

        it('404s for a hash that is only on an unmounted row', async () => {
            const hash = 'ab'.repeat(32);
            await db.run(`INSERT INTO Media (type, isMounted, imageHash, sourceID) VALUES ('Local', 0, ?, NULL)`, [hash]);
            await request(app).get(`/media?hash=${hash}`).expect(404);
        });

        it('400s for malformed hashes', async () => {
            await request(app).get('/media?hash=nothex').expect(400);
            await request(app).get(`/media?hash=${'a'.repeat(63)}`).expect(400);
            await request(app).get(`/media?hash=md5:${'a'.repeat(64)}`).expect(400);
        });

        it('returns [] when the hash exists but another filter rules it out', async () => {
            await request(app).get(`/media?hash=${known.imageHash}&isVideo=true`).expect(200, { total: 0, items: [] });
        });
    });

    describe('name', () => {
        it('matches a case-insensitive substring', async () => {
            assert.deepEqual(names(await search('name=roxa')), ['Roxanne.webp']);
            assert.deepEqual(names(await search('name=ROXA')), ['Roxanne.webp']);
        });

        it('treats % as a literal, not a wildcard', async () => {
            assert.deepEqual(await search('name=%25'), []);
        });

        it('treats _ as a literal, not a wildcard', async () => {
            // expected names come from the data: more than one fixture name has an underscore
            assert.deepEqual(names(await search('name=_')), names(all.filter(entry => entry.name.includes('_'))));
            assert.deepEqual(await search('name=__x'), []);
        });
    });

    describe('tags', () => {
        const byTags = async (tags: unknown) => ids(await search(`tags=${enc(tags)}`));

        it('["elf"] returns the three variants', async () => {
            const got = await byTags(['elf']);
            assert.deepEqual(got, expected(entry => hasTag(entry, 'elf')));
            assert.deepEqual(namesOf(got), ['image-variant-1-resized.jpg', 'image-variant-1.jpg', 'image-variant-2.jpg']);
        });

        it('["elf","-nsfw"] excludes the nsfw variant', async () => {
            const got = await byTags(['elf', '-nsfw']);
            assert.deepEqual(got, expected(entry => hasTag(entry, 'elf') && !hasTag(entry, 'nsfw')));
            assert.deepEqual(namesOf(got), ['image-variant-1-resized.jpg', 'image-variant-1.jpg']);
        });

        it('ANDs a tag with an OR group', async () => {
            const got = await byTags(['animated', ['video', 'series:helltaker']]);
            assert.deepEqual(got, expected(entry => hasTag(entry, 'animated') && (hasTag(entry, 'video') || hasTag(entry, 'series:helltaker'))));
            assert.deepEqual(namesOf(got), ['2148362390_preview_success-small-flip.gif', 'RsniFBN.mp4']);
        });

        it('supports negation inside an OR group', async () => {
            const got = await byTags([['sfw', '-elf']]);
            assert.deepEqual(got, expected(entry => hasTag(entry, 'sfw') || !hasTag(entry, 'elf')));
            assert.ok(!namesOf(got).includes('image-variant-2.jpg'));
            assert.ok(namesOf(got).includes('image-variant-1.jpg'));
        });

        it('["-claude"] returns everything not tagged claude', async () => {
            const got = await byTags(['-claude']);
            assert.deepEqual(got, expected(entry => !hasTag(entry, 'claude')));
            assert.ok(got.length > 0 && got.length < all.length);
        });

        it('a positive term for a missing tag matches nothing', async () => {
            assert.deepEqual(await byTags(['does-not-exist']), []);
        });

        it('a negated term for a missing tag excludes nothing', async () => {
            assert.deepEqual(await byTags(['-does-not-exist']), ids(all));
        });

        it('[] adds no filter', async () => {
            assert.deepEqual(await byTags([]), ids(all));
        });

        it('normalizes tag terms like stored tags', async () => {
            assert.deepEqual(await byTags([' ELF ']), expected(entry => hasTag(entry, 'elf')));
        });

        it('400s for malformed tags', async () => {
            const bad: string[] = [
                'not json', '{"a":1}', '[1]', '[[]]', '[["a",["b"]]]', '["-"]', '["- "]', '["--x"]', '[null]', '"elf"',
                JSON.stringify(Array.from({ length: 101 }, (_, i) => `t${i}`)),
            ];
            for (const value of bad) {
                await request(app).get(`/media?tags=${encodeURIComponent(value)}`).expect(400);
            }
            await request(app).get('/media?tags[]=a').expect(400);
        });

        it('accepts exactly 100 terms', async () => {
            const tags = Array.from({ length: 100 }, (_, i) => `-t${i}`);
            assert.deepEqual(await byTags(tags), ids(all));
        });
    });

    describe('combined and invalid parameters', () => {
        it('requires every filter to match', async () => {
            const got = await search(`tags=${enc(['elf'])}&extension=jpg`);
            assert.deepEqual(ids(got), expected(entry => hasTag(entry, 'elf') && entry.extension === 'jpg'));
            assert.ok(got.length > 0);
            assert.deepEqual(await search(`tags=${enc(['elf'])}&extension=png`), []);
            assert.deepEqual(names(await search(`tags=${enc(['claude'])}&extension=jpeg&name=gradient`)), ['gradient-c.jpeg']);
        });

        it('400s for unknown parameters', async () => {
            await request(app).get('/media?foo=1').expect(400);
            await request(app).get('/media?extention=jpg').expect(400);
        });

        it('400s for repeated or array/object parameters', async () => {
            await request(app).get('/media?extension=png&extension=jpg').expect(400);
            await request(app).get('/media?name[]=x').expect(400);
            await request(app).get('/media?name[a]=x').expect(400);
        });

        it('400s for empty values', async () => {
            await request(app).get('/media?name=').expect(400);
            await request(app).get('/media?extension=').expect(400);
        });
    });
});

/*
 * The user-data filters, sorts and includes, and the token requirement. Two users have rated media; a third has not
 * touched anything. Each user's expected answers are computed from the tables below, so the tests show what the
 * numbers mean.
 */
describe('GET /media with user data', () => {
    let app, db, tokens: Record<string, string>, all: any[], id: number[];
    const A = 'screenshot-lover';
    const B = 'photo_taker91';
    const NONE = 'lenny_face';

    type Data = { rating?: number | null, reaction?: 'like' | 'dislike' | null, views?: number, chances?: number, picks?: number };
    // by position in `all` (id order)
    const dataA: Record<number, Data> = {
        0: { rating: 5, reaction: 'like', picks: 3, views: 10, chances: 4 },
        1: { rating: 4, reaction: 'like', picks: 3, views: 0 },
        2: { rating: 2, reaction: 'dislike', picks: 0, views: 5, chances: 2 },
        3: { rating: 0, reaction: null, picks: 7, views: 1, chances: 9 },
        4: { rating: null, reaction: 'like', picks: 1, views: 0 },
    };
    const dataB: Record<number, Data> = {
        0: { rating: 1, reaction: 'dislike', picks: 1, views: 1 },
        5: { rating: 5, reaction: 'like', picks: 9, views: 20, chances: 3 },
    };
    const valueOf = (table: Record<number, Data>, index: number) => ({
        rating: null, reaction: null, views: 0, chances: 0, picks: 0, ...table[index],
    });

    const as = (user: string) => (qs: string) => request(app).get(`/media${qs ? `?${qs}` : ''}`).set('Authorization', bearer(tokens[user]));
    const search = async (qs: string, user = A): Promise<any[]> => (await as(user)(qs).expect(200)).body.items;
    /* The ids of the entries at these positions of the full list. */
    const at = (...positions: number[]) => positions.map(position => id[position]);
    /* The ids of every entry whose position satisfies the predicate, in id order. */
    const where = (predicate: (position: number) => boolean) => id.filter((_, position) => predicate(position));
    const ids = (entries: any[]) => entries.map(entry => entry.id);

    before(async () => {
        ({ app, db, tokens, media: all } = await createMultiUserApp());
        assert.ok(all.length >= 10, 'enough fixtures');
        id = all.map(entry => entry.id);
        for (const [user, table] of [[A, dataA], [B, dataB]] as [string, Record<number, Data>][]) {
            const body = Object.entries(table).map(([position, data]) => {
                const inc: Record<string, number> = {};
                if (data.views) {
                    inc.views = data.views;
                }
                if (data.picks) {
                    inc.picks = data.picks;
                }
                if (data.chances) {
                    inc.chances = data.chances;
                }
                return { mediaID: id[Number(position)], rating: data.rating, reaction: data.reaction, ...(Object.keys(inc).length > 0 ? { inc } : {}) };
            });
            await request(app).patch('/user/media').set('Authorization', bearer(tokens[user])).send(body).expect(200);
        }
    });
    after(async () => { await db.close(); });

    describe('reaction', () => {
        it('matches one reaction', async () => {
            assert.deepEqual(ids(await search('reaction=like')), at(0, 1, 4));
            assert.deepEqual(ids(await search('reaction=dislike')), at(2));
        });
        it('treats none as no reaction, including media the user has no row for', async () => {
            assert.deepEqual(ids(await search('reaction=none')), where(position => ![0, 1, 2, 4].includes(position)));
        });
        it('ORs the items of a list', async () => {
            assert.deepEqual(ids(await search('reaction=like,none')), where(position => position !== 2));
            assert.deepEqual(ids(await search('reaction=like,dislike')), at(0, 1, 2, 4));
            assert.deepEqual(ids(await search('reaction=like,dislike,none')), id);
        });
        it('only looks at the caller\'s data', async () => {
            assert.deepEqual(ids(await search('reaction=like', B)), at(5));
            assert.deepEqual(ids(await search('reaction=dislike', B)), at(0));
        });
    });

    describe('rating', () => {
        it('matches a value, a range, an open range and none', async () => {
            assert.deepEqual(ids(await search('rating=5')), at(0));
            assert.deepEqual(ids(await search('rating=2-4')), at(1, 2));
            assert.deepEqual(ids(await search('rating=4-')), at(0, 1));
            assert.deepEqual(ids(await search('rating=0')), at(3));
            assert.deepEqual(ids(await search('rating=0-5')), at(0, 1, 2, 3));
        });
        it('counts media with no rating, and those with no row, as none (0 is a rating)', async () => {
            assert.deepEqual(ids(await search('rating=none')), where(position => position >= 4));
        });
        it('ORs the items of a list: unrated or 4 and up', async () => {
            assert.deepEqual(ids(await search('rating=none,4-')), where(position => position >= 4 || position <= 1));
            assert.deepEqual(ids(await search('rating=0,5')), at(0, 3));
        });
        it('only looks at the caller\'s data', async () => {
            assert.deepEqual(ids(await search('rating=5', B)), at(5));
            assert.deepEqual(ids(await search('rating=1', B)), at(0));
        });
    });

    describe('picks and views', () => {
        it('counts media with no row as 0', async () => {
            assert.deepEqual(ids(await search('picks=0')), where(position => position === 2 || position >= 5));
            assert.deepEqual(ids(await search('views=0')), where(position => position === 1 || position === 4 || position >= 5));
        });
        it('matches a value, a range and an open range', async () => {
            assert.deepEqual(ids(await search('picks=3')), at(0, 1));
            assert.deepEqual(ids(await search('picks=1-3')), at(0, 1, 4));
            assert.deepEqual(ids(await search('picks=7-')), at(3));
            assert.deepEqual(ids(await search('picks=100-')), []);
            assert.deepEqual(ids(await search('views=5-')), at(0, 2));
            assert.deepEqual(ids(await search('views=1-5')), at(2, 3));
        });
        it('ORs the items of a list', async () => {
            assert.deepEqual(ids(await search('picks=0,7-')), where(position => position === 2 || position >= 5 || position === 3));
            assert.deepEqual(ids(await search('views=10,0')), where(position => position === 0 || position === 1 || position === 4 || position >= 5));
        });
        it('only looks at the caller\'s data', async () => {
            assert.deepEqual(ids(await search('picks=9-', B)), at(5));
            assert.deepEqual(ids(await search('views=20', B)), at(5));
        });
    });

    describe('chances', () => {
        it('counts media with no row, or no chances, as 0', async () => {
            assert.deepEqual(ids(await search('chances=0')), where(position => position === 1 || position === 4 || position >= 5));
        });
        it('matches a value, a range, an open range and a list, independently of views', async () => {
            assert.deepEqual(ids(await search('chances=4')), at(0));
            assert.deepEqual(ids(await search('chances=2-4')), at(0, 2));
            assert.deepEqual(ids(await search('chances=5-')), at(3));
            assert.deepEqual(ids(await search('chances=9,2')), at(2, 3));
            // views=5 and chances=2 on the same item: each filter reads its own column
            assert.deepEqual(ids(await search('views=5&chances=2')), at(2));
            assert.deepEqual(ids(await search('views=5&chances=5')), []);
        });
        it('only looks at the caller\'s data', async () => {
            assert.deepEqual(ids(await search('chances=3', B)), at(5));
            assert.deepEqual(ids(await search('chances=1-', NONE)), []);
        });
        it('sort=chances puts the most chances first, with ties by id', async () => {
            const got = ids(await search('sort=chances'));
            assert.deepEqual(got.slice(0, 3), at(3, 0, 2));
            assert.deepEqual(got.slice(3), where(position => position === 1 || position >= 4));
            assert.deepEqual(ids(await search('sort=chances&count=1', B)), at(5));
        });
    });

    describe('a user with no UserMedia rows', () => {
        it('reads every media node as unrated, no reaction, 0 picks and 0 views', async () => {
            assert.deepEqual(ids(await search('rating=none', NONE)), id);
            assert.deepEqual(ids(await search('reaction=none', NONE)), id);
            assert.deepEqual(ids(await search('picks=0', NONE)), id);
            assert.deepEqual(ids(await search('views=0', NONE)), id);
            assert.deepEqual(ids(await search('chances=0', NONE)), id);
            assert.deepEqual(ids(await search('reaction=like', NONE)), []);
            assert.deepEqual(ids(await search('rating=0-5', NONE)), []);
            assert.deepEqual(ids(await search('picks=1-', NONE)), []);
            assert.deepEqual(ids(await search('rating=none,4-&picks=0&reaction=none&views=0', NONE)), id);
        });
        it('sorts by id for every sort', async () => {
            for (const sort of ['id', 'rating', 'picks', 'views', 'chances']) {
                assert.deepEqual(ids(await search(`sort=${sort}`, NONE)), id, sort);
            }
        });
    });

    describe('combined with each other and with the other filters', () => {
        it('requires every filter to match', async () => {
            assert.deepEqual(ids(await search('reaction=like&rating=4-')), at(0, 1));
            assert.deepEqual(ids(await search('reaction=like&rating=4-&picks=3&views=1-')), at(0));
            assert.deepEqual(ids(await search('reaction=like&rating=none')), at(4));
            assert.deepEqual(ids(await search('reaction=dislike&rating=5')), []);
        });
        it('works with name, extension, tags and count', async () => {
            const liked = all.filter((_, position) => [0, 1, 4].includes(position));
            const extension = liked[0].extension;
            const wanted = liked.filter(entry => entry.extension === extension).map(entry => entry.id);
            assert.deepEqual(ids(await search(`reaction=like&extension=${extension}`)), wanted);
            assert.deepEqual(ids(await search(`reaction=like&name=${encodeURIComponent(liked[1].name.slice(0, 5))}`)).includes(liked[1].id), true);
            assert.deepEqual(ids(await search('reaction=like&count=2')), at(0, 1));
            assert.deepEqual(ids(await search(`reaction=like&tags=${enc(['-nonexistent-tag'])}`)), at(0, 1, 4));
        });
    });

    describe('sort', () => {
        it('defaults to ascending id', async () => {
            assert.deepEqual(ids(await search('')), id);
            assert.deepEqual(ids(await search('sort=id')), id);
        });
        it('sort=picks puts the most picked first, with ties by id', async () => {
            const rest = where(position => position === 2 || position >= 5);
            assert.deepEqual(ids(await search('sort=picks')), [...at(3, 0, 1, 4), ...rest]);
        });
        it('sort=picks&count=2 gives the top 2', async () => {
            assert.deepEqual(ids(await search('sort=picks&count=2')), at(3, 0));
            assert.deepEqual(ids(await search('sort=picks&count=1')), at(3));
        });
        it('sort=views puts the most viewed first, with ties by id', async () => {
            assert.deepEqual(ids(await search('sort=views')).slice(0, 4), at(0, 2, 3, 1));
            assert.deepEqual(ids(await search('sort=views')).slice(4), where(position => position >= 4));
        });
        it('sort=rating goes high to low, with unrated last: a rating of 0 is above unrated', async () => {
            const got = ids(await search('sort=rating'));
            assert.deepEqual(got.slice(0, 4), at(0, 1, 2, 3));
            assert.deepEqual(got.slice(4), where(position => position >= 4));
        });
        it('breaks ties by id, not by when the rating was given', async () => {
            // a second user rates the same value to two media in the opposite order
            await request(app).patch('/user/media').set('Authorization', bearer(tokens.hopeless_degen))
                .send([{ mediaID: id[7], rating: 3 }, { mediaID: id[6], rating: 3 }]).expect(200);
            const got = ids(await search('sort=rating', 'hopeless_degen'));
            assert.deepEqual(got.slice(0, 2), at(6, 7));
        });
        it('applies count after sorting, with filters', async () => {
            assert.deepEqual(ids(await search('sort=picks&reaction=like&count=2')), at(0, 1));
            assert.deepEqual(ids(await search('sort=rating&rating=none,2-3&count=2')), at(2, 4));
            assert.deepEqual(ids(await search('sort=views&picks=1-3&count=1')), at(0));
        });
        it('sorts by the caller\'s own data', async () => {
            assert.deepEqual(ids(await search('sort=picks&count=2', B)), at(5, 0));
        });
        it('400s on an unknown sort', async () => {
            await as(A)('sort=name').expect(400);
            await as(A)('sort=picks,views').expect(400);
            await as(A)('sort=').expect(400);
        });
    });

    describe('include=user', () => {
        it('adds the caller\'s data to every entry, with defaults for untouched media', async () => {
            const got = await search('include=user');
            assert.deepEqual(ids(got), id);
            got.forEach((entry, position) => {
                assert.deepEqual(entry.user, valueOf(dataA, position), `position ${position}`);
                assert.deepEqual(Object.keys(entry.user).sort(), ['chances', 'picks', 'rating', 'reaction', 'views']);
            });
        });
        it('shows each user their own data only', async () => {
            const got = await search('include=user', B);
            got.forEach((entry, position) => assert.deepEqual(entry.user, valueOf(dataB, position)));
            (await search('include=user', NONE)).forEach(entry => assert.deepEqual(entry.user, valueOf({}, 0)));
        });
        it('leaves the entry otherwise as it is, and adds nothing without it', async () => {
            const plain = await search('');
            const withUser = await search('include=user');
            plain.forEach((entry, position) => {
                assert.ok(!('user' in entry));
                assert.ok(!('apps' in entry));
                const { user, ...rest } = withUser[position];
                assert.deepEqual(rest, entry);
            });
        });
        it('works together with filters and sorts', async () => {
            const got = await search('include=user&sort=picks&count=2');
            assert.deepEqual(ids(got), at(3, 0));
            assert.deepEqual(got.map(entry => entry.user.picks), [7, 3]);
            const filtered = await search('include=user&reaction=dislike');
            assert.deepEqual(filtered.map(entry => entry.user), [valueOf(dataA, 2)]);
        });
        it('400s on other values', async () => {
            await as(A)('include=apps').expect(400);
            await as(A)('include=user,apps').expect(400);
            await as(A)('include=').expect(400);
            await as(A)('include=user&include=user').expect(400);
        });
    });

    describe('apps', () => {
        before(async () => {
            const patchApp = (user: string, appID: string, body: unknown) =>
                request(app).patch(`/apps/${appID}/media`).set('Authorization', bearer(tokens[user])).send(body as object).expect(200);
            await patchApp(A, 'session', [{ mediaID: id[0], set: { viewed: 3 } }, { mediaID: id[2], set: { viewed: 1, liked: 1 } }]);
            await patchApp(A, 'trueskill', [{ mediaID: id[0], set: { mu: 25 } }]);
            await patchApp(B, 'session', [{ mediaID: id[0], set: { viewed: 99 } }, { mediaID: id[1], set: { viewed: 7 } }]);
        });

        it('apps=session adds the caller\'s data for the app, as {} where there is none', async () => {
            const got = await search('apps=session');
            got.forEach((entry, position) => {
                const expected = position === 0 ? { viewed: 3 } : position === 2 ? { viewed: 1, liked: 1 } : {};
                assert.deepEqual(entry.apps, { session: expected }, `position ${position}`);
            });
        });

        it('a list shows every listed app, empty or not', async () => {
            const got = await search('apps=session,trueskill,unused');
            assert.deepEqual(got[0].apps, { session: { viewed: 3 }, trueskill: { mu: 25 }, unused: {} });
            assert.deepEqual(got[1].apps, { session: {}, trueskill: {}, unused: {} });
        });

        it('apps=* shows only the apps that have data for each entry', async () => {
            const got = await search('apps=*');
            assert.deepEqual(got[0].apps, { session: { viewed: 3 }, trueskill: { mu: 25 } });
            assert.deepEqual(got[2].apps, { session: { viewed: 1, liked: 1 } });
            assert.deepEqual(got[1].apps, {});
            assert.deepEqual(got[3].apps, {});
        });

        it('shows only the caller\'s data', async () => {
            const got = await search('apps=*', B);
            assert.deepEqual(got[0].apps, { session: { viewed: 99 } });
            assert.deepEqual(got[1].apps, { session: { viewed: 7 } });
            assert.deepEqual(got[2].apps, {});
            (await search('apps=*', NONE)).forEach(entry => assert.deepEqual(entry.apps, {}));
            (await search('apps=session', NONE)).forEach(entry => assert.deepEqual(entry.apps, { session: {} }));
        });

        it('combines with include=user, filters and sorts', async () => {
            const got = await search('include=user&apps=*&sort=picks&count=2');
            assert.deepEqual(ids(got), at(3, 0));
            assert.deepEqual(got[1].user, valueOf(dataA, 0));
            assert.deepEqual(got[1].apps, { session: { viewed: 3 }, trueskill: { mu: 25 } });
            assert.deepEqual(got[0].apps, {});
        });

        it('400s on invalid app IDs and on reserved ones', async () => {
            for (const bad of ['Session', 'a_b', 'core', 'user', 'order', 'a,,b', '*,session', 'x'.repeat(33)]) {
                await as(A)(`apps=${encodeURIComponent(bad)}`).expect(400);
            }
            await as(A)('apps=').expect(400);
        });
    });

    describe('GET /media/:id', () => {
        it('adds user and apps with include=user and apps=', async () => {
            const res = await request(app).get(`/media/${id[0]}?include=user&apps=session,trueskill`).set('Authorization', bearer(tokens[A])).expect(200);
            assert.deepEqual(res.body.user, valueOf(dataA, 0));
            assert.deepEqual(res.body.apps, { session: { viewed: 3 }, trueskill: { mu: 25 } });
            assert.equal(res.body.id, id[0]);
            assert.ok(Array.isArray(res.body.files));
        });
        it('shows the caller\'s own data', async () => {
            const res = await request(app).get(`/media/${id[0]}?include=user&apps=*`).set('Authorization', bearer(tokens[B])).expect(200);
            assert.deepEqual(res.body.user, valueOf(dataB, 0));
            assert.deepEqual(res.body.apps, { session: { viewed: 99 } });
        });
        it('adds nothing without them, and refuses the search parameters', async () => {
            const res = await request(app).get(`/media/${id[0]}`).set('Authorization', bearer(tokens[A])).expect(200);
            assert.ok(!('user' in res.body) && !('apps' in res.body));
            await request(app).get(`/media/${id[0]}?name=x`).set('Authorization', bearer(tokens[A])).expect(400);
            await request(app).get(`/media/${id[0]}?sort=picks`).set('Authorization', bearer(tokens[A])).expect(400);
            await request(app).get(`/media/${id[0]}?include=nope`).set('Authorization', bearer(tokens[A])).expect(400);
        });
        it('adds user data to an unmounted media node too, as defaults', async () => {
            await db.run("INSERT INTO Media (type, isMounted, imageHash) VALUES ('Local', 0, 'unmounted-test')");
            const { id: unmountedID } = await db.get("SELECT id FROM Media WHERE imageHash = 'unmounted-test'");
            const res = await request(app).get(`/media/${unmountedID}?include=user&apps=*`).set('Authorization', bearer(tokens[A])).expect(200);
            assert.deepEqual(res.body.user, valueOf({}, 0));
            assert.deepEqual(res.body.apps, {});
        });
    });

    describe('invalid user-data parameters', () => {
        for (const qs of [
            'rating=6', 'rating=-1', 'rating=3-1', 'rating=a', 'rating=1,,2', 'reaction=love', 'reaction=Like', 'reaction=',
            'picks=none', 'views=none', 'chances=none', 'picks=-1', 'views=x', 'chances=1.5', 'chances=1&chances=2', 'picks=1&picks=2', 'rating[]=1', 'rating=none-',
        ]) {
            it(`400s on ${qs}`, async () => {
                await as(A)(qs).expect(400);
            });
        }
    });
});

describe('/media and the token', () => {
    describe('in multi-user mode', () => {
        let app, db, tokens: Record<string, string>, media: any[];
        before(async () => { ({ app, db, tokens, media } = await createMultiUserApp()); });
        after(async () => { await db.close(); });

        const unauthorized = (test: request.Test) => test.expect(401).expect('WWW-Authenticate', 'Bearer');

        it('answers 401 without a token on every route, the DELETE routes included', async () => {
            const id = media[0].id;
            await unauthorized(request(app).get('/media'));
            await unauthorized(request(app).get('/media?include=user'));
            await unauthorized(request(app).get('/media/unmounted'));
            await unauthorized(request(app).get(`/media/${id}`));
            await unauthorized(request(app).post('/media').send({ filepath: '/x/y.png' }));
            await unauthorized(request(app).put(`/media/${id}?tags=%5B%22a%22%5D`));
            await unauthorized(request(app).delete('/media').send({ media: [id] }));
            await unauthorized(request(app).delete(`/media/${id}`));
            await unauthorized(request(app).get('/media/deleted'));
            await unauthorized(request(app).delete(`/media/deleted/${'a'.repeat(64)}`));
            assert.equal((await db.get('SELECT COUNT(*) AS n FROM Media WHERE id = ?', [id])).n, 1, 'nothing was deleted');
        });

        it('checks the token before the request: a bad query without a token is a 401, not a 400', async () => {
            await unauthorized(request(app).get('/media?bogus=1'));
            await unauthorized(request(app).get('/media/abc'));
        });

        it('answers 401 for an invalid token, and a token for a signed-in user works', async () => {
            await unauthorized(request(app).get('/media').set('Authorization', 'Bearer nope'));
            await unauthorized(request(app).get('/media').set('Authorization', 'garbage'));
            const res = await request(app).get('/media').set('Authorization', bearer(tokens['lenny_face'])).expect(200);
            assert.deepEqual(res.body.items, media);
        });

        it('changes nothing when PUT /media/:id is refused', async () => {
            const id = media[0].id;
            await unauthorized(request(app).put(`/media/${id}?${'tags=' + encodeURIComponent(JSON.stringify(['sneaky']))}`));
            assert.equal((await db.get("SELECT COUNT(*) AS n FROM Tags WHERE name = 'sneaky'")).n, 0);
        });

        it('serves the image files and thumbnails without a token', async () => {
            const withThumbnail = media.find(entry => ['jpg', 'png'].includes(entry.extension) && entry.name !== 'truncated.jpg');
            assert.ok(withThumbnail);
            const original = new URL(withThumbnail.imageURL).pathname;
            const preview = new URL(withThumbnail.previewURL).pathname;
            assert.match(preview, /^\/thumbnails\//);
            await request(app).get(original).expect(200);
            await request(app).get(preview).expect(200).expect('Content-Type', 'image/webp');
            // and the same for every entry
            for (const entry of media) {
                if (entry.name === 'truncated.jpg') {
                    continue;
                }
                await request(app).get(new URL(entry.imageURL).pathname).expect(200);
                await request(app).get(new URL(entry.previewURL).pathname).expect(200);
            }
        });
    });

    describe('in single-user mode', () => {
        let app, db;
        before(async () => { ({ app, db } = await createTestApp()); });
        after(async () => { await db.close(); });

        it('works without a token for every route, user data included', async () => {
            const all = (await request(app).get('/media').expect(200)).body.items;
            const id = all[0].id;
            await request(app).get('/media/unmounted').expect(200);
            await request(app).get(`/media/${id}`).expect(200);
            await request(app).patch('/user/media').send([{ mediaID: id, rating: 3, reaction: 'like', inc: { picks: 2 } }]).expect(200);
            const got = (await request(app).get('/media?include=user&reaction=like&sort=picks').expect(200)).body.items;
            assert.deepEqual(got.map(entry => entry.id), [id]);
            assert.deepEqual(got[0].user, { rating: 3, reaction: 'like', views: 0, chances: 0, picks: 2 });
            await request(app).put(`/media/${id}?tags=${encodeURIComponent(JSON.stringify(['a']))}`).expect(200);
            await request(app).delete('/media').expect(400);
            await request(app).delete('/media/999999').expect(404);
            await request(app).get('/media/deleted').expect(200);
        });

        it('serves the image files and thumbnails without a token', async () => {
            const [entry] = (await request(app).get('/media?extension=png&name=scene-a').expect(200)).body.items;
            await request(app).get(new URL(entry.imageURL).pathname).expect(200);
            await request(app).get(new URL(entry.previewURL).pathname).expect(200);
        });
    });
});

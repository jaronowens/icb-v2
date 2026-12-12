import * as assert from 'node:assert/strict';
import {
    parseTagQuery, parseMediaSearch, serializeMediaSearch, savedQueryToRaw, parseAppID, parseIdList,
} from '../../util/queryParams';

/* Just the filters of a GET /media query (includes allowed); the include and apps parameters have their own tests below. */
const parseFilters = (query: Record<string, unknown>) => parseMediaSearch(query, { allowIncludes: true }).search;

const HEX = 'ab'.repeat(32);

const is400 = (err: any) => {
    assert.equal(err.status, 400);
    return true;
};

describe('parseTagQuery', () => {
    it('turns a bare string into a group of one', () => {
        assert.deepEqual(parseTagQuery('["elf"]'), [[{ name: 'elf', negated: false }]]);
    });

    it('keeps the AND of items and the OR inside groups', () => {
        assert.deepEqual(parseTagQuery('["a",["b","-c"]]'), [
            [{ name: 'a', negated: false }],
            [{ name: 'b', negated: false }, { name: 'c', negated: true }],
        ]);
    });

    it('negates inside an OR group', () => {
        assert.deepEqual(parseTagQuery('[["sfw","-elf"]]'), [[
            { name: 'sfw', negated: false }, { name: 'elf', negated: true },
        ]]);
    });

    it('trims, normalizes and lowercases terms', () => {
        assert.deepEqual(parseTagQuery('["  - Series:  Helltaker "]'), [[{ name: 'series: helltaker', negated: true }]]);
    });

    it('returns an empty query for []', () => {
        assert.deepEqual(parseTagQuery('[]'), []);
    });

    it('accepts exactly 100 terms', () => {
        const terms = Array.from({ length: 100 }, (_, i) => `t${i}`);
        assert.equal(parseTagQuery(JSON.stringify(terms)).length, 100);
    });

    const malformed: [string, unknown][] = [
        ['not a string', ['a']],
        ['invalid JSON', 'not json'],
        ['an object', '{"a":1}'],
        ['a string at the top level', '"a"'],
        ['a number item', '[1]'],
        ['a null item', '[null]'],
        ['an empty group', '[[]]'],
        ['a nested array in a group', '[["a",["b"]]]'],
        ['a non-string in a group', '[["a",1]]'],
        ['a lone dash', '["-"]'],
        ['a dash and a space', '["- "]'],
        ['an empty string', '[""]'],
        ['a double dash', '["--x"]'],
        ['a double dash in a group', '[["a","--x"]]'],
        ['101 terms', JSON.stringify(Array.from({ length: 101 }, (_, i) => `t${i}`))],
        ['101 terms across groups', JSON.stringify([Array.from({ length: 60 }, (_, i) => `a${i}`), Array.from({ length: 41 }, (_, i) => `b${i}`)])],
    ];
    for (const [label, raw] of malformed) {
        it(`400s on ${label}`, () => {
            assert.throws(() => parseTagQuery(raw), is400);
        });
    }
});

describe('parseMediaSearch', () => {
    it('returns an empty search for no parameters', () => {
        assert.deepEqual(parseFilters({}), {});
    });

    it('omits tags for []', () => {
        assert.deepEqual(parseFilters({ tags: '[]' }), {});
    });

    it('parses every parameter together', () => {
        assert.deepEqual(
            parseFilters({ name: 'roxa', extension: 'png', is_video: 'false', hash: HEX, tags: '["elf"]', count: '5' }),
            {
                name: 'roxa',
                extensions: ['png'],
                isVideo: false,
                hash: `sha256:${HEX}`,
                tags: [[{ name: 'elf', negated: false }]],
                count: 5,
            }
        );
    });

    describe('unknown and malformed parameters', () => {
        it('400s on an unknown parameter, naming it', () => {
            assert.throws(() => parseFilters({ extention: 'jpg' }), (err: any) => {
                assert.equal(err.status, 400);
                assert.match(err.message, /extention/);
                return true;
            });
        });

        const shapes: [string, Record<string, unknown>][] = [
            ['a repeated parameter', { extension: ['jpg', 'png'] }],
            ['the array form', { name: ['x'] }],
            ['the object form', { name: { a: 'x' } }],
            ['an empty string', { name: '' }],
            ['an empty tags string', { tags: '' }],
        ];
        for (const [label, query] of shapes) {
            it(`400s on ${label}`, () => {
                assert.throws(() => parseFilters(query), is400);
            });
        }
    });

    describe('name', () => {
        it('passes the string through unchanged', () => {
            assert.deepEqual(parseFilters({ name: 'Rox_%a' }), { name: 'Rox_%a' });
        });
    });

    describe('extension', () => {
        it('lowercases', () => {
            assert.deepEqual(parseFilters({ extension: 'PNG' }), { extensions: ['png'] });
        });
        it('expands jpg to both names', () => {
            assert.deepEqual(parseFilters({ extension: 'jpg' }), { extensions: ['jpg', 'jpeg'] });
        });
        it('expands jpeg to both names', () => {
            assert.deepEqual(parseFilters({ extension: 'JPEG' }), { extensions: ['jpg', 'jpeg'] });
        });
        it('expands png to just png', () => {
            assert.deepEqual(parseFilters({ extension: 'png' }), { extensions: ['png'] });
        });
        for (const bad of ['bmp', 'txt', '.png']) {
            it(`400s on ${bad}`, () => {
                assert.throws(() => parseFilters({ extension: bad }), is400);
            });
        }
    });

    describe('is_video', () => {
        it('accepts true and false', () => {
            assert.deepEqual(parseFilters({ is_video: 'true' }), { isVideo: true });
            assert.deepEqual(parseFilters({ is_video: 'false' }), { isVideo: false });
        });
        for (const bad of ['yes', '1', 'TRUE', 'True']) {
            it(`400s on ${bad}`, () => {
                assert.throws(() => parseFilters({ is_video: bad }), is400);
            });
        }
    });

    describe('hash', () => {
        it('normalizes a prefixed hash', () => {
            assert.deepEqual(parseFilters({ hash: `sha256:${HEX}` }), { hash: `sha256:${HEX}` });
        });
        it('adds the prefix to a bare hash', () => {
            assert.deepEqual(parseFilters({ hash: HEX }), { hash: `sha256:${HEX}` });
        });
        it('lowercases an uppercase hash', () => {
            assert.deepEqual(parseFilters({ hash: HEX.toUpperCase() }), { hash: `sha256:${HEX}` });
            assert.deepEqual(parseFilters({ hash: `SHA256:${HEX.toUpperCase()}` }), { hash: `sha256:${HEX}` });
        });
        const bad: [string, string][] = [
            ['not hex', 'nothex'],
            ['too short', 'ab'.repeat(31)],
            ['too long', 'ab'.repeat(33)],
            ['non-hex characters', 'zz'.repeat(32)],
            ['another prefix', `phash16:${HEX}`],
            ['an empty digest', 'sha256:'],
        ];
        for (const [label, hash] of bad) {
            it(`400s on ${label}`, () => {
                assert.throws(() => parseFilters({ hash }), is400);
            });
        }
    });

    describe('tags', () => {
        it('parses the tag query', () => {
            assert.deepEqual(parseFilters({ tags: '["a",["b","-c"]]' }).tags?.length, 2);
        });
        it('400s on malformed tags', () => {
            assert.throws(() => parseFilters({ tags: 'not json' }), is400);
            assert.throws(() => parseFilters({ tags: '["--x"]' }), is400);
        });
    });

    describe('count', () => {
        it('accepts positive integers', () => {
            assert.deepEqual(parseFilters({ count: '1' }), { count: 1 });
            assert.deepEqual(parseFilters({ count: '250' }), { count: 250 });
            assert.deepEqual(parseFilters({ count: String(Number.MAX_SAFE_INTEGER) }), { count: Number.MAX_SAFE_INTEGER });
        });
        for (const bad of ['0', '-1', '1.5', '1e3', 'abc', '01', '+1', ' 1', String(Number.MAX_SAFE_INTEGER) + '0', '9007199254740992']) {
            it(`400s on ${JSON.stringify(bad)}`, () => {
                assert.throws(() => parseFilters({ count: bad }), (err: any) => {
                    assert.equal(err.status, 400);
                    assert.match(err.message, /count/);
                    return true;
                });
            });
        }
    });
});

describe('parseMediaSearch: user-data filters', () => {
    describe('reaction', () => {
        it('parses a list of like, dislike and none, dropping repeats', () => {
            assert.deepEqual(parseFilters({ reaction: 'like' }), { reaction: ['like'] });
            assert.deepEqual(parseFilters({ reaction: 'like,none' }), { reaction: ['like', 'none'] });
            assert.deepEqual(parseFilters({ reaction: 'dislike,like,none,like' }), { reaction: ['dislike', 'like', 'none'] });
        });
        for (const bad of ['love', 'Like', 'like,', ',like', 'like,,none', 'like;none', 'like none']) {
            it(`400s on ${JSON.stringify(bad)}`, () => {
                assert.throws(() => parseFilters({ reaction: bad }), is400);
            });
        }
    });

    describe('rating', () => {
        it('parses N, N-M, N- and none', () => {
            assert.deepEqual(parseFilters({ rating: '3' }), { rating: [{ min: 3, max: 3 }] });
            assert.deepEqual(parseFilters({ rating: '2-4' }), { rating: [{ min: 2, max: 4 }] });
            assert.deepEqual(parseFilters({ rating: '4-' }), { rating: [{ min: 4, max: null }] });
            assert.deepEqual(parseFilters({ rating: 'none' }), { rating: ['none'] });
            assert.deepEqual(parseFilters({ rating: '0' }), { rating: [{ min: 0, max: 0 }] });
        });
        it('parses a list, keeping the order', () => {
            assert.deepEqual(parseFilters({ rating: 'none,4-' }), { rating: ['none', { min: 4, max: null }] });
            assert.deepEqual(parseFilters({ rating: '1,3-4,none' }), { rating: [{ min: 1, max: 1 }, { min: 3, max: 4 }, 'none'] });
        });
        it('accepts the full range 0-5', () => {
            assert.deepEqual(parseFilters({ rating: '0-5' }), { rating: [{ min: 0, max: 5 }] });
        });
        const bad = ['6', '0-6', '9-', '-3', '5-2', '1.5', 'a', '1-2-3', 'none-', '', '1,,2', '1,', ',1', '1 - 2', 'NONE', '+1', '01x'];
        for (const raw of bad) {
            it(`400s on ${JSON.stringify(raw)}`, () => {
                assert.throws(() => parseFilters({ rating: raw }), is400);
            });
        }
        it('names the parameter in the message', () => {
            assert.throws(() => parseFilters({ rating: '6' }), (err: any) => /rating/.test(err.message) && err.status === 400);
        });
    });

    for (const name of ['picks', 'views', 'chances'] as const) {
        describe(name, () => {
            it('parses N, N-M and N-', () => {
                assert.deepEqual(parseFilters({ [name]: '0' }), { [name]: [{ min: 0, max: 0 }] });
                assert.deepEqual(parseFilters({ [name]: '3-' }), { [name]: [{ min: 3, max: null }] });
                assert.deepEqual(parseFilters({ [name]: '2-10,50' }), { [name]: [{ min: 2, max: 10 }, { min: 50, max: 50 }] });
            });
            it('has no upper limit but stays a safe integer', () => {
                assert.deepEqual(parseFilters({ [name]: '1000000-' }), { [name]: [{ min: 1000000, max: null }] });
                assert.throws(() => parseFilters({ [name]: '9007199254740993' }), is400);
            });
            for (const raw of ['none', '5-2', '-1', '1.5', 'x', '1,,2', '1-2-3']) {
                it(`400s on ${JSON.stringify(raw)}`, () => {
                    assert.throws(() => parseFilters({ [name]: raw }), is400);
                });
            }
        });
    }

    describe('sort', () => {
        for (const sort of ['id', 'rating', 'picks', 'views', 'chances', 'rank']) {
            it(`accepts ${sort}`, () => {
                assert.deepEqual(parseFilters({ sort }), { sort });
            });
        }
        for (const bad of ['name', 'ID', 'rating,picks', '-picks', 'picks desc']) {
            it(`400s on ${JSON.stringify(bad)}`, () => {
                assert.throws(() => parseFilters({ sort: bad }), is400);
            });
        }
    });

    it('400s on a repeated or empty user-data parameter', () => {
        assert.throws(() => parseFilters({ rating: ['1', '2'] }), is400);
        assert.throws(() => parseFilters({ sort: '' }), is400);
        assert.throws(() => parseFilters({ reaction: { a: 'like' } }), is400);
    });
});

describe('parseMediaSearch: include and apps', () => {
    const includes = (query: Record<string, unknown>) => parseMediaSearch(query, { allowIncludes: true }).includes;

    it('defaults to no includes', () => {
        assert.deepEqual(includes({}), { user: false, rank: false, apps: null });
        assert.deepEqual(includes({ name: 'x' }), { user: false, rank: false, apps: null });
    });

    it('parses include=user', () => {
        assert.deepEqual(includes({ include: 'user' }), { user: true, rank: false, apps: null });
    });

    it('parses include=rank and a comma list of user and rank, in either order', () => {
        assert.deepEqual(includes({ include: 'rank' }), { user: false, rank: true, apps: null });
        assert.deepEqual(includes({ include: 'user,rank' }), { user: true, rank: true, apps: null });
        assert.deepEqual(includes({ include: 'rank,user' }), { user: true, rank: true, apps: null });
    });

    it('400s on any other include', () => {
        for (const bad of ['users', 'User', 'apps', 'user,apps', 'Rank', 'user,', 'user,,rank', ',rank']) {
            assert.throws(() => includes({ include: bad }), is400);
        }
    });

    it('parses apps=* and a list of app IDs', () => {
        assert.deepEqual(includes({ apps: '*' }), { user: false, rank: false, apps: '*' });
        assert.deepEqual(includes({ apps: 'session' }), { user: false, rank: false, apps: ['session'] });
        assert.deepEqual(includes({ apps: 'session,trueskill,session' }), { user: false, rank: false, apps: ['session', 'trueskill'] });
    });

    it('combines include and apps with filters', () => {
        const parsed = parseMediaSearch({ include: 'user', apps: 'a1', rating: '3-', sort: 'picks' }, { allowIncludes: true });
        assert.deepEqual(parsed.includes, { user: true, rank: false, apps: ['a1'] });
        assert.deepEqual(parsed.search, { rating: [{ min: 3, max: null }], sort: 'picks' });
    });

    it('400s on invalid or reserved app IDs, and on * mixed into a list', () => {
        for (const bad of ['Session', 'a_b', 'a b', 'x'.repeat(33), 'core', 'user', 'order', 'a,,b', 'a,', '*,a', 'a,*']) {
            assert.throws(() => includes({ apps: bad }), is400, bad);
        }
    });

    it('refuses include and apps when includes aren\'t allowed, naming the parameter', () => {
        for (const query of [{ include: 'user' }, { apps: '*' }, { apps: 'session' }]) {
            assert.throws(() => parseMediaSearch(query, { allowIncludes: false }), (err: any) => {
                assert.equal(err.status, 400);
                assert.match(err.message, new RegExp(Object.keys(query)[0]));
                return true;
            });
        }
    });

    it('still accepts the filters and sort when includes aren\'t allowed', () => {
        const parsed = parseMediaSearch({ reaction: 'like', sort: 'views', count: '3' }, { allowIncludes: false });
        assert.deepEqual(parsed.search, { reaction: ['like'], sort: 'views', count: 3 });
        assert.deepEqual(parsed.includes, { user: false, rank: false, apps: null });
    });
});

describe('serializeMediaSearch and savedQueryToRaw', () => {
    const roundTrip = (raw: Record<string, string>) => {
        const parsed = parseMediaSearch(raw, { allowIncludes: false }).search;
        const saved = serializeMediaSearch(parsed);
        const again = parseMediaSearch(savedQueryToRaw(saved), { allowIncludes: false }).search;
        assert.deepEqual(again, parsed, JSON.stringify(raw));
        // serializing is stable: the normalized form is a fixed point
        assert.deepEqual(serializeMediaSearch(again), saved);
        return saved;
    };

    it('serializes an empty search to {}', () => {
        assert.deepEqual(serializeMediaSearch({}), {});
        assert.deepEqual(roundTrip({}), {});
    });

    it('turns jpeg into jpg, and keeps the extension a single name', () => {
        assert.deepEqual(roundTrip({ extension: 'jpeg' }), { extension: 'jpg' });
        assert.deepEqual(roundTrip({ extension: 'JPG' }), { extension: 'jpg' });
        assert.deepEqual(roundTrip({ extension: 'PNG' }), { extension: 'png' });
    });

    it('normalizes tags: a group of one is a bare string, negation keeps its dash', () => {
        const saved = roundTrip({ tags: '["  Elf ",["Sfw","-NSFW"],[" -x "]]' });
        assert.deepEqual(saved, { tags: ['elf', ['sfw', '-nsfw'], '-x'] });
    });

    it('drops an empty tags array', () => {
        assert.deepEqual(roundTrip({ tags: '[]', name: 'x' }), { name: 'x' });
    });

    it('normalizes the hash', () => {
        assert.deepEqual(roundTrip({ hash: HEX.toUpperCase() }), { hash: `sha256:${HEX}` });
    });

    it('normalizes ranges and lists', () => {
        assert.deepEqual(roundTrip({ rating: '3-3,none,4-' }), { rating: '3,none,4-' });
        assert.deepEqual(roundTrip({ picks: '2-5' }), { picks: '2-5' });
        assert.deepEqual(roundTrip({ views: '0' }), { views: '0' });
        assert.deepEqual(roundTrip({ chances: '4-4,10-' }), { chances: '4,10-' });
        assert.deepEqual(roundTrip({ reaction: 'like,none,like' }), { reaction: 'like,none' });
    });

    it('round-trips every field together', () => {
        const saved = roundTrip({
            name: 'roxa', extension: 'jpeg', is_video: 'false', hash: HEX, tags: '["elf",["a","-b"]]', count: '7',
            reaction: 'dislike', rating: '1-2,none', picks: '3-', views: '0-9', chances: '2-',
            sort: 'rating',
        });
        assert.deepEqual(Object.keys(saved).sort(), [
            'chances', 'count', 'extension', 'hash', 'is_video', 'name', 'picks', 'rating', 'reaction', 'sort', 'tags', 'views',
        ]);
        assert.equal(saved.is_video, 'false');
        assert.equal(saved.count, '7');
    });

    it('savedQueryToRaw turns tags into JSON text and leaves the rest as they are', () => {
        assert.deepEqual(savedQueryToRaw({ tags: ['a', ['b', '-c']], sort: 'picks' }), { tags: '["a",["b","-c"]]', sort: 'picks' });
        assert.deepEqual(savedQueryToRaw({}), {});
    });

    it('a saved query with a value of the wrong type is still rejected when parsed', () => {
        assert.throws(() => parseMediaSearch(savedQueryToRaw({ count: ['1'] }) as any, { allowIncludes: false }), is400);
    });
});

describe('parseAppID', () => {
    it('accepts 1 to 32 characters of a-z, 0-9 and -', () => {
        for (const id of ['a', 'session', 'true-skill', '0', 'a1-b2', 'x'.repeat(32)]) {
            assert.equal(parseAppID(id), id);
        }
    });
    it('400s on anything else', () => {
        for (const bad of ['', 'Session', 'a_b', 'a.b', 'a/b', 'a b', 'x'.repeat(33), 'é', ' a', 'a ']) {
            assert.throws(() => parseAppID(bad), is400, JSON.stringify(bad));
        }
    });
    it('400s on a value that isn\'t a string', () => {
        for (const bad of [undefined, null, 5, ['a'], { a: 1 }]) {
            assert.throws(() => parseAppID(bad), is400);
        }
    });
    it('400s on the reserved IDs, saying so', () => {
        for (const id of ['core', 'user', 'order']) {
            assert.throws(() => parseAppID(id), (err: any) => err.status === 400 && /reserved/.test(err.message), id);
        }
    });
});

describe('parseIdList', () => {
    it('parses a comma list, keeping the order', () => {
        assert.deepEqual(parseIdList('3,1,2', 10), [3, 1, 2]);
        assert.deepEqual(parseIdList('7', 10), [7]);
    });
    it('accepts exactly max ids and 400s above it', () => {
        assert.equal(parseIdList('1,2,3', 3).length, 3);
        assert.throws(() => parseIdList('1,2,3,4', 3), is400);
    });
    it('400s on bad items, empty input and repeats', () => {
        for (const bad of ['', '0', '-1', '1.5', 'a', '1,,2', '1,', ',1', '01', '1,1', '1, 2', '9007199254740993']) {
            assert.throws(() => parseIdList(bad, 10), is400, JSON.stringify(bad));
        }
    });
    it('400s on a value that isn\'t a string', () => {
        for (const bad of [undefined, 5, ['1', '2'], { a: '1' }]) {
            assert.throws(() => parseIdList(bad, 10), is400);
        }
    });
});

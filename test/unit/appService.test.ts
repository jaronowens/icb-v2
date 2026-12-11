import * as assert from 'node:assert/strict';
import { createTestDb, insertTestMedia, insertTestUser } from '../helpers';
import {
    listApps, installOrUpdateApp, reorderApps, uninstallApp, parsePurge, getAppMedia, getAppMediaItem, patchAppMedia,
    listDocuments, getDocument, putDocument, deleteDocument, parseDocumentKey,
} from '../../service/appService';

const rejectsWith = (promise: Promise<unknown>, status: number, message?: RegExp) => assert.rejects(promise, (err: any) => {
    assert.equal(err.status, status, err.message);
    if (message) {
        assert.match(err.message, message);
    }
    return true;
});

const LIMIT = 64 * 1024;

/* An object { x: "aaa..." } whose JSON is exactly `bytes` long. */
const objectOfSize = (bytes: number): Record<string, string> => {
    const overhead = Buffer.byteLength(JSON.stringify({ x: '' }));
    return { x: 'a'.repeat(bytes - overhead) };
};

describe('appService', () => {
    let db, media: number[], alice, bob;
    beforeEach(async () => {
        db = await createTestDb();
        media = await insertTestMedia(db, 4);
        alice = await insertTestUser(db, 'alice');
        bob = await insertTestUser(db, 'bob');
    });
    afterEach(async () => { await db.close(); });

    const patch = (entries: unknown, user = alice, appID = 'session') => patchAppMedia(db, user, appID, entries);
    const dataOf = (mediaID: number, user = alice, appID = 'session') => getAppMediaItem(db, user, appID, mediaID);
    const rowCount = async (table: string, where = '1') => (await db.get(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)).n;

    describe('patchAppMedia: set', () => {
        it('stores the data and returns it keyed by media ID', async () => {
            const result = await patch([{ mediaID: media[0], set: { viewed: 3, tags: ['a'], nested: { x: 1 } } }]);
            assert.deepEqual(result, { [media[0]]: { viewed: 3, tags: ['a'], nested: { x: 1 } } });
            assert.deepEqual(await dataOf(media[0]), { viewed: 3, tags: ['a'], nested: { x: 1 } });
        });

        it('shallow-merges: other keys stay, a given key is replaced whole, nested objects are not merged', async () => {
            await patch([{ mediaID: media[0], set: { a: 1, b: 2, nested: { x: 1, y: 2 } } }]);
            const result = await patch([{ mediaID: media[0], set: { b: 20, c: 30, nested: { z: 3 } } }]);
            assert.deepEqual(result[media[0]], { a: 1, b: 20, c: 30, nested: { z: 3 } });
        });

        it('removes a key when its value is null, and ignores a null for a missing key', async () => {
            await patch([{ mediaID: media[0], set: { a: 1, b: 2 } }]);
            const result = await patch([{ mediaID: media[0], set: { a: null, never: null } }]);
            assert.deepEqual(result[media[0]], { b: 2 });
            assert.deepEqual(await dataOf(media[0]), { b: 2 });
        });

        it('keeps an empty object after the last key is removed', async () => {
            await patch([{ mediaID: media[0], set: { a: 1 } }]);
            await patch([{ mediaID: media[0], set: { a: null } }]);
            assert.deepEqual(await dataOf(media[0]), {});
        });

        it('takes a batch of media in one call', async () => {
            const result = await patch([{ mediaID: media[0], set: { n: 1 } }, { mediaID: media[2], set: { n: 2 } }]);
            assert.deepEqual(result, { [media[0]]: { n: 1 }, [media[2]]: { n: 2 } });
        });

        it('keeps each app, user and media separate', async () => {
            await patch([{ mediaID: media[0], set: { n: 1 } }]);
            await patch([{ mediaID: media[0], set: { n: 2 } }], alice, 'other-app');
            await patch([{ mediaID: media[0], set: { n: 3 } }], bob);
            assert.deepEqual(await dataOf(media[0]), { n: 1 });
            assert.deepEqual(await dataOf(media[0], alice, 'other-app'), { n: 2 });
            assert.deepEqual(await dataOf(media[0], bob), { n: 3 });
            assert.deepEqual(await dataOf(media[1]), {});
        });
    });

    describe('patchAppMedia: inc', () => {
        it('treats a missing key as 0', async () => {
            assert.deepEqual((await patch([{ mediaID: media[0], inc: { count: 5 } }]))[media[0]], { count: 5 });
        });

        it('adds to an existing number, and accepts negative and fractional amounts', async () => {
            await patch([{ mediaID: media[0], set: { score: 10 } }]);
            await patch([{ mediaID: media[0], inc: { score: 5 } }]);
            await patch([{ mediaID: media[0], inc: { score: -20 } }]);
            const result = await patch([{ mediaID: media[0], inc: { score: 0.5 } }]);
            assert.deepEqual(result[media[0]], { score: -4.5 });
        });

        it('works on several keys, alongside set on other keys', async () => {
            const result = await patch([{ mediaID: media[0], set: { label: 'x' }, inc: { a: 1, b: 2 } }]);
            assert.deepEqual(result[media[0]], { label: 'x', a: 1, b: 2 });
        });

        it('400s on a key that holds something other than a number, writing nothing', async () => {
            await patch([{ mediaID: media[0], set: { name: 'x', list: [1] } }]);
            await patch([{ mediaID: media[1], set: { n: 1 } }]);
            for (const key of ['name', 'list']) {
                await rejectsWith(patch([{ mediaID: media[1], inc: { n: 1 } }, { mediaID: media[0], inc: { [key]: 1 } }]), 400, /isn't a number/);
            }
            assert.deepEqual(await dataOf(media[1]), { n: 1 });
            assert.deepEqual(await dataOf(media[0]), { name: 'x', list: [1] });
        });

        it('400s on a null amount, which is not a number', async () => {
            await rejectsWith(patch([{ mediaID: media[0], inc: { n: null } }]), 400, /finite number/);
        });

        it('400s when a key is in both set and inc of one entry', async () => {
            await rejectsWith(patch([{ mediaID: media[0], set: { n: 1 }, inc: { n: 1 } }]), 400, /both set and inc/);
            assert.equal(await rowCount('AppMediaData'), 0);
        });

        it('allows the same key in set and inc across different entries of a batch', async () => {
            const result = await patch([{ mediaID: media[0], set: { n: 1 } }, { mediaID: media[1], inc: { n: 1 } }]);
            assert.deepEqual(result, { [media[0]]: { n: 1 }, [media[1]]: { n: 1 } });
        });

        it('400s on a result that overflows to Infinity', async () => {
            await patch([{ mediaID: media[0], set: { n: Number.MAX_VALUE } }]);
            await rejectsWith(patch([{ mediaID: media[0], inc: { n: Number.MAX_VALUE } }]), 400, /too large/);
        });

        it('counts every one of many concurrent increments', async () => {
            await Promise.all(Array.from({ length: 30 }, () => patch([{ mediaID: media[0], inc: { n: 1 } }])));
            assert.deepEqual(await dataOf(media[0]), { n: 30 });
        });
    });

    describe('patchAppMedia: validation', () => {
        it('400s when the body is not an array', async () => {
            for (const body of [{}, null, undefined, 'x', { mediaID: media[0], set: { a: 1 } }]) {
                await rejectsWith(patch(body), 400, /array/);
            }
        });

        it('accepts an empty batch', async () => {
            assert.deepEqual(await patch([]), {});
        });

        it('400s on more than 5,000 entries before looking at them', async () => {
            const entries = Array.from({ length: 5001 }, () => ({ mediaID: media[0], set: { a: 1 } }));
            await rejectsWith(patch(entries), 400, /at most 5000/);
            // at exactly 5,000 the size check passes, and the repeated media ID is what fails
            await rejectsWith(patch(entries.slice(1)), 400, /more than once/);
        });

        it('lists the bad entries in the message and on the error, writing nothing', async () => {
            const body = [
                { mediaID: media[0], set: { a: 1 } },
                { mediaID: media[1] },
                { mediaID: media[2], set: 'x' },
                { mediaID: media[2], unknown: 1 },
                { set: { a: 1 } },
                7,
            ];
            await assert.rejects(patch(body), (err: any) => {
                assert.equal(err.status, 400);
                assert.deepEqual(err.entries.map(entry => entry.index), [1, 2, 3, 4, 5]);
                assert.ok(err.message.includes(JSON.stringify(err.entries)));
                return true;
            });
            assert.equal(await rowCount('AppMediaData'), 0);
        });

        it('400s on media that doesn\'t exist, reported by index, writing nothing', async () => {
            await assert.rejects(patch([{ mediaID: media[0], set: { a: 1 } }, { mediaID: 99999, set: { a: 1 } }]), (err: any) => {
                assert.equal(err.status, 400);
                assert.deepEqual(err.entries, [{ index: 1, mediaID: 99999, error: 'media not found' }]);
                return true;
            });
            assert.equal(await rowCount('AppMediaData'), 0);
        });

        it('400s on a duplicate media ID in one batch', async () => {
            await rejectsWith(patch([{ mediaID: media[0], set: { a: 1 } }, { mediaID: media[0], set: { b: 1 } }]), 400, /more than once/);
        });

        it('400s on bad media IDs', async () => {
            for (const mediaID of [0, -1, 1.5, '1', null]) {
                await rejectsWith(patch([{ mediaID, set: { a: 1 } }]), 400);
            }
        });

        it('shows at most 20 bad entries', async () => {
            const body = Array.from({ length: 30 }, (_, i) => ({ mediaID: media[0] + i, nothing: true }));
            await assert.rejects(patch(body), (err: any) => {
                assert.equal(err.entries.length, 20);
                assert.match(err.message, /10 more/);
                return true;
            });
        });

        it('400s on top-level $ keys and __proto__ in set and inc, but allows them nested', async () => {
            await rejectsWith(patch([{ mediaID: media[0], set: { $gt: 1 } }]), 400, /\$/);
            await rejectsWith(patch([{ mediaID: media[0], set: { $: 1 } }]), 400, /\$/);
            await rejectsWith(patch([{ mediaID: media[0], inc: { $n: 1 } }]), 400, /\$/);
            await rejectsWith(patch([{ mediaID: media[0], set: JSON.parse('{"__proto__": {"polluted": true}}') }]), 400, /__proto__/);
            assert.equal(({} as any).polluted, undefined);
            const result = await patch([{ mediaID: media[0], set: { nested: { $ok: 1, deeper: { $also: 2 } } } }]);
            assert.deepEqual(result[media[0]], { nested: { $ok: 1, deeper: { $also: 2 } } });
        });

        it('re-checks the merged data, naming the entry', async () => {
            // can't happen through the API; a stored object with a $ key is planted to reach the check after the merge
            await db.run('INSERT INTO AppMediaData (userID, appID, mediaID, data, updatedAt) VALUES (?, ?, ?, ?, 0)', [alice.id, 'session', media[0], '{"$bad":1}']);
            await rejectsWith(patch([{ mediaID: media[1], set: { a: 1 } }, { mediaID: media[0], set: { a: 1 } }]), 400, /Entry 1/);
            assert.equal(await rowCount('AppMediaData'), 1);
        });
    });

    describe('the 64 KiB limit', () => {
        it('accepts data of exactly 64 KiB and rejects one byte more with a 413, writing nothing', async () => {
            await patch([{ mediaID: media[0], set: objectOfSize(LIMIT) }]);
            assert.equal(Buffer.byteLength(JSON.stringify(await dataOf(media[0]))), LIMIT);
            await rejectsWith(patch([{ mediaID: media[1], set: objectOfSize(LIMIT + 1) }]), 413, /64 KiB/);
            assert.equal(await rowCount('AppMediaData'), 1);
        });

        it('measures bytes, not characters', async () => {
            // 3 bytes each in UTF-8
            await rejectsWith(patch([{ mediaID: media[0], set: { x: '€'.repeat(Math.ceil(LIMIT / 3)) } }]), 413);
        });

        it('checks the size after merging, so many small sets add up', async () => {
            const chunkSize = 20 * 1024;
            for (const key of ['a', 'b', 'c']) {
                await patch([{ mediaID: media[0], set: { [key]: 'x'.repeat(chunkSize) } }]);
            }
            await rejectsWith(patch([{ mediaID: media[0], set: { d: 'x'.repeat(chunkSize) } }]), 413);
            // nothing from the failed call is stored, and the data can still be shrunk
            assert.deepEqual(Object.keys(await dataOf(media[0])).sort(), ['a', 'b', 'c']);
            await patch([{ mediaID: media[0], set: { a: null, d: 'x'.repeat(chunkSize) } }]);
        });

        it('rolls back the other entries of a batch when one is too big, naming the entry', async () => {
            await rejectsWith(patch([
                { mediaID: media[0], set: { ok: 1 } },
                { mediaID: media[1], set: objectOfSize(LIMIT + 10) },
            ]), 413, /Entry 1/);
            assert.equal(await rowCount('AppMediaData'), 0);
        });

        it('applies to settings and to documents', async () => {
            await installOrUpdateApp(db, alice, 'big', { settings: objectOfSize(LIMIT) });
            await rejectsWith(installOrUpdateApp(db, alice, 'big', { settings: objectOfSize(LIMIT + 1) }), 413);
            await putDocument(db, alice, 'big', 'doc', objectOfSize(LIMIT));
            await rejectsWith(putDocument(db, alice, 'big', 'doc', objectOfSize(LIMIT + 1)), 413);
            // a bare string is measured with its quotes
            await putDocument(db, alice, 'big', 'str', 'a'.repeat(LIMIT - 2));
            await rejectsWith(putDocument(db, alice, 'big', 'str2', 'a'.repeat(LIMIT - 1)), 413);
        });
    });

    describe('app IDs', () => {
        it('rejects invalid and reserved app IDs everywhere', async () => {
            for (const appID of ['Session', 'a_b', '', 'x'.repeat(33), 'core', 'user', 'order', 'a/b', '..']) {
                await rejectsWith(patchAppMedia(db, alice, appID, []), 400);
                await rejectsWith(getAppMedia(db, alice, appID, {}), 400);
                await rejectsWith(getAppMediaItem(db, alice, appID, media[0]), 400);
                await rejectsWith(installOrUpdateApp(db, alice, appID, {}), 400);
                await rejectsWith(uninstallApp(db, alice, appID, true), 400);
                await rejectsWith(listDocuments(db, alice, appID, {}), 400);
                await rejectsWith(getDocument(db, alice, appID, 'k'), 400);
                await rejectsWith(putDocument(db, alice, appID, 'k', 1), 400);
                await rejectsWith(deleteDocument(db, alice, appID, 'k'), 400);
            }
        });

        it('accepts a 32-character ID', async () => {
            const { created } = await installOrUpdateApp(db, alice, 'x'.repeat(32), {});
            assert.equal(created, true);
        });
    });

    describe('document keys', () => {
        const label = (key: string) => JSON.stringify(key.length > 20 ? `${key.slice(0, 8)}...(${key.length})` : key);
        const good = ['a', 'a/b', 'a/b/c.json', 'with_underscore', 'v1.2', 'a-b', '...', 'a..b', '.hidden', 'x'.repeat(128), '0'];
        for (const key of good) {
            it(`accepts ${label(key)}`, () => {
                assert.equal(parseDocumentKey(key), key);
            });
        }
        const bad = [
            '', '/', '/a', 'a/', 'a//b', '.', '..', 'a/./b', 'a/../b', '../a', 'a/..', 'A', 'a b', 'a?b', 'a#b', 'a\\b', 'é',
            'x'.repeat(129), 'a%2Fb', 'a\n',
        ];
        for (const key of bad) {
            it(`rejects ${label(key)}`, async () => {
                assert.throws(() => parseDocumentKey(key), (err: any) => err.status === 400);
                await rejectsWith(putDocument(db, alice, 'session', key, 1), 400);
            });
        }
        it('rejects a key that isn\'t a string', () => {
            for (const key of [undefined, null, 5, ['a']]) {
                assert.throws(() => parseDocumentKey(key), (err: any) => err.status === 400);
            }
        });
    });

    describe('documents', () => {
        it('creates, reads, replaces and deletes, keeping createdAt and moving updatedAt on', async () => {
            const created = await putDocument(db, alice, 'session', 'saves/slot-1', { level: 3 });
            assert.equal(created.created, true);
            assert.deepEqual(Object.keys(created.document).sort(), ['createdAt', 'data', 'key', 'updatedAt']);
            assert.deepEqual(created.document.data, { level: 3 });
            await new Promise(resolve => setTimeout(resolve, 5));
            const replaced = await putDocument(db, alice, 'session', 'saves/slot-1', [1, 2]);
            assert.equal(replaced.created, false);
            assert.deepEqual(replaced.document.data, [1, 2]);
            assert.equal(replaced.document.createdAt, created.document.createdAt);
            assert.ok(replaced.document.updatedAt > created.document.updatedAt);
            await deleteDocument(db, alice, 'session', 'saves/slot-1');
            await rejectsWith(getDocument(db, alice, 'session', 'saves/slot-1'), 404);
            await rejectsWith(deleteDocument(db, alice, 'session', 'saves/slot-1'), 404);
        });

        it('stores any JSON value, falsy ones included', async () => {
            const values = ['text', 0, false, null, [], {}, 12.5, [{ a: 1 }]];
            for (const [i, value] of values.entries()) {
                await putDocument(db, alice, 'session', `v${i}`, value);
                assert.deepEqual((await getDocument(db, alice, 'session', `v${i}`)).data, value);
            }
        });

        it('400s on an undefined value (no body)', async () => {
            await rejectsWith(putDocument(db, alice, 'session', 'k', undefined), 400, /JSON value/);
        });

        it('refuses top-level $ keys in an object document, but not nested ones or ones inside an array', async () => {
            await rejectsWith(putDocument(db, alice, 'session', 'k', { $set: 1 }), 400, /\$/);
            await putDocument(db, alice, 'session', 'k', { nested: { $ok: 1 } });
            await putDocument(db, alice, 'session', 'arr', [{ $ok: 1 }]);
        });

        it('lists keys sorted with updatedAt, filtered by prefix', async () => {
            for (const key of ['b', 'a/2', 'a/1', 'ab', 'c/d']) {
                await putDocument(db, alice, 'session', key, 1);
            }
            await putDocument(db, bob, 'session', 'a/bob', 1);
            await putDocument(db, alice, 'other', 'a/other', 1);
            const keys = async (query: object) => (await listDocuments(db, alice, 'session', query)).map(item => item.key);
            assert.deepEqual(await keys({}), ['a/1', 'a/2', 'ab', 'b', 'c/d']);
            assert.deepEqual(await keys({ prefix: 'a/' }), ['a/1', 'a/2']);
            assert.deepEqual(await keys({ prefix: 'a' }), ['a/1', 'a/2', 'ab']);
            assert.deepEqual(await keys({ prefix: 'zzz' }), []);
            assert.deepEqual(await keys({ prefix: '' }), ['a/1', 'a/2', 'ab', 'b', 'c/d']);
            const [first] = await listDocuments(db, alice, 'session', {});
            assert.deepEqual(Object.keys(first), ['key', 'updatedAt']);
        });

        it('treats _ in a prefix literally, and rejects % and other characters a key can\'t have', async () => {
            await putDocument(db, alice, 'session', 'a_b', 1);
            await putDocument(db, alice, 'session', 'axb', 1);
            assert.deepEqual((await listDocuments(db, alice, 'session', { prefix: 'a_' })).map(item => item.key), ['a_b']);
            await rejectsWith(listDocuments(db, alice, 'session', { prefix: 'a%' }), 400);
        });

        it('400s on unknown or repeated list parameters and on a prefix over 128 characters', async () => {
            await rejectsWith(listDocuments(db, alice, 'session', { other: 'x' }), 400, /Unknown parameter/);
            await rejectsWith(listDocuments(db, alice, 'session', { prefix: ['a', 'b'] }), 400);
            await rejectsWith(listDocuments(db, alice, 'session', { prefix: 'a'.repeat(129) }), 400);
        });

        it('keeps users and apps apart', async () => {
            await putDocument(db, alice, 'session', 'k', 'alice');
            await putDocument(db, bob, 'session', 'k', 'bob');
            await putDocument(db, alice, 'other', 'k', 'other');
            assert.equal((await getDocument(db, alice, 'session', 'k')).data, 'alice');
            assert.equal((await getDocument(db, bob, 'session', 'k')).data, 'bob');
            assert.equal((await getDocument(db, alice, 'other', 'k')).data, 'other');
            await deleteDocument(db, bob, 'session', 'k');
            assert.equal((await getDocument(db, alice, 'session', 'k')).data, 'alice');
        });
    });

    describe('installed apps', () => {
        it('installs enabled with empty settings at the end of the list', async () => {
            const first = await installOrUpdateApp(db, alice, 'one', {});
            const second = await installOrUpdateApp(db, alice, 'two', { settings: { a: 1 }, enabled: false });
            assert.equal(first.created, true);
            assert.equal(first.app.enabled, true);
            assert.deepEqual(first.app.settings, {});
            assert.equal(second.app.enabled, false);
            assert.deepEqual((await listApps(db, alice)).map(app => app.appID), ['one', 'two']);
            assert.deepEqual(await listApps(db, bob), []);
        });

        it('updates: settings are replaced whole, enabled changes only when given, updatedAt moves on', async () => {
            const { app: first } = await installOrUpdateApp(db, alice, 'one', { settings: { a: 1, b: 2 } });
            const { app, created } = await installOrUpdateApp(db, alice, 'one', { settings: { c: 3 } });
            assert.equal(created, false);
            assert.deepEqual(app.settings, { c: 3 });
            assert.equal(app.enabled, true);
            assert.equal(app.createdAt, first.createdAt);
            assert.ok(app.updatedAt > first.updatedAt);
            const off = await installOrUpdateApp(db, alice, 'one', { enabled: false });
            assert.equal(off.app.enabled, false);
            assert.deepEqual(off.app.settings, { c: 3 });
            assert.equal((await installOrUpdateApp(db, alice, 'one', {})).app.enabled, false);
        });

        it('400s on bad bodies', async () => {
            const bodies = [undefined, null, [], 'x', { enabled: 'yes' }, { enabled: 1 }, { settings: [] }, { settings: 'x' }, { settings: null }, { other: 1 }];
            for (const body of bodies) {
                await rejectsWith(installOrUpdateApp(db, alice, 'one', body), 400);
            }
            await rejectsWith(installOrUpdateApp(db, alice, 'one', { settings: { $x: 1 } }), 400);
            assert.deepEqual(await listApps(db, alice), []);
        });

        it('reorders to a permutation, and 400s on anything else', async () => {
            for (const id of ['a', 'b', 'c']) {
                await installOrUpdateApp(db, alice, id, {});
            }
            await installOrUpdateApp(db, bob, 'bob-app', {});
            await reorderApps(db, alice, { order: ['c', 'a', 'b'] });
            assert.deepEqual((await listApps(db, alice)).map(app => app.appID), ['c', 'a', 'b']);
            const wrong = [['a', 'b'], ['a', 'b', 'c', 'd'], ['a', 'a', 'b'], ['a', 'b', 'bob-app'], 'abc', ['a', 'b', 'Core']];
            for (const order of wrong) {
                await rejectsWith(reorderApps(db, alice, { order }), 400);
            }
            await rejectsWith(reorderApps(db, alice, {}), 400);
            await rejectsWith(reorderApps(db, alice, undefined), 400);
            await rejectsWith(reorderApps(db, alice, { order: ['a', 'b', 'c'], extra: 1 }), 400);
            assert.deepEqual((await listApps(db, alice)).map(app => app.appID), ['c', 'a', 'b']);
            assert.deepEqual((await listApps(db, bob)).map(app => app.appID), ['bob-app']);
        });

        it('puts a reinstalled app at the end', async () => {
            for (const id of ['a', 'b']) {
                await installOrUpdateApp(db, alice, id, {});
            }
            await uninstallApp(db, alice, 'a', false);
            await installOrUpdateApp(db, alice, 'a', {});
            assert.deepEqual((await listApps(db, alice)).map(app => app.appID), ['b', 'a']);
        });
    });

    describe('uninstalling', () => {
        beforeEach(async () => {
            await installOrUpdateApp(db, alice, 'session', {});
            await patch([{ mediaID: media[0], set: { a: 1 } }]);
            await putDocument(db, alice, 'session', 'doc', 1);
            await patch([{ mediaID: media[0], set: { a: 2 } }], bob);
            await patch([{ mediaID: media[0], set: { a: 3 } }], alice, 'other');
            await putDocument(db, bob, 'session', 'doc', 2);
        });

        it('404s when the app isn\'t installed, without purge', async () => {
            await rejectsWith(uninstallApp(db, alice, 'nope', false), 404);
            await rejectsWith(uninstallApp(db, bob, 'session', false), 404);
            assert.equal(await rowCount('AppMediaData'), 3);
        });

        it('keeps the data when uninstalling without purge', async () => {
            await uninstallApp(db, alice, 'session', false);
            assert.deepEqual(await listApps(db, alice), []);
            assert.deepEqual(await dataOf(media[0]), { a: 1 });
            assert.equal((await getDocument(db, alice, 'session', 'doc')).data, 1);
        });

        it('purge deletes this user\'s data and documents for that app only', async () => {
            await uninstallApp(db, alice, 'session', true);
            assert.deepEqual(await dataOf(media[0]), {});
            await rejectsWith(getDocument(db, alice, 'session', 'doc'), 404);
            assert.deepEqual(await dataOf(media[0], bob), { a: 2 });
            assert.deepEqual(await dataOf(media[0], alice, 'other'), { a: 3 });
            assert.equal((await getDocument(db, bob, 'session', 'doc')).data, 2);
        });

        it('purge succeeds for an app that isn\'t installed, and for one with no data', async () => {
            await uninstallApp(db, alice, 'other', true);
            assert.deepEqual(await dataOf(media[0], alice, 'other'), {});
            assert.deepEqual(await dataOf(media[0]), { a: 1 });
            await uninstallApp(db, alice, 'never-existed', true);
        });

        it('parsePurge reads true and false, and rejects anything else', () => {
            assert.equal(parsePurge({}), false);
            assert.equal(parsePurge({ purge: 'false' }), false);
            assert.equal(parsePurge({ purge: 'true' }), true);
            for (const query of [{ purge: '1' }, { purge: 'TRUE' }, { purge: ['true'] }, { other: 'x' }]) {
                assert.throws(() => parsePurge(query), (err: any) => err.status === 400);
            }
        });
    });

    describe('reading app media', () => {
        beforeEach(async () => {
            await patch([
                { mediaID: media[0], set: { a: 1 } }, { mediaID: media[2], set: { a: 3 } }, { mediaID: media[3], set: { a: 4 } },
            ]);
        });

        it('returns every requested id, with {} for those without data', async () => {
            const result = await getAppMedia(db, alice, 'session', { ids: `${media[3]},${media[1]},${media[0]}` });
            assert.deepEqual(result, { [media[3]]: { a: 4 }, [media[1]]: {}, [media[0]]: { a: 1 } });
        });

        it('400s on an id with no Media row, and on bad id lists', async () => {
            await rejectsWith(getAppMedia(db, alice, 'session', { ids: `${media[0]},99999` }), 400, /99999/);
            for (const ids of ['', 'a', '1,1', '0', '1,,2']) {
                await rejectsWith(getAppMedia(db, alice, 'session', { ids }), 400);
            }
            await rejectsWith(getAppMedia(db, alice, 'session', { ids: Array.from({ length: 5001 }, (_, i) => i + 1).join(',') }), 400, /at most/);
        });

        it('400s when ids is combined with limit or after, and on unknown parameters', async () => {
            await rejectsWith(getAppMedia(db, alice, 'session', { ids: String(media[0]), limit: '1' }), 400);
            await rejectsWith(getAppMedia(db, alice, 'session', { ids: String(media[0]), after: '1' }), 400);
            await rejectsWith(getAppMedia(db, alice, 'session', { page: '1' }), 400, /Unknown parameter/);
            await rejectsWith(getAppMedia(db, alice, 'session', { ids: ['1', '2'] }), 400);
        });

        it('pages by media ID, giving every entry exactly once', async () => {
            const seen: string[] = [];
            let after: string | undefined;
            let pages = 0;
            for (;;) {
                const query: Record<string, string> = { limit: '2' };
                if (after !== undefined) {
                    query.after = after;
                }
                const page: any = await getAppMedia(db, alice, 'session', query);
                pages++;
                seen.push(...Object.keys(page.items));
                if (page.next === null) {
                    break;
                }
                assert.equal(Object.keys(page.items).length, 2);
                assert.equal(page.next, Number(Object.keys(page.items).pop()));
                after = String(page.next);
            }
            assert.deepEqual(seen, [media[0], media[2], media[3]].map(String));
            assert.equal(pages, 2);
        });

        it('returns next: null when the last page is exactly full', async () => {
            const page: any = await getAppMedia(db, alice, 'session', { limit: '3' });
            assert.equal(Object.keys(page.items).length, 3);
            assert.equal(page.next, null);
        });

        it('defaults to a page of 500 and validates limit and after', async () => {
            const page: any = await getAppMedia(db, alice, 'session', {});
            assert.equal(Object.keys(page.items).length, 3);
            assert.equal(page.next, null);
            for (const query of [{ limit: '0' }, { limit: '5001' }, { limit: '-1' }, { limit: 'x' }, { after: '-1' }, { after: 'x' }, { limit: '1.5' }]) {
                await rejectsWith(getAppMedia(db, alice, 'session', query), 400);
            }
            await getAppMedia(db, alice, 'session', { limit: '5000', after: '0' });
        });

        it('only pages the caller\'s own data for that app', async () => {
            await patch([{ mediaID: media[1], set: { b: 1 } }], bob);
            await patch([{ mediaID: media[1], set: { c: 1 } }], alice, 'other');
            const page: any = await getAppMedia(db, alice, 'session', {});
            assert.deepEqual(Object.keys(page.items), [media[0], media[2], media[3]].map(String));
            assert.deepEqual((await getAppMedia(db, bob, 'session', {}) as any).items, { [media[1]]: { b: 1 } });
        });

        it('getAppMediaItem gives {} for no data and 404s for a media that doesn\'t exist', async () => {
            assert.deepEqual(await getAppMediaItem(db, alice, 'session', media[1]), {});
            await rejectsWith(getAppMediaItem(db, alice, 'session', 99999), 404);
        });
    });
});

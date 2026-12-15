import * as assert from 'node:assert/strict';
import { createTestDb, insertTestMedia, insertTestUser } from '../helpers';
import {
    getUserMedia, applyUserMediaChanges, deleteUserDataForMedia, deleteUserDataForUser, MAX_BATCH,
} from '../../service/userMediaService';
import { writeHydrusRecord, getHydrusRecords, setHydrusConnection, getHydrusConnection } from '../../repository/hydrus';
import { withTransaction } from '../../util/transaction';

/* Rejects with an http-errors 400 whose list of bad entries (err.errors) matches `expected` on index and mediaID. */
const rejectsEntries = async (promise: Promise<unknown>, expected: { index: number, mediaID: unknown, error?: RegExp }[]) => {
    await assert.rejects(promise, (err: any) => {
        assert.equal(err.status, 400);
        assert.deepEqual(err.errors.map(({ index, mediaID }) => ({ index, mediaID })), expected.map(({ index, mediaID }) => ({ index, mediaID })));
        expected.forEach(({ error }, i) => error && assert.match(err.errors[i].error, error));
        // the error handler in app.ts only sends the message, so the entries have to be in it
        assert.match(err.message, /nothing was saved/);
        assert.ok(err.message.includes(JSON.stringify(err.errors)));
        return true;
    });
};

const rejects400 = (promise: Promise<unknown>, message?: RegExp) => assert.rejects(promise, (err: any) => {
    assert.equal(err.status, 400);
    if (message) {
        assert.match(err.message, message);
    }
    return true;
});

describe('userMediaService', () => {
    let db, media: number[], alice, bob;
    beforeEach(async () => {
        db = await createTestDb();
        media = await insertTestMedia(db, 4);
        alice = await insertTestUser(db, 'alice');
        bob = await insertTestUser(db, 'bob');
    });
    afterEach(async () => { await db.close(); });

    const rowCount = async (table: string, where = '1') => (await db.get(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)).n;

    describe('getUserMedia', () => {
        it('returns the defaults for media the user hasn\'t touched', async () => {
            assert.deepEqual(await getUserMedia(db, alice, [media[0]]), [{ mediaID: media[0], rating: null, reaction: null, views: 0, chances: 0, picks: 0 }]);
        });

        it('keeps the order asked for and mixes touched and untouched media', async () => {
            await applyUserMediaChanges(db, alice, [{ mediaID: media[2], rating: 4 }]);
            const got = await getUserMedia(db, alice, [media[3], media[2], media[0]]);
            assert.deepEqual(got.map(item => item.mediaID), [media[3], media[2], media[0]]);
            assert.deepEqual(got.map(item => item.rating), [null, 4, null]);
        });

        it('400s on media that doesn\'t exist, naming the ids', async () => {
            await rejects400(getUserMedia(db, alice, [media[0], 9999]), /9999/);
        });

        it('only reads the caller\'s rows', async () => {
            await applyUserMediaChanges(db, bob, [{ mediaID: media[0], rating: 5, inc: { views: 3 } }]);
            assert.deepEqual((await getUserMedia(db, alice, [media[0]]))[0], { mediaID: media[0], rating: null, reaction: null, views: 0, chances: 0, picks: 0 });
        });
    });

    describe('applyUserMediaChanges', () => {
        it('sets and clears rating and reaction, keeping fields that are left out', async () => {
            const id = media[0];
            let [row] = await applyUserMediaChanges(db, alice, [{ mediaID: id, rating: 3, reaction: 'like' }]);
            assert.deepEqual(row, { mediaID: id, rating: 3, reaction: 'like', views: 0, chances: 0, picks: 0 });
            [row] = await applyUserMediaChanges(db, alice, [{ mediaID: id, reaction: 'dislike' }]);
            assert.deepEqual(row, { mediaID: id, rating: 3, reaction: 'dislike', views: 0, chances: 0, picks: 0 });
            [row] = await applyUserMediaChanges(db, alice, [{ mediaID: id, rating: null }]);
            assert.deepEqual(row, { mediaID: id, rating: null, reaction: 'dislike', views: 0, chances: 0, picks: 0 });
            [row] = await applyUserMediaChanges(db, alice, [{ mediaID: id, reaction: null, rating: 0 }]);
            assert.deepEqual(row, { mediaID: id, rating: 0, reaction: null, views: 0, chances: 0, picks: 0 });
        });

        it('increments views, chances and picks, adding to what is there', async () => {
            const id = media[1];
            await applyUserMediaChanges(db, alice, [{ mediaID: id, inc: { views: 2 } }]);
            await applyUserMediaChanges(db, alice, [{ mediaID: id, inc: { picks: 1, views: 3, chances: 2 } }]);
            const [row] = await applyUserMediaChanges(db, alice, [{ mediaID: id, inc: { picks: 10000, chances: 4 } }]);
            assert.deepEqual(row, { mediaID: id, rating: null, reaction: null, views: 5, chances: 6, picks: 10001 });
        });

        it('creates a row from a chances increment alone, leaving the other counters at 0', async () => {
            const [row] = await applyUserMediaChanges(db, alice, [{ mediaID: media[2], inc: { chances: 1 } }]);
            assert.deepEqual(row, { mediaID: media[2], rating: null, reaction: null, views: 0, chances: 1, picks: 0 });
        });

        it('returns the rows in batch order and applies the whole batch', async () => {
            const got = await applyUserMediaChanges(db, alice, [
                { mediaID: media[2], rating: 1 }, { mediaID: media[0], rating: 2 }, { mediaID: media[1], inc: { views: 1 } },
            ]);
            assert.deepEqual(got.map(row => row.mediaID), [media[2], media[0], media[1]]);
            assert.deepEqual(got.map(row => row.rating), [1, 2, null]);
            assert.equal(await rowCount('UserMedia'), 3);
        });

        it('keeps createdAt and moves updatedAt forward', async () => {
            await applyUserMediaChanges(db, alice, [{ mediaID: media[0], rating: 1 }]);
            const first = await db.get('SELECT createdAt, updatedAt FROM UserMedia');
            await new Promise(resolve => setTimeout(resolve, 5));
            await applyUserMediaChanges(db, alice, [{ mediaID: media[0], rating: 2 }]);
            const second = await db.get('SELECT createdAt, updatedAt FROM UserMedia');
            assert.equal(second.createdAt, first.createdAt);
            assert.ok(second.updatedAt > first.updatedAt);
        });

        it('writes only the caller\'s rows', async () => {
            await applyUserMediaChanges(db, alice, [{ mediaID: media[0], rating: 5, inc: { picks: 1 } }]);
            await applyUserMediaChanges(db, bob, [{ mediaID: media[0], rating: 1, inc: { picks: 4 } }]);
            assert.deepEqual(await db.all('SELECT userID, rating, picks FROM UserMedia ORDER BY userID'), [
                { userID: alice.id, rating: 5, picks: 1 }, { userID: bob.id, rating: 1, picks: 4 },
            ]);
        });

        it('keeps a row when its values return to the defaults', async () => {
            await applyUserMediaChanges(db, alice, [{ mediaID: media[0], rating: 2 }]);
            await applyUserMediaChanges(db, alice, [{ mediaID: media[0], rating: null }]);
            assert.equal(await rowCount('UserMedia'), 1);
        });

        it('accepts an empty batch and a batch of exactly the maximum size', async () => {
            assert.deepEqual(await applyUserMediaChanges(db, alice, []), []);
            const extra = await insertTestMedia(db, MAX_BATCH - media.length);
            const ids = [...media, ...extra];
            assert.equal(ids.length, MAX_BATCH);
            const got = await applyUserMediaChanges(db, alice, ids.map(mediaID => ({ mediaID, rating: 1 })));
            assert.equal(got.length, MAX_BATCH);
            assert.equal(await rowCount('UserMedia'), MAX_BATCH);
        });

        it('400s on a batch over the maximum size, writing nothing', async () => {
            const body = Array.from({ length: MAX_BATCH + 1 }, (_, i) => ({ mediaID: media[0] + i, rating: 1 }));
            await rejects400(applyUserMediaChanges(db, alice, body), /at most/);
            assert.equal(await rowCount('UserMedia'), 0);
        });

        for (const [label, body] of [
            ['an object', { mediaID: 1, rating: 1 }], ['null', null], ['a string', 'x'], ['undefined', undefined],
        ] as [string, unknown][]) {
            it(`400s when the body is ${label}, not an array`, async () => {
                await rejects400(applyUserMediaChanges(db, alice, body), /array/);
            });
        }

        describe('validation errors', () => {
            it('lists every bad entry with its index and mediaID, and the good ones are not written', async () => {
                const [spare] = await insertTestMedia(db, 1);
                const body = [
                    { mediaID: media[0], rating: 3 },
                    { mediaID: media[1], rating: 6 },
                    { mediaID: media[2], reaction: 'meh' },
                    'nope',
                    { rating: 1 },
                    { mediaID: media[3], bogus: true },
                    { mediaID: 9999, rating: 1 },
                    { mediaID: spare },
                ];
                await rejectsEntries(applyUserMediaChanges(db, alice, body), [
                    { index: 1, mediaID: media[1], error: /rating/ },
                    { index: 2, mediaID: media[2], error: /reaction/ },
                    { index: 3, mediaID: null, error: /object/ },
                    { index: 4, mediaID: null, error: /mediaID/ },
                    { index: 5, mediaID: media[3], error: /bogus/ },
                    { index: 6, mediaID: 9999, error: /no media/ },
                    { index: 7, mediaID: spare, error: /nothing to change/ },
                ]);
                assert.equal(await rowCount('UserMedia'), 0);
            });

            it('400s on a duplicate media ID in one batch, pointing at the repeat', async () => {
                await rejectsEntries(
                    applyUserMediaChanges(db, alice, [
                        { mediaID: media[0], rating: 1 }, { mediaID: media[1], rating: 1 }, { mediaID: media[0], inc: { views: 1 } },
                    ]),
                    [{ index: 2, mediaID: media[0], error: /more than once/ }]
                );
                assert.equal(await rowCount('UserMedia'), 0);
            });

            it('reports a duplicate even when the first entry was itself bad', async () => {
                await rejectsEntries(
                    applyUserMediaChanges(db, alice, [{ mediaID: media[0], rating: 9 }, { mediaID: media[0], rating: 1 }]),
                    [{ index: 0, mediaID: media[0] }, { index: 1, mediaID: media[0], error: /more than once/ }]
                );
            });

            it('rejects a bad media ID of any kind', async () => {
                for (const mediaID of [0, -1, 1.5, '1', null, '', Number.MAX_SAFE_INTEGER + 2]) {
                    await rejectsEntries(applyUserMediaChanges(db, alice, [{ mediaID, rating: 1 }]), [{ index: 0, mediaID }]);
                }
            });

            for (const [label, change] of [
                ['a rating above 5', { rating: 6 }],
                ['a rating below 0', { rating: -1 }],
                ['a fractional rating', { rating: 2.5 }],
                ['a string rating', { rating: '3' }],
                ['a reaction in the wrong case', { reaction: 'Like' }],
                ['a numeric reaction', { reaction: 1 }],
                ['inc as a number', { inc: 1 }],
                ['inc as null', { inc: null }],
                ['inc as an array', { inc: [1] }],
                ['an unknown inc key', { inc: { clicks: 1 } }],
                ['an empty entry', {}],
                ['an empty inc', { inc: {} }],
                ['a string inc value', { inc: { views: '1' } }],
                ['chances set directly', { chances: 3 }],
                ['a chances decrease', { inc: { chances: -1 } }],
            ] as [string, Record<string, unknown>][]) {
                it(`rejects ${label}, writing nothing`, async () => {
                    await rejectsEntries(
                        applyUserMediaChanges(db, alice, [{ mediaID: media[0], rating: 1 }, { mediaID: media[1], ...change }]),
                        [{ index: 1, mediaID: media[1] }]
                    );
                    assert.equal(await rowCount('UserMedia'), 0);
                });
            }

            it('accepts every rating from 0 to 5', async () => {
                for (const rating of [0, 1, 2, 3, 4, 5]) {
                    const [row] = await applyUserMediaChanges(db, alice, [{ mediaID: media[0], rating }]);
                    assert.equal(row.rating, rating);
                }
            });

            it('shows at most 20 bad entries and says how many more there were', async () => {
                const body = Array.from({ length: 25 }, () => ({ mediaID: media[0] + 1000, rating: 1 }));
                body.forEach((entry, i) => { entry.mediaID += i; });
                await assert.rejects(applyUserMediaChanges(db, alice, body), (err: any) => {
                    assert.equal(err.status, 400);
                    assert.equal(err.errors.length, 20);
                    assert.match(err.message, /25 invalid entries/);
                    assert.match(err.message, /5 more not shown/);
                    return true;
                });
            });
        });

        it('names every allowed inc key, chances included, when one is unknown', async () => {
            await rejectsEntries(
                applyUserMediaChanges(db, alice, [{ mediaID: media[0], inc: { clicks: 1 } }]),
                [{ index: 0, mediaID: media[0], error: /allowed keys: views, chances, picks/ }]
            );
        });

        describe('inc limits', () => {
            for (const key of ['views', 'chances', 'picks']) {
                for (const value of [0, -1, 1.5, 10001, '5', null, Infinity]) {
                    it(`rejects inc.${key} = ${String(value)}`, async () => {
                        await rejectsEntries(applyUserMediaChanges(db, alice, [{ mediaID: media[0], inc: { [key]: value } }]), [{ index: 0, mediaID: media[0], error: new RegExp(`inc.${key}`) }]);
                        assert.equal(await rowCount('UserMedia'), 0);
                    });
                }
                for (const value of [1, 10000]) {
                    it(`accepts inc.${key} = ${value}`, async () => {
                        const [row] = await applyUserMediaChanges(db, alice, [{ mediaID: media[0], inc: { [key]: value } }]);
                        assert.equal(row[key], value);
                    });
                }
            }
        });

        it('rolls back the whole batch if a write fails partway', async () => {
            // a CHECK failure can't be reached through validation, so break a table to make the 3rd write fail
            await db.run('CREATE TRIGGER fail_third BEFORE INSERT ON UserMedia WHEN NEW.mediaID = ' + media[2] + " BEGIN SELECT RAISE(ABORT, 'boom'); END");
            await assert.rejects(applyUserMediaChanges(db, alice, media.slice(0, 4).map(mediaID => ({ mediaID, rating: 1 }))), /boom/);
            assert.equal(await rowCount('UserMedia'), 0);
            // the connection is usable afterwards
            await db.run('DROP TRIGGER fail_third');
            assert.equal((await applyUserMediaChanges(db, alice, [{ mediaID: media[0], rating: 2 }]))[0].rating, 2);
        });

        it('counts every increment of concurrent batches', async () => {
            await Promise.all(Array.from({ length: 25 }, () => applyUserMediaChanges(db, alice, [{ mediaID: media[0], inc: { picks: 1, views: 2, chances: 3 } }])));
            assert.deepEqual((await getUserMedia(db, alice, [media[0]]))[0], { mediaID: media[0], rating: null, reaction: null, views: 50, chances: 75, picks: 25 });
        });
    });

    describe('cleanup', () => {
        /* Rows for both users across media and every user-data table. */
        const populate = async () => {
            for (const user of [alice, bob]) {
                await applyUserMediaChanges(db, user, media.slice(0, 3).map(mediaID => ({ mediaID, rating: 3, inc: { picks: 1 } })));
                for (const mediaID of media.slice(0, 3)) {
                    await db.run('INSERT INTO AppMediaData (userID, appID, mediaID, data, updatedAt) VALUES (?, ?, ?, ?, 0)', [user.id, 'session', mediaID, '{"a":1}']);
                }
                await db.run('INSERT INTO UserApps (userID, appID, enabled, position, settings, createdAt, updatedAt) VALUES (?, ?, 1, 0, ?, 0, 0)', [user.id, 'session', '{}']);
                await db.run('INSERT INTO AppDocuments (userID, appID, key, data, createdAt, updatedAt) VALUES (?, ?, ?, ?, 0, 0)', [user.id, 'session', 'a/b', '1']);
                await db.run("INSERT INTO SavedSearches (userID, name, query, position, createdAt, updatedAt) VALUES (?, 'x', '{}', 0, 0, 0)", [user.id]);
            }
        };
        /* Wrapped like DELETE /media (purgeMediaRows): the cleanup functions run inside the caller's transaction. */
        const inTransaction = <T>(fn: () => Promise<T>) => withTransaction(db, fn);

        it('deleteUserDataForMedia removes every user\'s core and app data for that media only', async () => {
            await populate();
            await inTransaction(() => deleteUserDataForMedia(db, media[0]));
            assert.equal(await rowCount('UserMedia', `mediaID = ${media[0]}`), 0);
            assert.equal(await rowCount('AppMediaData', `mediaID = ${media[0]}`), 0);
            // the other media keep both users' rows
            assert.equal(await rowCount('UserMedia'), 4);
            assert.equal(await rowCount('AppMediaData'), 4);
            // and nothing else is touched
            assert.equal(await rowCount('UserApps'), 2);
            assert.equal(await rowCount('AppDocuments'), 2);
            assert.equal(await rowCount('SavedSearches'), 2);
        });

        it('deleteUserDataForUser removes everything that user owns, and leaves the other user alone', async () => {
            await populate();
            await inTransaction(() => deleteUserDataForUser(db, alice.id));
            for (const table of ['UserMedia', 'AppMediaData', 'UserApps', 'AppDocuments', 'SavedSearches']) {
                assert.equal(await rowCount(table, `userID = ${alice.id}`), 0, table);
            }
            assert.equal(await rowCount('UserMedia', `userID = ${bob.id}`), 3);
            assert.equal(await rowCount('AppMediaData', `userID = ${bob.id}`), 3);
            assert.equal(await rowCount('UserApps', `userID = ${bob.id}`), 1);
            assert.equal(await rowCount('AppDocuments', `userID = ${bob.id}`), 1);
            assert.equal(await rowCount('SavedSearches', `userID = ${bob.id}`), 1);
            // the Users row is the caller's to delete
            assert.equal(await rowCount('Users', `id = ${alice.id}`), 1);
        });

        it('deleteUserDataForMedia drops that media\'s Hydrus record, and deleteUserDataForUser clears a Hydrus link to that user', async () => {
            for (const mediaID of media.slice(0, 2)) {
                await writeHydrusRecord(db, {
                    mediaID, userID: alice.id, tagServices: ['t'], tags: new Map([['t', ['cat']]]), ratingService: 's', rating: 3,
                    reactionService: null, reaction: null, syncedAt: 0,
                });
            }
            const connection = {
                url: 'http://localhost:45869', accessKey: 'a'.repeat(64), userID: alice.id, tagServices: ['t'], pushTagService: 't',
                ratingService: 's', reactionService: null,
            };
            await setHydrusConnection(db, connection);
            await inTransaction(() => deleteUserDataForMedia(db, media[0]));
            assert.deepEqual([...(await getHydrusRecords(db, media)).keys()], [media[1]]);
            assert.equal(await rowCount('HydrusTags', `mediaID = ${media[0]}`), 0);
            await inTransaction(() => deleteUserDataForUser(db, bob.id));
            assert.equal((await getHydrusConnection(db)).userID, alice.id, 'another user\'s delete leaves the link');
            await inTransaction(() => deleteUserDataForUser(db, alice.id));
            assert.deepEqual(await getHydrusConnection(db), { ...connection, userID: null });
        });

        it('do nothing for media or a user with no data', async () => {
            await populate();
            await inTransaction(() => deleteUserDataForMedia(db, media[3]));
            await inTransaction(() => deleteUserDataForUser(db, 999));
            assert.equal(await rowCount('UserMedia'), 6);
            assert.equal(await rowCount('AppMediaData'), 6);
        });

        it('can run in the same transaction as another write, and roll back with it', async () => {
            await populate();
            await assert.rejects(inTransaction(async () => {
                await deleteUserDataForMedia(db, media[0]);
                await deleteUserDataForUser(db, bob.id);
                throw new Error('abort');
            }), /abort/);
            assert.equal(await rowCount('UserMedia'), 6);
            assert.equal(await rowCount('SavedSearches'), 2);
        });
    });
});

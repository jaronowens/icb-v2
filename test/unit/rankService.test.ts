import * as assert from 'node:assert/strict';
import { createTestDb, insertMountedTestMedia, insertTagLink, insertTestUser } from '../helpers';
import {
    recordComparison, listComparisons, undoLatest, listTagAffinities, getRankExclusions, putRankExclusions, rebuild,
    getMatchup, getAgreement, mergeRankDataForMedia, averageRanks,
} from '../../service/rankService';
import { renameOrMergeTag, removeTag, setMediaTags } from '../../service/tagService';
import { deleteUserDataForMedia, deleteUserDataForUser } from '../../service/userMediaService';
import { getRankScores } from '../../repository/rank';
import { MODEL_VERSION, SIGMA0 } from '../../service/rankModel';
import { withTransaction } from '../../util/transaction';

/* A small seeded generator (mulberry32), so matchmaking tests are repeatable. */
const seeded = (seed: number) => () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const rejectsStatus = (promise: Promise<unknown>, status: number, message?: RegExp) => assert.rejects(promise, (err: any) => {
    assert.equal(err.status, status);
    if (message) {
        assert.match(err.message, message);
    }
    return true;
});

describe('rankService', () => {
    let db, alice, bob;
    beforeEach(async () => {
        db = await createTestDb();
        alice = await insertTestUser(db, 'alice');
        bob = await insertTestUser(db, 'bob');
    });
    afterEach(async () => { await db.close(); });

    /* Mounted media, each tagged with the names given. */
    const tagged = async (...tagLists: string[][]): Promise<number[]> => {
        const ids = await insertMountedTestMedia(db, tagLists.length);
        for (const [i, tags] of tagLists.entries()) {
            for (const tag of tags) {
                await insertTagLink(db, ids[i], tag);
            }
        }
        return ids;
    };
    const compare = (user, left: number, right: number, result = 'left') => recordComparison(db, user, { left, right, result });
    const affinityRows = async (user) => db.all(
        `SELECT t.name, ta.mu, ta.sigma, ta.comparisons FROM TagAffinities ta JOIN Tags t ON t.id = ta.tagID
         WHERE ta.userID = ? ORDER BY t.name`, [user.id]
    );
    const stale = async (user) => (await db.get('SELECT stale FROM RankState WHERE userID = ?', [user.id]))?.stale;
    const approxEqual = (actual, expected) => {
        assert.equal(actual.length, expected.length);
        actual.forEach((row, i) => {
            assert.equal(row.name, expected[i].name);
            assert.equal(row.comparisons, expected[i].comparisons, row.name);
            assert.ok(Math.abs(row.mu - expected[i].mu) < 1e-9, `${row.name} mu`);
            assert.ok(Math.abs(row.sigma - expected[i].sigma) < 1e-9, `${row.name} sigma`);
        });
    };

    describe('recordComparison', () => {
        it('stores the comparison, returns it, and updates the non-shared tags only', async () => {
            const [a, b] = await tagged(['elf', 'sfw', 'shared'], ['orc', 'shared']);
            const got = await compare(alice, a, b);
            assert.deepEqual(Object.keys(got).sort(), ['createdAt', 'id', 'left', 'result', 'right']);
            assert.deepEqual({ left: got.left, right: got.right, result: got.result }, { left: a, right: b, result: 'left' });
            const rows = await affinityRows(alice);
            assert.deepEqual(rows.map(row => row.name), ['elf', 'orc', 'sfw']);
            assert.ok(rows.find(row => row.name === 'elf').mu > 0);
            assert.ok(rows.find(row => row.name === 'orc').mu < 0);
            assert.equal(await stale(alice), 0);
        });

        it('stores a comparison with no tags left to change, and changes nothing', async () => {
            const [a, b] = await tagged(['x'], ['x']);
            await compare(alice, a, b, 'draw');
            assert.deepEqual(await affinityRows(alice), []);
            assert.equal((await listComparisons(db, alice, {})).length, 1);
        });

        it('400s on a bad body or the same media twice, and 404s on unknown media, storing nothing', async () => {
            const [a, b] = await tagged(['x'], ['y']);
            for (const body of [
                null, [], { left: a, right: b }, { left: a, right: b, result: 'tie' }, { left: `${a}`, right: b, result: 'left' },
                { left: 0, right: b, result: 'left' }, { left: 1.5, right: b, result: 'left' },
                { left: a, right: b, result: 'left', extra: 1 }, { left: a, right: a, result: 'draw' },
            ]) {
                await rejectsStatus(recordComparison(db, alice, body), 400);
            }
            await rejectsStatus(compare(alice, a, 999999), 404, /999999/);
            assert.equal((await db.get('SELECT COUNT(*) AS n FROM Comparisons')).n, 0);
        });

        it('keeps each user\'s comparisons and affinities to themselves', async () => {
            const [a, b] = await tagged(['x'], ['y']);
            await compare(alice, a, b, 'left');
            await compare(bob, a, b, 'right');
            assert.ok((await affinityRows(alice)).find(row => row.name === 'x').mu > 0);
            assert.ok((await affinityRows(bob)).find(row => row.name === 'x').mu < 0);
            assert.equal((await listComparisons(db, alice, {})).length, 1);
        });

        it('never touches views, chances or picks', async () => {
            const [a, b] = await tagged(['x'], ['y']);
            await compare(alice, a, b);
            assert.equal((await db.get('SELECT COUNT(*) AS n FROM UserMedia')).n, 0);
        });
    });

    describe('rebuilds and undo', () => {
        it('gives the same affinities from a full rebuild as from applying comparisons one by one', async () => {
            const ids = await tagged(['a', 'b', 'c'], ['b', 'd'], ['a', 'e', 'f'], ['c', 'f', 'g'], ['d', 'g', 'h']);
            const results = ['left', 'right', 'draw'];
            for (let i = 0; i < 12; i++) {
                await compare(alice, ids[i % 5], ids[(i * 2 + 1) % 5] === ids[i % 5] ? ids[(i + 1) % 5] : ids[(i * 2 + 1) % 5], results[i % 3]);
            }
            const incremental = await affinityRows(alice);
            await rebuild(db, alice);
            approxEqual(await affinityRows(alice), incremental);
        });

        it('undo removes the newest comparison and restores the affinities from before it exactly', async () => {
            const [a, b, c] = await tagged(['a', 'x'], ['b', 'y'], ['c', 'x']);
            await compare(alice, a, b);
            await compare(alice, b, c, 'draw');
            const before = await affinityRows(alice);
            const last = await compare(alice, c, a, 'right');
            const undone = await undoLatest(db, alice);
            assert.deepEqual(undone, last);
            assert.deepEqual(await affinityRows(alice), before);
            assert.deepEqual((await listComparisons(db, alice, {})).map(row => row.id).length, 2);
        });

        it('undo 404s when there is nothing to undo, and only undoes the caller\'s own', async () => {
            await rejectsStatus(undoLatest(db, alice), 404);
            const [a, b] = await tagged(['x'], ['y']);
            await compare(bob, a, b);
            await rejectsStatus(undoLatest(db, alice), 404);
            assert.equal((await listComparisons(db, bob, {})).length, 1);
        });

        it('rebuilds before use when the model version changed', async () => {
            const [a, b] = await tagged(['x'], ['y']);
            await compare(alice, a, b);
            const right = await affinityRows(alice);
            await db.run('UPDATE TagAffinities SET mu = 99');
            await db.run('UPDATE RankState SET modelVersion = ?', [MODEL_VERSION - 1]);
            await listTagAffinities(db, alice, {});
            approxEqual(await affinityRows(alice), right);
            assert.equal((await db.get('SELECT modelVersion FROM RankState WHERE userID = ?', [alice.id])).modelVersion, MODEL_VERSION);
        });
    });

    describe('listComparisons and listTagAffinities', () => {
        it('lists comparisons newest first, with count', async () => {
            const [a, b, c] = await tagged(['x'], ['y'], ['z']);
            const first = await compare(alice, a, b);
            const second = await compare(alice, b, c);
            assert.deepEqual((await listComparisons(db, alice, {})).map(row => row.id), [second.id, first.id]);
            assert.deepEqual((await listComparisons(db, alice, { count: '1' })).map(row => row.id), [second.id]);
            for (const query of [{ count: '0' }, { count: 'x' }, { count: '1001' }, { other: '1' }]) {
                await rejectsStatus(listComparisons(db, alice, query), 400);
            }
        });

        it('reports affinity, sigma, lower bound and comparisons, in each order', async () => {
            const [a, b, c] = await tagged(['win'], ['lose'], ['other']);
            await compare(alice, a, b);
            await compare(alice, a, b);
            await compare(alice, c, b, 'draw');
            const tags = await listTagAffinities(db, alice, {});
            for (const tag of tags) {
                assert.deepEqual(Object.keys(tag).sort(), ['affinity', 'comparisons', 'lowerBound', 'name', 'sigma']);
                assert.ok(Math.abs(tag.lowerBound - (tag.affinity - 3 * tag.sigma)) < 1e-9);
            }
            const byName = Object.fromEntries(tags.map(tag => [tag.name, tag]));
            assert.ok(byName.win.affinity > 0 && byName.lose.affinity < 0);
            assert.equal(byName.lose.comparisons, 3);
            const names = async (query) => (await listTagAffinities(db, alice, query)).map(tag => tag.name);
            assert.deepEqual(await names({ order: 'affinity' }), ['win', 'other', 'lose']);
            assert.deepEqual(await names({ order: 'affinity', reverse: 'true' }), ['lose', 'other', 'win']);
            assert.equal((await names({ order: 'uncertain' }))[0], 'other');
            assert.deepEqual(await names({ count: '1' }), [tags[0].name]);
            for (const query of [{ order: 'score' }, { reverse: 'yes' }, { count: '0' }]) {
                await rejectsStatus(listTagAffinities(db, alice, query), 400);
            }
        });
    });

    describe('exclusions', () => {
        it('normalizes, de-duplicates and sorts patterns, and 400s on bad ones', async () => {
            await putRankExclusions(db, alice, { patterns: ['Meta:', ' tagme ', 'meta:'] });
            assert.deepEqual(await getRankExclusions(db, alice), { patterns: ['meta:', 'tagme'] });
            assert.deepEqual(await getRankExclusions(db, bob), { patterns: [] });
            for (const body of [{}, { patterns: 'meta:' }, { patterns: [''] }, { patterns: ['-x'] }, { patterns: [1] }, { other: [] },
                { patterns: Array.from({ length: 201 }, (_, i) => `t${i}`) }]) {
                await rejectsStatus(putRankExclusions(db, alice, body), 400);
            }
            assert.deepEqual(await getRankExclusions(db, alice), { patterns: ['meta:', 'tagme'] });
        });

        it('leaves excluded tags out of updates, tag lists and rank scores, rebuilding when the list changes', async () => {
            const [a, b] = await tagged(['elf', 'meta:jpeg', 'tagme'], ['orc', 'meta:png']);
            await compare(alice, a, b);
            assert.deepEqual((await affinityRows(alice)).map(row => row.name), ['elf', 'meta:jpeg', 'meta:png', 'orc', 'tagme']);
            await putRankExclusions(db, alice, { patterns: ['meta:', 'tagme'] });
            assert.deepEqual((await affinityRows(alice)).map(row => row.name), ['elf', 'orc']);
            assert.deepEqual((await listTagAffinities(db, alice, {})).map(tag => tag.name).sort(), ['elf', 'orc']);
            const elf = (await affinityRows(alice)).find(row => row.name === 'elf').mu;
            assert.ok(Math.abs((await getRankScores(db, alice.id, [a])).get(a) - elf) < 1e-9, 'only elf counts');
        });
    });

    describe('rank scores', () => {
        it('is the mean affinity of the eligible tags, unknown tags counting as 0, or null with no affinities', async () => {
            const [m, unknown, none] = await tagged(['good', 'bad', 'new'], ['new', 'newer'], []);
            await db.run('INSERT INTO TagAffinities (userID, tagID, mu, sigma) SELECT ?, id, 4, 2 FROM Tags WHERE name = ?', [alice.id, 'good']);
            await db.run('INSERT INTO TagAffinities (userID, tagID, mu, sigma) SELECT ?, id, -1, 2 FROM Tags WHERE name = ?', [alice.id, 'bad']);
            const scores = await getRankScores(db, alice.id, [m, unknown, none]);
            assert.equal(scores.get(m), (4 - 1 + 0) / 3);
            assert.equal(scores.get(unknown), null);
            assert.equal(scores.get(none), null);
            assert.equal((await getRankScores(db, bob.id, [m])).get(m), null, 'scores are per user');
        });
    });

    describe('keeping data consistent', () => {
        it('a tag merge marks users stale without rebuilding, and the next read matches a full rebuild', async () => {
            const [a, b, c] = await tagged(['elf', 'x'], ['elves', 'y'], ['z', 'w']);
            await compare(alice, a, b);
            await compare(alice, b, c);
            await compare(bob, c, a);
            await renameOrMergeTag(db, 'elves', 'elf');
            assert.equal(await stale(alice), 1);
            assert.equal(await stale(bob), 1);
            assert.ok(!(await affinityRows(alice)).some(row => row.name === 'elves'), 'the merged-away tag\'s rows are gone');
            const read = await listTagAffinities(db, alice, { count: '1000' });
            assert.equal(await stale(alice), 0);
            const afterRead = await affinityRows(alice);
            await rebuild(db, alice);
            approxEqual(await affinityRows(alice), afterRead);
            assert.ok(read.some(tag => tag.name === 'elf'));
        });

        it('marks users whose comparisons only had a tag on both sides, since a merge can change that', async () => {
            const [a, b, c] = await tagged(['p', 'shared'], ['q', 'shared'], ['other']);
            await compare(alice, a, b);
            await compare(bob, c, a);
            await db.run('UPDATE RankState SET stale = 0');
            await renameOrMergeTag(db, 'other', 'zzz');
            assert.equal(await stale(bob), 0, 'a plain rename changes no affinities');
            await renameOrMergeTag(db, 'q', 'shared');
            assert.equal(await stale(alice), 1);
        });

        it('a tag delete marks users stale and drops its affinities', async () => {
            const [a, b] = await tagged(['gone', 'x'], ['y']);
            await compare(alice, a, b);
            await removeTag(db, 'gone');
            assert.equal(await stale(alice), 1);
            assert.ok(!(await affinityRows(alice)).some(row => row.name === 'gone'));
            await listTagAffinities(db, alice, {});
            const after = await affinityRows(alice);
            await rebuild(db, alice);
            approxEqual(await affinityRows(alice), after);
        });

        it('renames and merges rewrite exclusion patterns; deleted tags stay listed; prefixes never change', async () => {
            await tagged(['old', 'meta:x', 'dupe', 'keep']);
            await putRankExclusions(db, alice, { patterns: ['old', 'meta:', 'dupe', 'keep'] });
            await putRankExclusions(db, bob, { patterns: ['dupe'] });
            await renameOrMergeTag(db, 'old', 'new');
            await renameOrMergeTag(db, 'dupe', 'keep');
            await removeTag(db, 'keep');
            assert.deepEqual(await getRankExclusions(db, alice), { patterns: ['keep', 'meta:', 'new'] });
            assert.deepEqual(await getRankExclusions(db, bob), { patterns: ['keep'] });
            assert.equal(await stale(bob), 1, 'bob\'s list now names the surviving tag');
        });

        it('changing a media item\'s tags marks only the users comparing it, and the next read matches a full rebuild', async () => {
            const [a, b, c, d] = await tagged(['x'], ['y'], ['z'], ['w']);
            await compare(alice, a, b);
            await compare(bob, c, d);
            await listTagAffinities(db, alice, {});
            await listTagAffinities(db, bob, {});
            assert.equal(await stale(alice), 0);
            await setMediaTags(db, a, ['x']);
            assert.equal(await stale(alice), 0, 'the same tags again change nothing');
            await setMediaTags(db, a, ['x', 'new']);
            assert.equal(await stale(alice), 1);
            assert.equal(await stale(bob), 0);
            await listTagAffinities(db, alice, {});
            assert.ok((await affinityRows(alice)).some(row => row.name === 'new'), 'the new tag gets an affinity');
            const afterRead = await affinityRows(alice);
            await rebuild(db, alice);
            approxEqual(await affinityRows(alice), afterRead);
        });

        it('a media delete keeps its comparisons, and the replay skips them', async () => {
            const [a, b, c] = await tagged(['x'], ['y'], ['z']);
            await compare(alice, a, b);
            await compare(alice, c, b);
            await withTransaction(db, async () => {
                await deleteUserDataForMedia(db, a);
                // a real media delete removes its tag links too; foreign keys refuse the delete otherwise
                await db.run('DELETE FROM Media_Tags WHERE mediaID = ?', [a]);
                await db.run('DELETE FROM Media WHERE id = ?', [a]);
            });
            assert.equal(await stale(alice), 1);
            assert.equal((await listComparisons(db, alice, {})).length, 2);
            await listTagAffinities(db, alice, {});
            assert.deepEqual((await affinityRows(alice)).map(row => [row.name, row.comparisons]), [['y', 1], ['z', 1]]);
        });

        it('a media merge points comparisons at the survivor and drops ones that would compare it with itself', async () => {
            const [a, b, c] = await tagged(['x'], ['y'], ['z']);
            await compare(alice, a, b);
            await compare(alice, c, a, 'draw');
            await compare(bob, b, c);
            await withTransaction(db, () => mergeRankDataForMedia(db, a, b));
            const rows = await db.all('SELECT userID, leftMediaID, rightMediaID FROM Comparisons ORDER BY id');
            assert.deepEqual(rows, [
                { userID: alice.id, leftMediaID: c, rightMediaID: b },
                { userID: bob.id, leftMediaID: b, rightMediaID: c },
            ]);
            assert.equal(await stale(alice), 1);
        });

        it('deleting a user removes all of their ranking data and nobody else\'s', async () => {
            const [a, b] = await tagged(['x'], ['y']);
            await compare(alice, a, b);
            await compare(bob, a, b);
            await putRankExclusions(db, alice, { patterns: ['z'] });
            await withTransaction(db, () => deleteUserDataForUser(db, alice.id));
            for (const table of ['Comparisons', 'TagAffinities', 'RankExclusions', 'RankState']) {
                assert.equal((await db.get(`SELECT COUNT(*) AS n FROM ${table} WHERE userID = ?`, [alice.id])).n, 0, table);
            }
            assert.equal((await listComparisons(db, bob, {})).length, 1);
        });
    });

    describe('getMatchup', () => {
        const fiveTags = (i: number) => [`t${i}`, `t${i + 1}`, `t${i + 2}`, `u${i}`, 'common'];

        it('409s when fewer than 2 images have at least 3 eligible tags', async () => {
            await rejectsStatus(getMatchup(db, alice, {}), 409);
            await tagged(['a', 'b', 'c'], ['d', 'e']);
            await rejectsStatus(getMatchup(db, alice, {}), 409);
            await putRankExclusions(db, alice, { patterns: ['a'] });
            await tagged(['f', 'g', 'h']);
            await rejectsStatus(getMatchup(db, alice, {}), 409, /fewer than 2/);
        });

        it('never returns videos, and isVideo=true gives an empty pool', async () => {
            const videos = await insertMountedTestMedia(db, 3, { isVideo: true });
            for (const [i, id] of videos.entries()) {
                for (const tag of fiveTags(i)) {
                    await insertTagLink(db, id, tag);
                }
            }
            const [image] = await tagged(fiveTags(10));
            await rejectsStatus(getMatchup(db, alice, {}), 409);
            await tagged(fiveTags(20));
            const got = await getMatchup(db, alice, {});
            assert.ok(![got.left, got.right].some(id => videos.includes(id)));
            assert.ok([got.left, got.right].includes(image));
            await rejectsStatus(getMatchup(db, alice, { isVideo: 'true' }), 409);
        });

        it('respects GET /media filters and ignores sort and count', async () => {
            const ids = await tagged(...Array.from({ length: 6 }, (_, i) => [...fiveTags(i * 5), i < 3 ? 'pick-me' : 'not-me']));
            for (let i = 0; i < 10; i++) {
                const got = await getMatchup(db, alice, { tags: JSON.stringify(['pick-me']), sort: 'picks', count: '1' }, { random: seeded(i) });
                assert.ok(ids.slice(0, 3).includes(got.left) && ids.slice(0, 3).includes(got.right));
            }
            await rejectsStatus(getMatchup(db, alice, { bogus: '1' }), 400);
        });

        it('never returns a pair the user has already compared, in either order, and 409s when none is left', async () => {
            const [a, b, c] = await tagged(fiveTags(0), fiveTags(10), fiveTags(20));
            await compare(alice, a, b);
            await compare(alice, c, a);
            for (let i = 0; i < 10; i++) {
                const got = await getMatchup(db, alice, {}, { random: seeded(i) });
                assert.deepEqual([got.left, got.right].sort(), [b, c].sort());
            }
            await compare(alice, b, c);
            await rejectsStatus(getMatchup(db, alice, {}), 409);
            // another user's comparisons don't count
            assert.ok(await getMatchup(db, bob, {}));
        });

        it('avoids items from the last 20 matchups while others exist, and falls back to them when none do', async () => {
            await tagged(...Array.from({ length: 50 }, (_, i) => fiveTags(i * 3)));
            const random = seeded(7);
            const seen: number[] = [];
            for (let i = 0; i < 10; i++) {
                const got = await getMatchup(db, alice, {}, { random, epsilon: 0 });
                seen.push(got.left, got.right);
            }
            assert.equal(new Set(seen).size, 20);

            const other = await createTestDb();
            try {
                const carol = await insertTestUser(other, 'carol');
                const ids = await insertMountedTestMedia(other, 3);
                for (const [i, id] of ids.entries()) {
                    for (const tag of fiveTags(i * 10)) {
                        await insertTagLink(other, id, tag);
                    }
                }
                // three items: the second matchup can't avoid recent ones, so it relaxes that rule instead of 409
                await getMatchup(other, carol, {});
                await getMatchup(other, carol, {});
            } finally {
                await other.close();
            }
        });

        it('skips pairs whose tags are all shared, and predicts the first item\'s chance of winning', async () => {
            const [a, b, c] = await tagged(['x', 'y', 'z'], ['x', 'y', 'z'], ['p', 'q', 'r']);
            for (let i = 0; i < 10; i++) {
                const got = await getMatchup(db, alice, {}, { random: seeded(i) });
                assert.ok([got.left, got.right].includes(c), 'a and b cancel out entirely');
                assert.equal(got.winProbability, 0.5);
            }
            for (let i = 0; i < 4; i++) {
                await compare(alice, a, c);
            }
            await db.run('DELETE FROM Comparisons');
            const got = await getMatchup(db, alice, {}, { random: seeded(3) });
            const p = got.left === c ? got.winProbability : 1 - got.winProbability;
            assert.ok(p < 0.5, 'c lost every time');
            assert.ok(got.winProbability > 0 && got.winProbability < 1);
            assert.ok([a, b].includes(got.left === c ? got.right : got.left));
        });

        it('learns a deciding tag in fewer comparisons than random pairs do', async function () {
            this.timeout(300000);
            const TAGS = 20;
            // named to sort last, so a tie on lower bound (ties go by name) can't hand it the top spot
            const DECIDER = 'zz-decider';
            const CAP = 200;
            const random = seeded(42);
            const lists = Array.from({ length: 60 }, () => {
                const size = 4 + Math.floor(random() * 3);
                const tags = new Set<string>();
                while (tags.size < size) {
                    const k = Math.floor(random() * TAGS);
                    tags.add(k === 0 ? DECIDER : `tag${k}`);
                }
                return [...tags];
            });
            const ids = await tagged(...lists);
            const hasDecider = new Map(ids.map((id, i) => [id, lists[i].includes(DECIDER)]));

            /* Comparisons until the deciding tag tops /rank/tags, answering every matchup by that tag alone. */
            const comparisonsToLearn = async (user, epsilon: number, seed: number): Promise<number> => {
                const rng = seeded(seed);
                for (let n = 1; n <= CAP; n++) {
                    const { left, right } = await getMatchup(db, user, {}, { random: rng, epsilon });
                    const l = hasDecider.get(left);
                    const r = hasDecider.get(right);
                    await compare(user, left, right, l === r ? 'draw' : l ? 'left' : 'right');
                    const [top] = await listTagAffinities(db, user, { count: '1' });
                    if (top?.name === DECIDER) {
                        return n;
                    }
                }
                return CAP;
            };
            const SEEDS = [1, 2, 3, 4, 5];
            let matched = 0;
            let randomPairs = 0;
            for (const seed of SEEDS) {
                const m = await insertTestUser(db, `matched-${seed}`);
                const r = await insertTestUser(db, `random-${seed}`);
                matched += await comparisonsToLearn(m, 0.1, seed);
                randomPairs += await comparisonsToLearn(r, 1, seed);
            }
            assert.ok(matched < randomPairs, `matchmaking took ${matched / SEEDS.length} on average, random pairs ${randomPairs / SEEDS.length}`);
        });
    });

    describe('getAgreement', () => {
        /* `n` media, each with one tag whose affinity is `scores[i]`, rated `ratings[i]`. */
        const setUp = async (scores: number[], ratings: (number | null)[]) => {
            const ids = await tagged(...scores.map((_, i) => [`s${i}`]));
            for (const [i, id] of ids.entries()) {
                await db.run('INSERT INTO TagAffinities (userID, tagID, mu, sigma) SELECT ?, id, ?, 2 FROM Tags WHERE name = ?', [alice.id, scores[i], `s${i}`]);
                if (ratings[i] !== null) {
                    await db.run('INSERT INTO UserMedia (userID, mediaID, rating, createdAt, updatedAt) VALUES (?, ?, ?, 0, 0)', [alice.id, id, ratings[i]]);
                }
            }
            return ids;
        };

        it('gives a correlation near 1 when ratings follow rank scores, and lists the outliers', async () => {
            const scores = [-5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, -6];
            const ratings = [0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5];
            const ids = await setUp(scores, ratings);
            const got = await getAgreement(db, alice, {});
            assert.equal(got.items, 12);
            assert.ok(got.correlation > 0.5 && got.correlation < 1);
            assert.equal(got.aboveModel[0].mediaID, ids[11], 'rated 5 with the lowest score');
            assert.deepEqual(Object.keys(got.aboveModel[0]).sort(), ['mediaID', 'rankScore', 'rating', 'residual']);
            assert.ok(got.aboveModel.every(item => item.residual > 0));
            assert.ok(got.belowModel.every(item => item.residual < 0));
            assert.equal((await getAgreement(db, alice, { count: '1' })).aboveModel.length, 1);
            await rejectsStatus(getAgreement(db, alice, { count: '101' }), 400);
        });

        it('gives a null correlation under 10 items, and ignores unrated and unscored media', async () => {
            await setUp([1, 2, 3, 4, 5], [1, 2, null, 4, 5]);
            await tagged(['unknown-tag']);
            const got = await getAgreement(db, alice, {});
            assert.equal(got.items, 4);
            assert.equal(got.correlation, null);
            assert.deepEqual(await getAgreement(db, bob, {}), { items: 0, correlation: null, aboveModel: [], belowModel: [] });
        });

        it('averageRanks gives ties their average rank', () => {
            assert.deepEqual(averageRanks([10, 20, 20, 5]), [2, 3.5, 3.5, 1]);
        });
    });

    it('starts unknown tags at sigma0 in tag lists once compared', async () => {
        const [a, b] = await tagged(['x'], ['y']);
        await compare(alice, a, b);
        const tags = await listTagAffinities(db, alice, {});
        assert.ok(tags.every(tag => tag.sigma < SIGMA0));
    });
});

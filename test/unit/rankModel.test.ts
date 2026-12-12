import * as assert from 'node:assert/strict';
import {
    MU0, SIGMA0, applyComparison, winProbability, meanSigmaSq, isExcluded, normalizePattern, withoutShared,
} from '../../service/rankModel';
import { Affinity } from '../../entity/rank';

const fresh = () => new Map<number, Affinity>();

describe('rankModel', () => {
    describe('applyComparison', () => {
        it('starts every tag at mu 0 and raises the winner\'s tags, lowering the loser\'s', () => {
            const affinities = fresh();
            const changed = applyComparison(affinities, [1, 2], [3, 4, 5], 'left');
            assert.deepEqual(changed.sort(), [1, 2, 3, 4, 5]);
            for (const id of [1, 2]) {
                assert.ok(affinities.get(id).mu > MU0, `tag ${id} gains`);
            }
            for (const id of [3, 4, 5]) {
                assert.ok(affinities.get(id).mu < MU0, `tag ${id} loses`);
            }
            for (const a of affinities.values()) {
                assert.ok(a.sigma < SIGMA0, 'every changed tag is less uncertain');
                assert.equal(a.comparisons, 1);
            }
        });

        it('mirrors left and right', () => {
            const a = fresh();
            const b = fresh();
            applyComparison(a, [1], [2], 'left');
            applyComparison(b, [2], [1], 'right');
            assert.deepEqual(a, b);
        });

        it('leaves tags on both items alone', () => {
            const affinities = fresh();
            const changed = applyComparison(affinities, [1, 2, 9], [3, 9], 'right');
            assert.ok(!changed.includes(9));
            assert.ok(!affinities.has(9));
        });

        it('changes nothing when either side has no tags left once shared tags are removed', () => {
            const affinities = fresh();
            assert.deepEqual(applyComparison(affinities, [1, 2], [1, 2], 'left'), []);
            assert.deepEqual(applyComparison(affinities, [1], [1, 2], 'left'), []);
            assert.deepEqual(applyComparison(affinities, [], [3], 'left'), []);
            assert.equal(affinities.size, 0);
        });

        it('moves no mu on a draw between items whose tags are all unknown, whatever their tag counts', () => {
            const affinities = fresh();
            applyComparison(affinities, [1, 2], [3, 4, 5], 'draw');
            for (const a of affinities.values()) {
                assert.ok(Math.abs(a.mu - MU0) < 1e-9);
                assert.ok(a.sigma < SIGMA0, 'a draw is still evidence');
            }
        });

        it('pulls a stronger and a weaker side toward each other on a draw', () => {
            const affinities = new Map<number, Affinity>([
                [1, { mu: 5, sigma: 5, comparisons: 3 }],
                [2, { mu: -5, sigma: 5, comparisons: 3 }],
            ]);
            applyComparison(affinities, [1], [2], 'draw');
            assert.ok(affinities.get(1).mu < 5 && affinities.get(1).mu > 0);
            assert.ok(affinities.get(2).mu > -5 && affinities.get(2).mu < 0);
            assert.equal(affinities.get(1).comparisons, 4);
        });

        it('is deterministic, so a replay gives what the incremental updates gave', () => {
            const steps: [number[], number[], 'left' | 'right' | 'draw'][] = [
                [[1, 2], [3], 'left'], [[3, 4], [1], 'draw'], [[2, 5], [4, 6], 'right'], [[1, 6], [2, 3], 'left'],
            ];
            const a = fresh();
            const b = fresh();
            steps.forEach(([l, r, result]) => applyComparison(a, l, r, result));
            steps.forEach(([l, r, result]) => applyComparison(b, l, r, result));
            assert.deepEqual(a, b);
        });
    });

    describe('winProbability', () => {
        it('is 0.5 for unknown tags, whatever the tag counts', () => {
            assert.equal(winProbability(fresh(), [1], [2, 3, 4]), 0.5);
            assert.equal(winProbability(fresh(), [1, 2], [1, 2]), 0.5);
        });

        it('favours the side with the higher summed mu, on non-shared tags only', () => {
            const affinities = new Map<number, Affinity>([
                [1, { mu: 6, sigma: 2, comparisons: 9 }],
                [2, { mu: -6, sigma: 2, comparisons: 9 }],
                [3, { mu: 100, sigma: 1, comparisons: 9 }],
            ]);
            const p = winProbability(affinities, [1, 3], [2, 3]);
            assert.ok(p > 0.9 && p < 1);
            assert.ok(Math.abs(winProbability(affinities, [2, 3], [1, 3]) - (1 - p)) < 1e-9);
        });
    });

    it('meanSigmaSq counts unknown tags at the prior', () => {
        const affinities = new Map<number, Affinity>([[1, { mu: 0, sigma: 2, comparisons: 1 }]]);
        assert.equal(meanSigmaSq(affinities, [1, 2]), (4 + SIGMA0 ** 2) / 2);
        assert.equal(meanSigmaSq(affinities, []), 0);
    });

    it('withoutShared drops tags on both sides and duplicates', () => {
        assert.deepEqual(withoutShared([1, 2, 2, 3], [3, 4]), [[1, 2], [4]]);
    });

    describe('exclusions', () => {
        it('matches a whole tag name or a namespace prefix ending in ":"', () => {
            const patterns = ['meta:', 'tagme'];
            assert.ok(isExcluded('tagme', patterns));
            assert.ok(isExcluded('meta:jpeg', patterns));
            assert.ok(!isExcluded('tagme2', patterns));
            assert.ok(!isExcluded('metadata', patterns));
            // a pattern without ':' is a whole name, never a prefix
            assert.ok(!isExcluded('elf', ['el']));
            // characters that are wildcards in LIKE are plain here
            assert.ok(isExcluded('a_b%', ['a_b%']));
            assert.ok(!isExcluded('axb', ['a_b']));
            assert.ok(isExcluded('x_%:y', ['x_%:']));
            assert.ok(!isExcluded('xab:y', ['x_%:']));
        });

        it('normalizes patterns like tag names, and 400s on bad ones', () => {
            assert.equal(normalizePattern('  Source:  '), 'source:');
            assert.equal(normalizePattern('Series:Genshin   Impact'), 'series:genshin impact');
            for (const bad of ['', '   ', '-elf', 3, null]) {
                assert.throws(() => normalizePattern(bad), (err: any) => err.status === 400);
            }
        });
    });
});

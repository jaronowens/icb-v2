import * as assert from 'node:assert/strict';
import { planItem, PlanInput, mimiForm, ratingFromHydrus, reactionFromHydrus, reactionToHydrus } from '../../service/hydrusPlanner';

const MY = 'my';
const DL = 'dl';

/* An item synced with both services, whose record is `recorded` and whose Mimi tags were the record's union. */
const input = (mimiTags: string[], hydrus: Record<string, string[]>, recorded: Record<string, string[]> | null, extra: Partial<PlanInput> = {}): PlanInput => ({
    mimiTags,
    hydrusTags: new Map(Object.entries(hydrus)),
    record: recorded ? { tagServices: Object.keys(recorded), tags: new Map(Object.entries(recorded)) } : null,
    pushTagService: MY,
    ...extra,
});

const union = (tags: Map<string, string[]>) => [...new Set([...tags.values()].flat())].sort();

describe('hydrusPlanner', () => {
    describe('tag rules', () => {
        it('nothing changed on either side: no actions', () => {
            const plan = planItem(input(['cat', 'dog'], { [MY]: ['cat'], [DL]: ['dog'] }, { [MY]: ['cat'], [DL]: ['dog'] }));
            assert.deepEqual(plan.hydrusActions, {});
            assert.deepEqual(plan.mimiTags, ['cat', 'dog']);
            assert.deepEqual(plan.mimiTagsAdded, []);
            assert.deepEqual(plan.mimiTagsRemoved, []);
        });

        it('added in Mimi: goes to the push service', () => {
            const plan = planItem(input(['cat', 'new'], { [MY]: ['cat'], [DL]: [] }, { [MY]: ['cat'], [DL]: [] }));
            assert.deepEqual(plan.hydrusActions, { [MY]: { add: ['new'] } });
            assert.deepEqual(plan.mimiTags, ['cat', 'new']);
            assert.deepEqual(plan.hydrusTagsAfter.get(MY), ['cat', 'new']);
        });

        it('added in Mimi when a synced service already has it: nothing to send', () => {
            const plan = planItem(input(['cat', 'new'], { [MY]: ['cat'], [DL]: ['new'] }, { [MY]: ['cat'], [DL]: [] }));
            assert.deepEqual(plan.hydrusActions, {});
            assert.deepEqual(plan.mimiTags, ['cat', 'new']);
        });

        it('removed in Mimi: deleted from every synced service that has it, in Hydrus\'s own spelling', () => {
            const plan = planItem(input(['cat'], { [MY]: ['cat', 'Legs '], [DL]: ['legs'] }, { [MY]: ['cat', 'Legs '], [DL]: ['legs'] }));
            assert.deepEqual(plan.hydrusActions, { [MY]: { delete: ['Legs '] }, [DL]: { delete: ['legs'] } });
            assert.deepEqual(plan.mimiTags, ['cat']);
            assert.deepEqual(plan.hydrusTagsAfter.get(DL), []);
        });

        it('added in Hydrus: Mimi gets it', () => {
            const plan = planItem(input(['cat'], { [MY]: ['cat'], [DL]: ['creator:owler'] }, { [MY]: ['cat'], [DL]: [] }));
            assert.deepEqual(plan.hydrusActions, {});
            assert.deepEqual(plan.mimiTags, ['cat', 'creator:owler']);
            assert.deepEqual(plan.mimiTagsAdded, ['creator:owler']);
        });

        it('removed in Hydrus: Mimi loses it once no synced service has it', () => {
            const plan = planItem(input(['cat', 'dog'], { [MY]: ['cat'], [DL]: [] }, { [MY]: ['cat', 'dog'], [DL]: [] }));
            assert.deepEqual(plan.mimiTags, ['cat']);
            assert.deepEqual(plan.mimiTagsRemoved, ['dog']);
            assert.deepEqual(plan.hydrusActions, {});
        });

        it('removed in Hydrus from one service but still in another: Mimi keeps it', () => {
            const plan = planItem(input(['dog'], { [MY]: [], [DL]: ['dog'] }, { [MY]: ['dog'], [DL]: ['dog'] }));
            assert.deepEqual(plan.mimiTags, ['dog']);
            assert.deepEqual(plan.hydrusActions, {});
        });

        it('the same change on both sides: nothing to do', () => {
            const added = planItem(input(['cat', 'new'], { [MY]: ['cat', 'new'], [DL]: [] }, { [MY]: ['cat'], [DL]: [] }));
            assert.deepEqual(added.hydrusActions, {});
            assert.deepEqual(added.mimiTags, ['cat', 'new']);
            const removed = planItem(input(['cat'], { [MY]: ['cat'], [DL]: [] }, { [MY]: ['cat', 'old'], [DL]: [] }));
            assert.deepEqual(removed.hydrusActions, {});
            assert.deepEqual(removed.mimiTags, ['cat']);
        });

        it('conflict: removed in Mimi while Hydrus added it to another service, so the delete wins', () => {
            const plan = planItem(input([], { [MY]: ['x'], [DL]: ['x'] }, { [MY]: ['x'], [DL]: [] }));
            assert.deepEqual(plan.hydrusActions, { [MY]: { delete: ['x'] }, [DL]: { delete: ['x'] } });
            assert.deepEqual(plan.mimiTags, []);
            assert.deepEqual(plan.tagConflicts, ['x']);
        });

        it('first sync: both sides end with the union, and nothing is removed', () => {
            const plan = planItem(input(['mimi-only', 'shared'], { [MY]: ['shared', 'mine'], [DL]: ['downloaded'] }, null));
            assert.deepEqual(plan.mimiTags, ['downloaded', 'mimi-only', 'mine', 'shared']);
            assert.deepEqual(plan.hydrusActions, { [MY]: { add: ['mimi-only'] } });
            assert.deepEqual(plan.mimiTagsRemoved, []);
        });

        it('a service new to a recorded item gets first-sync rules while the others keep theirs', () => {
            // dl isn't in the record: its tags all count as new, and Mimi's tags missing from dl aren't removals
            const plan = planItem({
                ...input(['cat', 'dog'], { [MY]: ['cat'], [DL]: ['bird'] }, { [MY]: ['cat', 'dog'] }),
            });
            assert.deepEqual(plan.mimiTags, ['bird', 'cat'], 'dog left my tags since the last sync');
            assert.deepEqual(plan.hydrusActions, {});
        });

        it('a recorded service that is no longer synced is ignored', () => {
            const plan = planItem(input(['cat'], { [MY]: ['cat'] }, { [MY]: ['cat'], [DL]: ['gone'] }));
            assert.deepEqual(plan.mimiTags, ['cat']);
            assert.deepEqual(plan.hydrusActions, {});
        });

        it('skips Hydrus tags Mimi can\'t hold, and never removes or sends them', () => {
            const plan = planItem(input(['cat'], { [MY]: ['cat', '-negated', '   '], [DL]: [] }, null));
            assert.deepEqual(plan.skippedTags, [{ serviceKey: MY, tag: '-negated' }, { serviceKey: MY, tag: '   ' }]);
            assert.deepEqual(plan.mimiTags, ['cat']);
            assert.deepEqual(plan.hydrusActions, {});
        });

        it('compares in normalized form', () => {
            const plan = planItem(input(['big cat'], { [MY]: ['Big  Cat'], [DL]: [] }, null));
            assert.deepEqual(plan.mimiTags, ['big cat']);
            assert.deepEqual(plan.hydrusActions, {});
        });

        it('always leaves Mimi with the union of the synced services afterwards', () => {
            // a seeded sweep over small random states
            let seed = 7;
            const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
            const pick = () => ['a', 'b', 'c', 'd'].filter(() => random() < 0.5);
            for (let i = 0; i < 500; i++) {
                const recorded = random() < 0.2 ? null : { [MY]: pick(), [DL]: pick() };
                const plan = planItem(input(pick(), { [MY]: pick(), [DL]: pick() }, recorded));
                assert.deepEqual(plan.mimiTags, union(plan.hydrusTagsAfter), `case ${i}`);
            }
        });
    });

    describe('rating rules', () => {
        const rated = (mimi, hydrus, recorded?) => planItem({
            ...input([], { [MY]: [] }, null),
            rating: { mimi, hydrus, ...(recorded !== undefined ? { recorded: { value: recorded } } : {}) },
        }).rating;

        it('only Hydrus changed: Mimi takes it', () => {
            assert.deepEqual(rated(3, 5, 3), { mimi: { value: 5 }, final: 5, conflict: false });
            assert.deepEqual(rated(3, null, 3), { mimi: { value: null }, final: null, conflict: false });
        });

        it('only Mimi changed: Hydrus takes it', () => {
            assert.deepEqual(rated(4, 3, 3), { hydrus: { value: 4 }, final: 4, conflict: false });
            assert.deepEqual(rated(0, 3, 3), { hydrus: { value: 0 }, final: 0, conflict: false }, '0 is a rating, not unrated');
        });

        it('both changed to different values: Mimi wins', () => {
            assert.deepEqual(rated(2, 5, 3), { hydrus: { value: 2 }, final: 2, conflict: true });
        });

        it('both agree: nothing to do', () => {
            assert.deepEqual(rated(4, 4, 3), { final: 4, conflict: false });
            assert.deepEqual(rated(null, null), { final: null, conflict: false });
        });

        it('first sync: copies a value only one side has, and Mimi wins a disagreement', () => {
            assert.deepEqual(rated(null, 3), { mimi: { value: 3 }, final: 3, conflict: false });
            assert.deepEqual(rated(2, null), { hydrus: { value: 2 }, final: 2, conflict: false });
            assert.deepEqual(rated(2, 4), { hydrus: { value: 2 }, final: 2, conflict: true });
        });

        it('reactions follow the same rules, and fields left out are not planned', () => {
            const plan = planItem({ ...input([], { [MY]: [] }, null), reaction: { mimi: null, hydrus: 'like', recorded: { value: null } } });
            assert.deepEqual(plan.reaction, { mimi: { value: 'like' }, final: 'like', conflict: false });
            assert.equal(plan.rating, undefined);
        });
    });

    describe('mapping', () => {
        it('maps Hydrus values to Mimi\'s and back', () => {
            assert.equal(mimiForm('  Creator:Owler '), 'creator:owler');
            assert.equal(mimiForm('-x'), null);
            assert.equal(ratingFromHydrus(0), 0);
            assert.equal(ratingFromHydrus(null), null);
            assert.equal(ratingFromHydrus(7), undefined);
            assert.equal(ratingFromHydrus(2.5), undefined);
            assert.equal(reactionFromHydrus(true), 'like');
            assert.equal(reactionFromHydrus(false), 'dislike');
            assert.equal(reactionFromHydrus(null), null);
            assert.equal(reactionFromHydrus(1), undefined);
            assert.equal(reactionToHydrus('like'), true);
            assert.equal(reactionToHydrus('dislike'), false);
            assert.equal(reactionToHydrus(null), null);
        });
    });
});

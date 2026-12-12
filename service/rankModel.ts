/*
 * The rating model behind tag ranking (specs/trueskill): OpenSkill's Plackett-Luce model, with a media item as a team
 * whose players are its tags. Everything here is pure: no database. Incremental updates and full rebuilds both go
 * through applyComparison, so replaying the comparisons in order gives what applying them one by one gave.
 */
import { rate, predictWin } from 'openskill';
import createError from 'http-errors';
import { Affinity, ComparisonResult } from '../entity/rank';

// Changing any model constant must bump MODEL_VERSION: every user's affinities are then rebuilt on next use.
const MODEL_VERSION = 1;
// Every tag starts at mu 0 (decision J): a tag nobody has compared adds nothing to an item's strength, so tag count
// doesn't decide predictions. sigma, beta and tau are the package defaults, given explicitly so an upgrade can't move them.
const MU0 = 0;
const SIGMA0 = 25 / 3;
const BETA = SIGMA0 / 2;
const TAU = SIGMA0 / 100;
const MODEL_OPTIONS = { mu: MU0, sigma: SIGMA0, beta: BETA, tau: TAU };

/* Lower bound = affinity - LOWER_BOUND_Z * sigma. */
const LOWER_BOUND_Z = 3;

// Matchmaking
const EPSILON = 0.1; // chance of a uniformly random pair instead of a chosen one
const ANCHOR_SAMPLE = 200;
const OPPONENT_SAMPLE = 50;
const RECENT_MATCHUPS = 20;
const MATCHUP_TRIES = 5;
const MIN_POOL_TAGS = 3; // eligible tags an item needs to be in the matchup pool

const MAX_EXCLUSIONS = 200;

const RANKS: Record<ComparisonResult, number[]> = { left: [0, 1], right: [1, 0], draw: [0, 0] };

const prior = (): Affinity => ({ mu: MU0, sigma: SIGMA0, comparisons: 0 });

/* The two sides with the tags they share removed: shared tags cancel out and say nothing about the result. */
const withoutShared = (left: number[], right: number[]): [number[], number[]] => {
    const leftSet = new Set(left);
    const rightSet = new Set(right);
    return [
        [...leftSet].filter(id => !rightSet.has(id)),
        [...rightSet].filter(id => !leftSet.has(id)),
    ];
}

/**
 * Applies one comparison to `affinities` (by tag ID), in place. `left` and `right` are the eligible tag IDs of the
 * two items. Tags on both sides are left out; if either side then has none, nothing changes. Tags without an entry
 * start at the prior. Returns the tag IDs it changed.
 */
const applyComparison = (affinities: Map<number, Affinity>, left: number[], right: number[], result: ComparisonResult): number[] => {
    const [l, r] = withoutShared(left, right);
    if (l.length === 0 || r.length === 0) {
        return [];
    }
    const team = (ids: number[]) => ids.map(id => {
        const a = affinities.get(id) ?? prior();
        return { mu: a.mu, sigma: a.sigma };
    });
    const [newLeft, newRight] = rate([team(l), team(r)], { ...MODEL_OPTIONS, rank: RANKS[result] });
    const write = (ids: number[], ratings: { mu: number, sigma: number }[]) => ids.forEach((id, i) => {
        const before = affinities.get(id) ?? prior();
        affinities.set(id, { mu: ratings[i].mu, sigma: ratings[i].sigma, comparisons: before.comparisons + 1 });
    });
    write(l, newLeft);
    write(r, newRight);
    return [...l, ...r];
}

/* The predicted chance that the item with tags `left` beats the one with tags `right`, on their non-shared tags. */
const winProbability = (affinities: Map<number, Affinity>, left: number[], right: number[]): number => {
    const [l, r] = withoutShared(left, right);
    const team = (ids: number[]) => ids.map(id => {
        const a = affinities.get(id) ?? prior();
        return { mu: a.mu, sigma: a.sigma };
    });
    if (l.length === 0 && r.length === 0) {
        return 0.5;
    }
    return predictWin([team(l), team(r)], MODEL_OPTIONS)[0];
}

/* The mean sigma squared of these tags, unknown tags at the prior's. 0 for no tags. */
const meanSigmaSq = (affinities: Map<number, Affinity>, ids: number[]): number => {
    if (ids.length === 0) {
        return 0;
    }
    return ids.reduce((sum, id) => sum + (affinities.get(id)?.sigma ?? SIGMA0) ** 2, 0) / ids.length;
}

/*
 * Whether a tag name is excluded by any of `patterns`: a pattern is a tag name, or a namespace prefix ending in ":".
 * repository/rank.ts has the same rule in SQL (EXCLUDED_SQL); the two must stay in step.
 */
const isExcluded = (name: string, patterns: string[]): boolean => {
    return patterns.some(pattern => pattern === name || (pattern.endsWith(':') && name.startsWith(pattern)));
}

/*
 * A pattern as it's stored: normalized like a tag name (trimmed, whitespace collapsed, lowercase). Throws a 400 for
 * a non-string, an empty pattern, or a leading "-", which a tag name can't have either.
 */
const normalizePattern = (raw: unknown): string => {
    if (typeof raw !== 'string') {
        throw createError(400, 'Each pattern must be a string');
    }
    const pattern = raw.trim().replace(/\s+/g, ' ').toLowerCase();
    if (pattern === '') {
        throw createError(400, 'A pattern can\'t be empty');
    }
    if (pattern.startsWith('-')) {
        throw createError(400, 'A pattern can\'t start with "-"');
    }
    return pattern;
}

export {
    MODEL_VERSION, MU0, SIGMA0, BETA, TAU, LOWER_BOUND_Z,
    EPSILON, ANCHOR_SAMPLE, OPPONENT_SAMPLE, RECENT_MATCHUPS, MATCHUP_TRIES, MIN_POOL_TAGS, MAX_EXCLUSIONS,
    prior, withoutShared, applyComparison, winProbability, meanSigmaSq, isExcluded, normalizePattern,
};

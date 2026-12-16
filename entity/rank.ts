/*
 * Types for tag ranking (specs/trueskill). What the /rank routes answer with lives in api-types/rank.ts, which the
 * front end shares; Affinity is the server's own.
 */
export type { ComparisonResult, Comparison, TagAffinityView, Matchup, AgreementItem, Agreement, RankExclusions } from '../api-types/rank';

/* The model's state for one tag: mu is the affinity (0 is neutral), sigma how uncertain it still is. */
interface Affinity {
    mu: number;
    sigma: number;
    comparisons: number; // how many applied comparisons changed it
}

export { Affinity };

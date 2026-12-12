/* Types for tag ranking (specs/trueskill): comparisons, tag affinities and what the /rank routes answer with. */
import { MediaNode } from './mediaNode';

type ComparisonResult = 'left' | 'right' | 'draw';

/* The model's state for one tag: mu is the affinity (0 is neutral), sigma how uncertain it still is. */
interface Affinity {
    mu: number;
    sigma: number;
    comparisons: number; // how many applied comparisons changed it
}

/* One answer, as the /rank/comparisons routes return it. */
interface Comparison {
    id: number;
    left: number; // media ID
    right: number;
    result: ComparisonResult;
    createdAt: number; // ms since epoch
}

/* One entry of GET /rank/tags. */
interface TagAffinityView {
    name: string;
    affinity: number;
    sigma: number;
    lowerBound: number; // affinity - 3 sigma: orders tag lists, never scores media
    comparisons: number;
}

interface Matchup {
    left: MediaNode;
    right: MediaNode;
    winProbability: number; // the predicted chance that left wins
}

interface AgreementItem {
    mediaID: number;
    rating: number;
    rankScore: number;
    residual: number; // rating percentile minus rank score percentile, from -1 to 1
}

/* GET /rank/agreement: how well rank scores follow the user's star ratings. */
interface Agreement {
    items: number;
    correlation: number | null; // Spearman; null with fewer than 10 items
    aboveModel: AgreementItem[]; // rated higher than their tags predict
    belowModel: AgreementItem[]; // rated lower than their tags predict
}

export { ComparisonResult, Affinity, Comparison, TagAffinityView, Matchup, AgreementItem, Agreement };

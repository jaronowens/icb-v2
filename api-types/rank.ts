/* Response types for the /rank routes (tag ranking). */
import type { MediaNode } from './media';

export type ComparisonResult = 'left' | 'right' | 'draw';

/* POST /rank/comparisons (201), GET /rank/comparisons, and DELETE /rank/comparisons/latest (undo). */
export interface Comparison {
    id: number;
    left: number; // media ID
    right: number;
    result: ComparisonResult;
    createdAt: number; // ms since epoch
}

/* One entry of GET /rank/tags. */
export interface TagAffinityView {
    name: string;
    affinity: number;
    sigma: number;
    lowerBound: number; // affinity - 3 sigma: orders tag lists, never scores media
    comparisons: number;
}

/* GET /rank/matchup. */
export interface Matchup {
    left: MediaNode;
    right: MediaNode;
    winProbability: number; // the predicted chance that left wins
}

/* GET /rank/exclusions: tag patterns left out of ranking. */
export interface RankExclusions {
    patterns: string[];
}

export interface AgreementItem {
    mediaID: number;
    rating: number;
    rankScore: number;
    residual: number; // rating percentile minus rank score percentile, from -1 to 1
}

/* GET /rank/agreement: how well rank scores follow the user's star ratings. */
export interface Agreement {
    items: number;
    correlation: number | null; // Spearman; null with fewer than 10 items
    aboveModel: AgreementItem[]; // rated higher than their tags predict
    belowModel: AgreementItem[]; // rated lower than their tags predict
}

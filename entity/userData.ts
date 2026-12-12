/* Types for user data (specs/13-user-data): core values per media, installed apps and saved searches. */

type Reaction = 'like' | 'dislike';

/* A user's core data for one media node. A pair with no stored row reads as { null, null, 0, 0, 0 }. */
interface UserMediaData {
    mediaID: number;
    rating: number | null; // 0 to 5, null for unrated
    reaction: Reaction | null;
    views: number; // every time an app showed it
    chances: number; // every time it was shown and could have been picked (specs/14-chances)
    picks: number;
}

/* One entry of PATCH /user/media. A field that's left out is unchanged, and null clears rating or reaction. */
interface UserMediaChange {
    mediaID: number;
    rating?: number | null;
    reaction?: Reaction | null;
    inc?: { views?: number; chances?: number; picks?: number };
}

/* One entry of PATCH /apps/:appID/media. `set` shallow-merges (null removes a key); `inc` adds to numeric keys. */
interface AppMediaChange {
    mediaID: number;
    set?: Record<string, unknown>;
    inc?: Record<string, number>;
}

interface InstalledApp {
    appID: string;
    enabled: boolean;
    settings: Record<string, unknown>;
    createdAt: number; // ms since epoch
    updatedAt: number;
}

/* A saved search's query: the GET /media parameters, with `tags` as the JSON array and every other value a string. */
type SavedQuery = Record<string, string | unknown[]>;

interface SavedSearch {
    id: number;
    name: string;
    description: string | null;
    query: SavedQuery;
    position: number;
    createdAt: number;
    updatedAt: number;
    unknownTags?: string[]; // tags in the query that no longer exist
}

export { Reaction, UserMediaData, UserMediaChange, AppMediaChange, InstalledApp, SavedQuery, SavedSearch };

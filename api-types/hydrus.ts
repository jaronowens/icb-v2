/* Response types for the /hydrus routes. */
import type { MediaNode, Reaction } from './media';
import type { JobStatus } from './status';

/* GET /hydrus, and PUT /hydrus (201 created, 200 updated). The access key never leaves the server. */
export interface HydrusConnectionStatus {
    url: string;
    userID: number | null; // the linked user; null after that user is deleted
    tagServices: string[];
    pushTagService: string;
    ratingService: string | null;
    reactionService: string | null;
    importDirectory: string | null; // where bought files go: a directory name from directories.json
    mirrorDomains: string[] | null; // the file domains the sync mirrors; null for every local file domain
    hasAccessKey: true;
    state: 'connected' | 'unreachable' | 'unauthorized';
    error?: string;
    hydrusVersion: number | null;
    apiVersion: number | null;
    missingPermissions: string[];
}

/* One entry of GET /hydrus/services. */
export interface HydrusService {
    key: string;
    name: string;
    type: number;
    typePretty: string;
    minStars?: number; // numerical rating services only
    maxStars?: number;
    allowsZero?: boolean;
}

export interface HydrusSyncTotals {
    checked: number;
    linked: number;
    mimiTagsAdded: number;
    mimiTagsRemoved: number;
    hydrusTagsAdded: number;
    hydrusTagsRemoved: number;
    mimiRatingsChanged: number; // rating and reaction values Mimi took from Hydrus
    hydrusRatingsChanged: number; // rating and reaction values Hydrus took from Mimi
    conflicts: number;
    skippedItems: number;
    created: number; // loaned rows made for new files in the mirrored domains (specs/19-hydrus-mirror); a dry run counts them
    pruned: number; // rows removed because they only mirrored Hydrus and their file left the mirror; a dry run counts them
}

export interface ValueChange<T> {
    from: T | null;
    to: T | null;
}

export interface HydrusSyncItem {
    mediaID: number;
    hash: string;
    mimi?: { tagsAdded: string[]; tagsRemoved: string[]; rating?: ValueChange<number>; reaction?: ValueChange<Reaction> };
    hydrus?: {
        tags: Record<string, { add?: string[]; delete?: string[] }>; // by tag service key
        rating?: ValueChange<number>;
        reaction?: ValueChange<Reaction>;
    };
    conflicts?: string[]; // "tag:<name>", "rating" or "reaction"
    skipped?: string; // why the item, or one of its values, wasn't synced
}

export interface HydrusSyncReport {
    dryRun: boolean;
    state: 'running' | 'done' | 'failed';
    startedAt: number; // ms since epoch
    finishedAt: number | null;
    error?: string;
    totals: HydrusSyncTotals;
    items: HydrusSyncItem[];
    skippedTags: { mediaID: number; serviceKey: string; tag: string }[];
    displayOnlyTags: number;
}

/* POST /hydrus/sync (202) and GET /hydrus/sync. report is null before the first sync. */
export interface HydrusSyncResponse {
    status: JobStatus;
    report: HydrusSyncReport | null;
}

/*
 * GET /hydrus/files: a search of a Hydrus file domain, in Hydrus's own terms (specs/19-hydrus-mirror). total is Hydrus's
 * match count; items are the rows Mimi has for the page, in Hydrus's order; missing counts the page's files with no row.
 */
export interface HydrusFileSearch {
    total: number;
    missing: number;
    items: MediaNode[];
}

/*
 * What happened to one item in POST /hydrus/files/buy, /domains or /trash. status is one of 'bought', 'done',
 * 'deleted', 'failed', 'local', 'already local', 'not loaned', 'not in Hydrus' or 'use trash'; reason explains some.
 */
export interface HydrusItemStatus {
    id: number;
    status: string;
    reason?: string;
}

/* POST /hydrus/files/buy, /domains and /trash. */
export interface HydrusItemResults {
    results: HydrusItemStatus[];
}

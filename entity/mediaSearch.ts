import { Reaction } from './userData';

/* One tag in a GET /media?tags= query: a normalized name, and whether the media must NOT have it. */
interface TagTerm {
    name: string;
    negated: boolean;
}

/* Outer array = AND, inner array = OR (a bare string in the query becomes a group of one). */
type TagQuery = TagTerm[][];

/* One item of a rating, picks, views or chances filter: an inclusive range (max null = no upper bound), or 'none' (rating only). */
type RangeItem = { min: number, max: number | null } | 'none';

type MediaSort = 'id' | 'newest' | 'rating' | 'picks' | 'views' | 'chances' | 'rank';

/* The parsed GET /media query parameters. A field that's left out doesn't filter. */
interface MediaSearch {
    name?: string;
    extensions?: string[]; // the extension plus its aliases, e.g. ['jpg', 'jpeg']
    isVideo?: boolean;
    hash?: string; // normalized to lowercase hex, without a sha256: prefix
    tags?: TagQuery; // left out when the array is []
    // where the file comes from (specs/19-hydrus-mirror): local files only, or loaned files from Hydrus only
    fileSource?: 'local' | 'hydrus';
    domains?: string[]; // Hydrus local file domain keys, ORed: only files in one of them (specs/19-hydrus-mirror)
    count?: number; // a positive integer, at most MAX_COUNT; left out means no limit here (GET /media defaults it)
    // The user-data filters apply to the user running the search. Items in one list are ORed.
    reaction?: (Reaction | 'none')[];
    rating?: RangeItem[];
    picks?: RangeItem[];
    views?: RangeItem[];
    chances?: RangeItem[];
    sort?: MediaSort; // left out means 'id'; newest is id descending
}

/* What to attach to each result, parsed apart from the filters: it changes how results are returned, not which match. */
interface MediaIncludes {
    user: boolean; // include=user
    rank: boolean; // include=rank: the caller's rank score (specs/trueskill)
    apps: string[] | '*' | null; // apps=a,b or apps=*; null when not asked for
}

export { TagTerm, TagQuery, RangeItem, MediaSort, MediaSearch, MediaIncludes };

/* Types for the /media and /user/media routes. */

export type Reaction = 'like' | 'dislike';

/* Where a media item's file comes from: a local file, a file loaned from Hydrus, or none. */
export type FileSource = 'local' | 'hydrus' | null;

/* The caller's core data for one media item, as ?include=user adds it. */
export interface UserMediaValues {
    rating: number | null; // 0 to 5, null for unrated
    reaction: Reaction | null;
    views: number;
    chances: number;
    picks: number;
}

/*
 * An entry in GET /media, GET /search/:id/media, GET /hydrus/files, and the media in collections and matchups.
 * With no file anywhere (fileSource null), every file field is null. GET /media only returns mounted items,
 * so its entries always have a local file (MediaNodeWithFile).
 */
export interface MediaNode {
    id: number;
    name: string | null;
    width: number | null; // also null when the file can't be measured (videos, unreadable images)
    height: number | null;
    extension: string | null;
    isVideo: boolean | null;
    source: string | null;
    tags: string[]; // sorted by name, [] if it has none
    imageURL: string | null;
    imageHash: string;
    previewURL: string | null; // a thumbnail for jpg/jpeg/png/webp, otherwise the same as imageURL
    fileSource: FileSource;
    user?: UserMediaValues; // with ?include=user
    rankScore?: number | null; // with ?include=rank; null with no tag affinities
    apps?: Record<string, Record<string, unknown>>; // with ?apps=, by app ID
}

/* A MediaNode that has a file, local or loaned from Hydrus. */
export type MediaNodeWithFile = MediaNode & {
    name: string;
    extension: string;
    isVideo: boolean;
    imageURL: string;
    previewURL: string;
    fileSource: 'local' | 'hydrus';
};

/* One local file behind a media item. */
export interface MediaFile {
    id: number;
    name: string;
    extension: string;
    isVideo: boolean;
    imageURL: string;
    previewURL: string;
    source: string;
}

/* GET /media/:id and PUT /media/:id: the entry plus every local file behind it, representative first. */
export interface MediaDetail extends MediaNode {
    isMounted: boolean;
    files: MediaFile[]; // [] for unmounted media
    hydrus: { syncedAt: number } | null; // when it last synced with Hydrus; null if it never has
}

/* GET /media/unmounted. Unlike MediaDetail, it has no files or hydrus fields. */
/*
 * One page of a list (specs/19-hydrus-mirror): GET /media, GET /search/:id/media and GET /media/unmounted. `total` counts
 * every match; `items` holds `count` of them (100 by default, at most 500) from `offset`.
 */
export interface MediaPage<T = MediaNode> {
    total: number;
    items: T[];
}

export interface UnmountedMediaNode extends MediaNode {
    isMounted: false;
}

/* POST /media: 201 for a new image, 200 if it was already known. */
export interface AddMediaResponse {
    id: number;
}

/* POST /media 409: the file's hash is on the deleted-media blacklist. */
export interface BlacklistedMediaError {
    error: string;
    imageHash: string;
}

/* DELETE /media with { media: [...] }: IDs in the order given. */
export interface DeleteMediaResponse {
    deleted: number[];
    notFound: number[];
}

/* GET /media/deleted: the blacklist, newest first. name, extension and tags are a snapshot from deletion time. */
export interface DeletedMedia {
    imageHash: string;
    deletedAt: number; // ms since epoch
    name: string | null;
    extension: string | null;
    tags: string[];
    files: { imageURL: string }[]; // the files with this hash still on disk
}

/* DELETE /media/deleted/:hash. mediaID is null if no file with the hash is on disk yet. */
export interface RestoreMediaResponse {
    imageHash: string;
    mediaID: number | null;
}

/* GET /user/media, GET /user/media/:mediaID, PATCH /user/media. Untouched media reads as { null, null, 0, 0, 0 }. */
export interface UserMediaData extends UserMediaValues {
    mediaID: number;
}

/* One entry of the PATCH /user/media body. A field left out is unchanged; null clears rating or reaction. */
export interface UserMediaChange {
    mediaID: number;
    rating?: number | null;
    reaction?: Reaction | null;
    inc?: { views?: number; chances?: number; picks?: number };
}

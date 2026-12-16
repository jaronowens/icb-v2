import { UserMediaData } from './userData';

/*
 * An entry in GET /media. A loaned item's file fields come from Hydrus (specs/18-hydrus-loaned-media). With no file
 * anywhere, every file field is null.
 */
interface MediaNode {
    id: number;
    name: string;
    width: number | null; // NULL when the file can't be measured (videos, unreadable images)
    height: number | null;
    extension: string,
    isVideo: boolean;
    source: string;
    tags: string[]; // sorted by name, [] if it has none
    imageURL: string;
    imageHash: string;
    previewURL: string; // a thumbnail for jpg/jpeg/png/webp, otherwise the same as imageURL. null for unmounted media
    fileSource: 'local' | 'hydrus' | null; // where the file comes from (specs/18-hydrus-loaned-media); null with no file
    user?: UserMediaValues; // with include=user: the caller's data for this media
    rankScore?: number | null; // with include=rank: the caller's rank score (specs/trueskill), null with no affinities
    apps?: Record<string, Record<string, unknown>>; // with apps=: the caller's app data, by app ID
}

/* The caller's core data for one media node, as include=user returns it. */
type UserMediaValues = Pick<UserMediaData, 'rating' | 'reaction' | 'views' | 'chances' | 'picks'>;

/* One Local file behind a Media row. */
interface MediaFile {
    id: number;
    name: string;
    extension: string;
    isVideo: boolean;
    imageURL: string;
    previewURL: string; // a thumbnail for jpg/jpeg/png/webp, otherwise the same as imageURL
    source: string;
}

/* GET /media/:id: the entry plus every file behind it, representative first. Unmounted media have no files. */
interface MediaDetail extends MediaNode {
    isMounted: boolean;
    files: MediaFile[];
    hydrus?: { syncedAt: number } | null; // when the item last synced with Hydrus; null if it never has (specs/16-hydrus-integration)
}

export { MediaNode, MediaFile, MediaDetail };

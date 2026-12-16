/*
 * Thumbnail settings and path rules, shared by previewURL, the /thumbnails route and the thumbnail service (specs/10-thumbnails).
 * Pure functions with no sharp import, so the media service can use them without loading sharp.
 */
import { absoluteURL } from "../util/requestURL";

/* Files with these extensions get a thumbnail. Same types as PERCEPTUAL_TYPES, but kept separate so the two can change on their own. */
const THUMBNAIL_TYPES: string[] = ['jpg', 'jpeg', 'png', 'webp'];

/* Target shortest side in pixels. */
const THUMBNAIL_SIZE: number = 900;

/* The only sizes ever generated, so a request can't make the server create files of any size it likes. */
const THUMBNAIL_SIZES: number[] = [900];

/* The long side is capped at this many times the short side. */
const LONG_SIDE_RATIO: number = 3;

/* An identity hash: the lowercase hex sha256 of the file's bytes. */
const IDENTITY_HASH = /^[0-9a-f]{64}$/;

/* Path of a thumbnail inside the thumbnail folder: <aa>/<hex>-<size>.webp, where <aa> is the first two hex characters. */
const thumbnailRelativePath = (hex: string, size: number): string => `${hex.slice(0, 2)}/${hex}-${size}.webp`;

/**
 * The previewURL for a file, as an absolute URL on the current request's host: its thumbnail for the THUMBNAIL_TYPES,
 * otherwise its own file. `imagePath` is the stored path (Local.imageURL).
 * It doesn't depend on whether the thumbnail exists yet: /thumbnails makes it on the first request.
 * Unmounted media (null imagePath) have no preview. A malformed hash falls back to the file rather than a broken URL.
 */
const previewURL = (imagePath: string | null, imageHash: string | null, extension: string | null): string | null => {
    if (imagePath === null) {
        return null;
    }
    if (extension === null || !THUMBNAIL_TYPES.includes(extension) || imageHash === null || !IDENTITY_HASH.test(imageHash)) {
        return absoluteURL(imagePath);
    }
    return absoluteURL(`/thumbnails/${thumbnailRelativePath(imageHash, THUMBNAIL_SIZE)}`);
}

export { THUMBNAIL_TYPES, THUMBNAIL_SIZE, THUMBNAIL_SIZES, LONG_SIDE_RATIO, thumbnailRelativePath, previewURL };

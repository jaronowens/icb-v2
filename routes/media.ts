import { Router } from 'express';
import createError from 'http-errors';
import { searchMediaNodes, getMediaDetail, getUnmountedMediaNodes, addLocalFile, updateMediaTags } from '../service/mediaService';
import { deleteMedia, parseDeleteBody, listDeleted, restoreHash } from '../service/mediaDeletionService';
import { authenticate, parseId } from './middleware';
import type { AddMediaResponse, BlacklistedMediaError, DeleteMediaResponse, RestoreMediaResponse } from '../api-types/media';

// Every route here sits behind requireDatabase (see app.ts), so startup sync has finished before any of them run.
// Handlers are async and let errors through: Express 5 sends a rejected promise to the error handler in app.ts.
// Authentication is per-route (not router.use), so a route can't become protected or open by accident because of where it
// sits. Every route here is protected (authenticate); in single-user mode that needs no token. Any authenticated user can
// delete and restore media, as they can edit tags: media is shared (specs/17-media-deletion).
// Open routes: none. The image files and thumbnails these entries point to are served outside this router, without a token.
const router = Router();

/*
 * GET the mounted media items, one per Media row, using its representative file, ordered by `sort` (id by default).
 * Every filter given must match; with none, every mounted item comes back. Unknown or repeated parameters give a 400.
 *   name      case-insensitive (ASCII only) substring of the file name
 *   extension one of the supported file types; jpg and jpeg match each other
 *   isVideo  true or false
 *   hash      <64 hex>, optionally prefixed with sha256:; a 404 if no mounted item has it
 *   tags      JSON-URL-encoded array: items are ANDed, an inner array is an OR group, a leading - negates,
 *             e.g. ["elf",["sfw","-nsfw"]] means elf AND (sfw OR NOT nsfw)
 *   reaction  comma list, ORed, of like, dislike and none (no reaction), e.g. like,none. Your own reactions
 *   rating    comma list, ORed, of N, N-M, N- (N or more) and none (unrated); N and M are 0 to 5, e.g. none,4-
 *   picks     comma list, ORed, of N, N-M and N-, whole numbers of 0 or more. Media you've never picked has 0
 *   views     the same as picks, for views
 *   chances   the same as picks, for chances (times shown where the media could be picked)
 *   sort      id (the default, ascending), or rating, picks, views, chances or rank: descending, ties by id, unrated
 *             last for rating, no rank score last for rank (specs/trueskill)
 *   count     a positive integer: at most this many items, from the start of the sort order
 *   include   a comma list of user and rank. user: add `user: { rating, reaction, views, chances, picks }` (the
 *             caller's data) to each item. rank: add `rankScore` (the caller's rank score, or null)
 *   apps      * or a comma list of app IDs: add `apps: { <appID>: {...} }` (the caller's app data) to each item.
 *             Every listed app appears, as {} with no data; * adds only the apps that have data
 */
router.get('/', authenticate, async (req, res) => {
    // the app's shared connection, opened in bin/www.ts
    const db = await req.app.locals.db;
    res.json(await searchMediaNodes(db, res.locals.user, req.query));
});

/* GET one page of the unmounted media items (count, offset). Registered before /:id, which would otherwise match it. */
router.get('/unmounted', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    res.json(await getUnmountedMediaNodes(db, req.query));
});

/*
 * GET the blacklist of deleted media, newest first: [{ imageHash, deletedAt, name, extension, tags, files: [{ imageURL }] }].
 * name, extension and tags are a snapshot from when it was deleted; files are the files with that hash still on disk.
 * Registered before /:id, which would otherwise match it.
 */
router.get('/deleted', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    res.json(await listDeleted(db));
});

/*
 * Restore a deleted hash: <64 hex>, any case, optionally prefixed with sha256:. Answers { imageHash, mediaID }, where
 * mediaID is a new row for the files with that hash on disk, with no tags or user data, or null if there are none (a
 * row is then made when one appears). 404 if the hash isn't on the blacklist. Registered before /:id.
 */
router.delete('/deleted/:hash', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    const { imageHash, mediaID, created } = await restoreHash(db, req.app.locals.thumbnails ?? null, req.params.hash as string);
    // a new row needs its perceptual hash, as for POST /media
    if (created) {
        req.app.locals.perceptualHashing?.trigger();
    }
    res.json({ imageHash, mediaID } satisfies RestoreMediaResponse);
});

/* GET one media item, mounted or not, with every file behind it. Takes only ?include= and ?apps=, as GET /media does. */
router.get('/:id', authenticate, async (req, res) => {
    const id = parseId(req.params.id as string);
    const db = await req.app.locals.db;
    const media = await getMediaDetail(db, res.locals.user, id, req.query);
    if (!media) {
        throw createError(404, `Media ${id} not found`);
    }
    res.json(media);
});

/*
 * Register a file in a mounted directory: { "filepath": "<path>" }. 201 for a new image, 200 if it was already known.
 * 409 { error, imageHash } if its hash was deleted (the blacklist): the file is recorded, but gets no Media row.
 */
router.post('/', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    const result = await addLocalFile(db, req.app.locals.directories, req.body?.filepath);
    // answered here, after addLocalFile's transaction committed: throwing inside it would roll back the Local row
    if (result.blacklisted === true) {
        res.status(409).json({
            error: `This file's media was deleted (hash ${result.imageHash}). Restore it with DELETE /media/deleted/${result.imageHash}`,
            imageHash: result.imageHash,
        } satisfies BlacklistedMediaError);
        return;
    }
    const { id, created } = result;
    // a new image needs its perceptual hash; the job runs in the background, after the row is committed
    if (created) {
        req.app.locals.perceptualHashing?.trigger();
    }
    res.status(created ? 201 : 200).json({ id } satisfies AddMediaResponse);
});

/*
 * Replace one media item's tags: ?tags=<JSON-URL-encoded array of strings>, e.g. ?tags=%5B%22elf%22%5D.
 * Tags that don't exist yet are created; ?tags=%5B%5D removes them all. Answers with the item as GET /media/:id does.
 */
router.put('/:id', authenticate, async (req, res) => {
    const id = parseId(req.params.id as string);
    const db = await req.app.locals.db;
    res.json(await updateMediaTags(db, id, req.query.tags));
});

/*
 * Delete one media item: its row and everything that hangs off it (collections, tags, every user's data, app data, the
 * Hydrus record), and put its hash on the blacklist so its files stay hidden. Files on disk and Hydrus are untouched.
 * 204, or 404 if there's no such row.
 */
router.delete('/:id', authenticate, async (req, res) => {
    const id = parseId(req.params.id as string);
    const db = await req.app.locals.db;
    const { deleted } = await deleteMedia(db, req.app.locals.thumbnails ?? null, [id]);
    if (deleted.length === 0) {
        throw createError(404, `Media ${id} not found`);
    }
    res.status(204).end();
});

/*
 * Delete several media items in one transaction: { "media": [<id>, ...] }, 1 to 500 IDs. IDs with no row are skipped.
 * Answers { deleted, notFound }, each in the order given.
 */
router.delete('/', authenticate, async (req, res) => {
    const ids = parseDeleteBody(req.body);
    const db = await req.app.locals.db;
    const { deleted, notFound } = await deleteMedia(db, req.app.locals.thumbnails ?? null, ids);
    res.json({ deleted, notFound } satisfies DeleteMediaResponse);
});

export default router;

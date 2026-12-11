import { Router } from 'express';
import { authenticate } from './middleware';
import { listTags, getTagDetail, createTag, renameOrMergeTag, removeTag } from '../service/tagService';

// Behind requireDatabase (see app.ts), like /media. Authentication is per-route (not router.use), so a route can't
// become protected or open by accident because of where it sits.
//
// Open routes: none.
// Protected routes (authenticate): all of them. Tags are shared by all users, but only signed-in users may read or change them.
//
// Tag names in the path are percent-encoded by the client
// (Express decodes them) and normalized by the service, so /tags/Elf and /tags/elf are the same tag.
const router = Router();

/* GET every tag name, sorted. */
router.get('/', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    res.json(await listTags(db));
});

/* GET one tag with the number of media linked to it: { name, count }. */
router.get('/:tagName', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    res.json(await getTagDetail(db, req.params.tagName));
});

/* Add a tag: 201 { name, url } if it's new, 200 with the existing tag's { name, url } if it isn't. */
router.post('/:tagName', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    const { tag, created } = await createTag(db, req.params.tagName);
    res.location(tag.url).status(created ? 201 : 200).json(tag);
});

/* Rename a tag: { "name": "<new name>" }. Renaming onto an existing tag merges the two. Answers { name, url }. */
router.put('/:tagName', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    res.json(await renameOrMergeTag(db, req.params.tagName, req.body?.name));
});

/* Delete a tag and unlink every media item from it. */
router.delete('/:tagName', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    await removeTag(db, req.params.tagName);
    res.sendStatus(204);
});

export default router;

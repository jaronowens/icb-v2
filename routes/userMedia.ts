import { Router } from 'express';
import createError from 'http-errors';
import { authenticate, parseId } from './middleware';
import { getUserMedia, applyUserMediaChanges, MAX_BATCH } from '../service/userMediaService';
import { getExistingMediaIDs } from '../repository/collections';
import { parseIdList } from '../util/queryParams';

// Behind requireDatabase (see app.ts), mounted at /user/media before /user. Authentication is per-route (not
// router.use), so a route can't become protected or open by accident because of where it sits.
//
// Open routes: none.
// Protected routes (authenticate): all of them. The data belongs to the current user.
// - GET /?ids=1,2,3: the user's data for those media, in the order asked. Required, at most 5,000 ids.
// - GET /:mediaID: the user's data for one media node; 404 if there is no such media.
// - PATCH /: apply a batch of changes (a bare JSON array) and answer with the updated rows.
const router = Router();

/* GET the user's data for a list of media: [{ mediaID, rating, reaction, views, chances, picks }], in the order of ?ids=. */
router.get('/', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    const ids = parseIdList(req.query.ids, MAX_BATCH);
    res.json(await getUserMedia(db, res.locals.user, ids));
});

/* GET the user's data for one media node. Defaults (unrated, no reaction, 0, 0, 0) for one they haven't touched. */
router.get('/:mediaID', authenticate, async (req, res) => {
    const mediaID = parseId(req.params.mediaID as string);
    const db = await req.app.locals.db;
    if (!(await getExistingMediaIDs(db, [mediaID])).has(mediaID)) {
        throw createError(404, `Media ${mediaID} not found`);
    }
    const [data] = await getUserMedia(db, res.locals.user, [mediaID]);
    res.json(data);
});

/* PATCH a batch of changes: [{ mediaID, rating?, reaction?, inc?: { views?, chances?, picks? } }]. 200 with the updated rows. */
router.patch('/', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    res.json(await applyUserMediaChanges(db, res.locals.user, req.body));
});

export default router;

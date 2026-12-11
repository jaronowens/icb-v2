import { Router } from 'express';
import { authenticate, parseId } from './middleware';
import {
    listSearches,
    reorderSearches,
    getSearch,
    runSearch,
    createSearch,
    updateSearch,
    deleteSearch,
} from '../service/savedSearchService';

// Behind requireDatabase (see app.ts). Authentication is per-route (not router.use), so a route can't become
// protected or open by accident because of where it sits. Saved searches (specs/13-user-data) are named GET /media queries.
//
// Open routes: none.
// Protected routes (authenticate): all of them. Saved searches belong to the current user; another user's is a 404.
// - GET /: list the user's saved searches.
// - PUT /order: reorder them. Registered before /:id so "order" is not read as an id.
// - GET /:id, PUT /:id, DELETE /:id: act on one saved search.
// - GET /:id/media: run a saved search, with the request's query parameters laid over the saved ones.
// - POST /: create a saved search.
const router = Router();

/* GET a list of the current user's saved searches. */
router.get('/', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    res.json(await listSearches(db, res.locals.user));
});

/* Reorder the current user's saved searches. Before /:id on purpose. */
router.put('/order', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    await reorderSearches(db, res.locals.user, req.body);
    res.sendStatus(204);
});

/* GET a specific saved search by its ID, with the tags in its query that no longer exist. */
router.get('/:id', authenticate, async (req, res) => {
    const id = parseId(req.params.id as string);
    const db = await req.app.locals.db;
    res.json(await getSearch(db, res.locals.user, id));
});

/* Run a saved search: the same answer as GET /media with the saved query, plus any parameters on this request. */
router.get('/:id/media', authenticate, async (req, res) => {
    const id = parseId(req.params.id as string);
    const db = await req.app.locals.db;
    res.json(await runSearch(db, res.locals.user, id, req.query));
});

/* Create a saved search with the incoming data: 201 with a Location header. */
router.post('/', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    // req.body is undefined without a JSON body; the service rejects it with a 400
    const result = await createSearch(db, res.locals.user, req.body);
    res.location(`/search/${result.id}`).status(201).json(result);
});

/* Update a saved search with the incoming data. */
router.put('/:id', authenticate, async (req, res) => {
    const id = parseId(req.params.id as string);
    const db = await req.app.locals.db;
    res.json(await updateSearch(db, res.locals.user, id, req.body));
});

/* Delete a saved search. */
router.delete('/:id', authenticate, async (req, res) => {
    const id = parseId(req.params.id as string);
    const db = await req.app.locals.db;
    await deleteSearch(db, res.locals.user, id);
    res.sendStatus(204);
});

export default router;

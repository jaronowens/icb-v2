import { Router } from 'express';
import { authenticate, parseId } from './middleware';
import {
    listCollections,
    reorderCollections,
    getCollection,
    createCollection,
    updateCollection,
    deleteCollection,
} from '../service/collectionService';

// Behind requireDatabase (see app.ts). Authentication is per-route (not router.use), so a route can't become
// protected or open by accident because of where it sits.
//
// Open routes: none.
// Protected routes (authenticate): all of them. Collections belong to the current user.
// - GET /: list the user's collections.
// - PUT /order: reorder the collections. Registered before /:id so "order" is not read as an id.
// - GET /:id, PUT /:id, DELETE /:id: act on one collection.
// - POST /: create a collection.
const router = Router();

/* GET a list of the current user's collections. */
router.get('/', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    res.json(await listCollections(db, res.locals.user, req.query));
});

/* Reorder the current user's collections. Before /:id on purpose. */
router.put('/order', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    await reorderCollections(db, res.locals.user, req.body);
    res.sendStatus(204);
});

/* GET a specific collection by its ID. */
router.get('/:id', authenticate, async (req, res) => {
    const id = parseId(req.params.id as string);
    const db = await req.app.locals.db;
    res.json(await getCollection(db, res.locals.user, id, req.query));
});

/* Create a new collection with the incoming data: 201 with a Location header. */
router.post('/', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    // req.body is undefined without a JSON body; the service rejects it with a 400
    const result = await createCollection(db, res.locals.user, req.body);
    res.location(`/collection/${result.id}`).status(201).json(result);
});

/* Update a collection with the incoming data. */
router.put('/:id', authenticate, async (req, res) => {
    const id = parseId(req.params.id as string);
    const db = await req.app.locals.db;
    res.json(await updateCollection(db, res.locals.user, id, req.body));
});

/* Delete a collection. */
router.delete('/:id', authenticate, async (req, res) => {
    const id = parseId(req.params.id as string);
    const db = await req.app.locals.db;
    await deleteCollection(db, res.locals.user, id);
    res.sendStatus(204);
});

export default router;

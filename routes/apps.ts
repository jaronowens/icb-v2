import { Router } from 'express';
import { authenticate, parseId } from './middleware';
import {
    getAppMedia,
    getAppMediaItem,
    patchAppMedia,
    listDocuments,
    getDocument,
    putDocument,
    deleteDocument,
} from '../service/appService';

// Mounted at /apps, behind requireDatabase (see app.ts). App data: per-media JSON and documents under an app ID
// (specs/13-user-data). Authentication is per-route (not router.use), so a route can't become protected or open by
// accident because of where it sits.
//
// Open routes: none.
// Protected routes (authenticate): all of them. App data belongs to the current user.
// - GET /:appID/media: bulk read with ?ids=, or a paged list of everything.
// - GET /:appID/media/:mediaID: one media node's data.
// - PATCH /:appID/media: a batch of set and inc changes.
// - GET /:appID/documents: list document keys, optionally with ?prefix=.
// - GET, PUT, DELETE /:appID/documents/*key: one document. The key can contain "/".
const router = Router();

/* The document key from the splat: Express 5 gives the path segments as an array. */
const documentKey = (raw: string | string[]): string => Array.isArray(raw) ? raw.join('/') : raw;

/* GET the app's media data: { "<id>": data } for ?ids=, otherwise { items, next } pages. */
router.get('/:appID/media', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    res.json(await getAppMedia(db, res.locals.user, req.params.appID, req.query));
});

/* PATCH a batch of { mediaID, set?, inc? } changes. The body is a bare JSON array. */
router.patch('/:appID/media', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    res.json(await patchAppMedia(db, res.locals.user, req.params.appID, req.body));
});

/* GET the app's data for one media node: {} if there is none. */
router.get('/:appID/media/:mediaID', authenticate, async (req, res) => {
    const mediaID = parseId(req.params.mediaID as string);
    const db = await req.app.locals.db;
    res.json(await getAppMediaItem(db, res.locals.user, req.params.appID, mediaID));
});

/* GET the app's document keys. */
router.get('/:appID/documents', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    res.json(await listDocuments(db, res.locals.user, req.params.appID, req.query));
});

/* GET one document. */
router.get('/:appID/documents/*key', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    res.json(await getDocument(db, res.locals.user, req.params.appID, documentKey(req.params.key)));
});

/* Create (201) or replace (200) a document. The body, any JSON value, is its data. */
router.put('/:appID/documents/*key', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    // req.body is undefined without a JSON body; the service rejects it with a 400
    const { created, document } = await putDocument(db, res.locals.user, req.params.appID, documentKey(req.params.key), req.body);
    res.status(created ? 201 : 200).json(document);
});

/* Delete a document: 204, or 404 if it doesn't exist. */
router.delete('/:appID/documents/*key', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    await deleteDocument(db, res.locals.user, req.params.appID, documentKey(req.params.key));
    res.sendStatus(204);
});

export default router;

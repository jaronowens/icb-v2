import { Router } from 'express';
import { authenticate } from './middleware';
import {
    getConnectionStatus, saveConnection, deleteConnection, listServices, startSync, getSync,
} from '../service/hydrusService';

// Behind requireDatabase (see app.ts), mounted at /hydrus (specs/16-hydrus-integration).
//
// Open routes: none.
// Protected routes (authenticate): all of them. Once a connection exists, everything but GET / is for the linked user
// only (403 for anyone else); service/hydrusService.ts checks that.
// - GET /: the connection without its access key, and whether Hydrus answers. 404 with no connection.
// - PUT /: create or change the connection. 201 when created, 200 when changed.
// - DELETE /: remove the connection and the sync record. 204.
// - GET /services: Hydrus's services, for choosing settings.
// - POST /sync: start a sync, { dryRun?, media? }. 202.
// - GET /sync: the sync job's status and the last report.
const router = Router();

const factory = (req) => req.app.locals.hydrusClientFactory;
const job = (req) => req.app.locals.hydrusSync;

router.get('/', authenticate, async (req, res) => {
    res.json(await getConnectionStatus(await req.app.locals.db, factory(req)));
});

router.put('/', authenticate, async (req, res) => {
    const { status, created } = await saveConnection(await req.app.locals.db, factory(req), job(req), res.locals.user, req.body);
    res.status(created ? 201 : 200).json(status);
});

router.delete('/', authenticate, async (req, res) => {
    await deleteConnection(await req.app.locals.db, job(req), res.locals.user);
    res.status(204).end();
});

router.get('/services', authenticate, async (req, res) => {
    res.json(await listServices(await req.app.locals.db, factory(req), res.locals.user));
});

router.post('/sync', authenticate, async (req, res) => {
    res.status(202).json(await startSync(await req.app.locals.db, factory(req), job(req), res.locals.user, req.body));
});

router.get('/sync', authenticate, async (req, res) => {
    res.json(await getSync(await req.app.locals.db, job(req), res.locals.user));
});

export default router;

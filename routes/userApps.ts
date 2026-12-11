import { Router } from 'express';
import { authenticate } from './middleware';
import { listApps, installOrUpdateApp, reorderApps, uninstallApp, parsePurge } from '../service/appService';

// Mounted at /user/apps, behind requireDatabase (see app.ts). A user's installed apps (specs/13-user-data).
// Authentication is per-route (not router.use), so a route can't become protected or open by accident because of
// where it sits.
//
// Open routes: none.
// Protected routes (authenticate): all of them. Installed apps belong to the current user.
// - GET /: list the installed apps.
// - PUT /order: reorder them. Registered before /:appID so "order" is not read as an app ID.
// - PUT /:appID: install an app, or update its enabled flag and settings.
// - DELETE /:appID: uninstall an app. ?purge=true also deletes its data.
const router = Router();

/* GET the current user's installed apps, in their order. */
router.get('/', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    res.json(await listApps(db, res.locals.user));
});

/* Reorder the current user's installed apps. Before /:appID on purpose. */
router.put('/order', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    await reorderApps(db, res.locals.user, req.body);
    res.sendStatus(204);
});

/* Install an app (201) or update it (200) with { enabled?, settings? }. */
router.put('/:appID', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    // req.body is undefined without a JSON body; the service rejects it with a 400
    const { app, created } = await installOrUpdateApp(db, res.locals.user, req.params.appID, req.body);
    if (created) {
        res.location(`/user/apps/${app.appID}`).status(201);
    }
    res.json(app);
});

/* Uninstall an app: 204, or 404 if it isn't installed. With ?purge=true its data goes too, installed or not. */
router.delete('/:appID', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    await uninstallApp(db, res.locals.user, req.params.appID, parsePurge(req.query));
    res.sendStatus(204);
});

export default router;

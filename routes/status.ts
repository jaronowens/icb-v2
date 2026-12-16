import { Router } from 'express';
import { IDLE_STATUS } from '../service/jobStatus';
import type { ServerStatus } from '../api-types/status';

const router = Router();

/* GET the server's readiness, so the front end can wait for startup sync to finish, and the progress of the background perceptual hashing, thumbnail and Hydrus sync jobs. */
router.get('/', (req, res) => {
    res.json({
        database: req.app.locals.dbStatus,
        perceptualHashing: req.app.locals.perceptualHashing?.status() ?? IDLE_STATUS,
        thumbnails: req.app.locals.thumbnailJob?.status() ?? IDLE_STATUS,
        hydrusSync: req.app.locals.hydrusSync?.status() ?? IDLE_STATUS,
    } satisfies ServerStatus);
});

export default router;

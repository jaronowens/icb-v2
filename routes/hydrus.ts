import { Router } from 'express';
import { authenticate } from './middleware';
import {
    getConnectionStatus, saveConnection, deleteConnection, listServices, startSync, getSync,
} from '../service/hydrusService';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { searchHydrusFiles, openHydrusFile, buyMedia, changeDomains, trashMedia } from '../service/hydrusFilesService';
import type { HydrusItemResults } from '../api-types/hydrus';

// Behind requireDatabase (see app.ts), mounted at /hydrus (specs/16-hydrus-integration).
//
// Open routes: GET /files/:hash, which serves files like the local ones (specs/18-hydrus-loaned-media).
// Protected routes (authenticate): all of them but GET /files/:hash. Once a connection exists, the connection and sync
// routes other than GET / are for the linked user only (403 for anyone else); service/hydrusService.ts checks that.
// - GET /: the connection without its access key, and whether Hydrus answers. 404 with no connection.
// - PUT /: create or change the connection. 201 when created, 200 when changed.
// - DELETE /: remove the connection and the sync record. 204.
// - GET /services: Hydrus's services, for choosing settings.
// - POST /sync: start a sync, { dryRun?, media? }. 202.
// - GET /sync: the sync job's status and the last report.
//
// Loaned media (specs/18-hydrus-loaned-media). Each needs a connection (404 without one) and answers 502 when Hydrus
// can't be reached.
// - GET /files: search Hydrus, answering with media nodes. Any user.
// - GET /files/:hash: a loaned file, streamed from Hydrus, with Range passed through. No token, like local files.
// - POST /files/buy { media }: copy loaned files into the import directory, making them local. Any user.
// - POST /files/domains { media, add?, remove? }: copy files into Hydrus file domains or take them out. Linked user.
// - POST /files/trash { media, reason? }: send loaned files to Hydrus's trash and delete them in Mimi. Linked user.
const router = Router();

/* The headers of Hydrus's answer that a file response passes on. */
const FILE_HEADERS: string[] = ['content-type', 'content-length', 'content-range', 'accept-ranges'];

const factory = (req) => req.app.locals.hydrusClientFactory;
const job = (req) => req.app.locals.hydrusSync;

router.get('/', authenticate, async (req, res) => {
    res.json(await getConnectionStatus(await req.app.locals.db, factory(req)));
});

router.put('/', authenticate, async (req, res) => {
    const { status, created } = await saveConnection(await req.app.locals.db, factory(req), job(req), res.locals.user, req.body, req.app.locals.directories);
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

router.get('/files', authenticate, async (req, res) => {
    res.json(await searchHydrusFiles(await req.app.locals.db, factory(req), res.locals.user, req.query as Record<string, unknown>));
});

router.post('/files/buy', authenticate, async (req, res) => {
    const { results, bought } = await buyMedia(await req.app.locals.db, factory(req), req.app.locals.directories, req.body);
    // a newly mounted row needs its perceptual hash, as for POST /media
    if (bought.length > 0) {
        req.app.locals.perceptualHashing?.trigger();
    }
    res.json({ results } satisfies HydrusItemResults);
});

router.post('/files/domains', authenticate, async (req, res) => {
    res.json(await changeDomains(await req.app.locals.db, factory(req), res.locals.user, req.body));
});

router.post('/files/trash', authenticate, async (req, res) => {
    res.json(await trashMedia(await req.app.locals.db, factory(req), req.app.locals.thumbnails ?? null, res.locals.user, req.body));
});

router.get('/files/:hash', async (req, res) => {
    // aborts the download from Hydrus when the client goes away; after a finished response it does nothing
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    const upstream = await openHydrusFile(await req.app.locals.db, factory(req), req.params.hash as string, req.get('Range'), controller.signal);
    res.status(upstream.status);
    for (const name of FILE_HEADERS) {
        const value = upstream.headers.get(name);
        if (value !== null) {
            res.set(name, value);
        }
    }
    // a file's content is fixed by its hash
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    if (req.method === 'HEAD' || !upstream.body) {
        await upstream.body?.cancel().catch(() => {});
        res.end();
        return;
    }
    try {
        await pipeline(Readable.fromWeb(upstream.body as any), res);
    } catch (err) {
        // the client went away, or Hydrus stopped partway: the headers are sent, so all that's left is to stop
        if (!res.destroyed) {
            res.destroy(err as Error);
        }
    }
});

export default router;

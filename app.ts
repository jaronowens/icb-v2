import createError, { HttpError } from 'http-errors';
import express, { Request, Response, NextFunction } from 'express';
import * as path from 'node:path';
import cookieParser from 'cookie-parser';
import logger from 'morgan';
import cors from 'cors';
import { Database } from 'sqlite';

import indexRouter from './routes/index';
import collectionRouter from './routes/collection';
import externalRouter from './routes/external';
import mediaRouter from './routes/media';
import statusRouter from './routes/status';
import tagsRouter from './routes/tags';
import userRouter from './routes/user';
import userMediaRouter from './routes/userMedia';
import userAppsRouter from './routes/userApps';
import appsRouter from './routes/apps';
import searchRouter from './routes/search';
import rankRouter from './routes/rank';
import hydrusRouter from './routes/hydrus';
import { requireDatabase } from './routes/middleware';
import { isValidDirectoryName, Directory } from './service/startupService';
import { PerceptualHashJob } from './service/perceptualHashService';
import { ThumbnailService } from './service/thumbnailService';
import { ThumbnailJob } from './service/thumbnailJob';
import { thumbnailFallback } from './routes/thumbnails';
import { requestBase } from './util/requestURL';
import { createHydrusClient, HydrusClientFactory } from './service/hydrusClient';
import { createHydrusSyncJob, HydrusSyncJob } from './service/hydrusSyncJob';
import type { ApiError, ServerStatus } from './api-types/status';

/* GET /status reports it (api-types/status.ts). */
type DbStatus = ServerStatus['database'];

type AppOptions = {
  db: Database | Promise<Database>,
  directories: Directory[],
  ready: Promise<unknown>,
  perceptualHashing?: PerceptualHashJob,
  thumbnails: ThumbnailService,
  thumbnailJob?: ThumbnailJob,
  hydrusClientFactory?: HydrusClientFactory,
  hydrusSync?: HydrusSyncJob,
};

/**
 * Builds the Express app. Has no side effects: the caller opens the database and runs startup sync
 * (see bin/www.ts and service/startupService.ts).
 *
 * - `db`: an open sqlite connection, or the promise for one. Routes get it with `await req.app.locals.db`,
 *   so a request that arrives before the connection is open waits for it, and gets a 500 if opening failed.
 * - `directories`: the `{ name, path }` entries to serve files from, as in directories.json.
 * - `ready`: settles when startup sync finishes: resolves once the database is ready, rejects if startup fails.
 *   Until then `/collection`, `/media`, `/tags`, `/user`, `/apps`, `/search` and `/rank` and `/hydrus` answer 503 (see routes/middleware.ts), and `GET /status` reports the state.
 * - `perceptualHashing`: the background perceptual hash job (service/perceptualHashService.ts), if there is one.
 *   `GET /status` reports its progress and `POST /media` triggers it for new images. The caller starts it.
 * - `thumbnails`: the thumbnail cache (service/thumbnailService.ts). `/thumbnails` serves its folder, and makes a
 *   thumbnail on the first request for it.
 * - `thumbnailJob`: the background job that makes thumbnails ahead of requests (service/thumbnailJob.ts), if there is one.
 *   The caller starts it.
 * - `hydrusClientFactory`: makes Hydrus API clients (service/hydrusClient.ts). Defaults to the real client; tests pass a fake.
 * - `hydrusSync`: the Hydrus sync job (service/hydrusSyncJob.ts). Defaults to a new one; it only runs when POST
 *   /hydrus/sync starts it.
 */
function createApp({ db, directories, ready, perceptualHashing, thumbnails, thumbnailJob, hydrusClientFactory, hydrusSync }: AppOptions) {
  const validDirectories = directories.filter(directory => {
    if (!isValidDirectoryName(directory.name)) {
      console.error(`Skipping directory "${directory.name}" (${directory.path}): names may only contain letters, digits, - and _`);
      return false;
    }
    return true;
  });

  const app = express();

  // set up cors and query parser
  // first, so every handler after it builds media URLs on the host the request was sent to (util/requestURL.ts)
  app.use(requestBase);
  app.use(cors());
  // Express 5 defaults to the 'simple' parser; 'extended' keeps nested queries like ?a[b]=1
  app.set('query parser', 'extended');

  // view engine setup
  app.set('views', path.join(__dirname, 'views'));
  app.set('view engine', 'pug');

  // request logging is noise in test output
  if (process.env.NODE_ENV !== 'test') {
    app.use(logger('dev'));
  }
  // 2 MB: a batch PATCH of 5,000 entries or a 64 KiB document plus overhead is over the 100 KB default.
  // Not strict: an app document can be any JSON value, including a bare string or number. Routes that need an
  // object or an array still check for one (parseBody and the batch parsers).
  app.use(express.json({ limit: '2mb', strict: false }));
  app.use(express.urlencoded({ extended: false }));
  app.use(cookieParser());
  app.use(express.static(path.join(__dirname, 'public')));

  app.locals.db = db;
  app.locals.directories = validDirectories;
  app.locals.dbStatus = 'starting' as DbStatus;
  app.locals.dbError = null;
  app.locals.perceptualHashing = perceptualHashing;
  app.locals.thumbnails = thumbnails;
  app.locals.thumbnailJob = thumbnailJob;
  app.locals.hydrusClientFactory = hydrusClientFactory ?? ((settings) => createHydrusClient(settings));
  // a sync prunes thumbnails with the rows it removes, and new loaned images get theirs from the thumbnail job after it
  app.locals.hydrusSync = hydrusSync ?? createHydrusSyncJob(db, { thumbnails: thumbnails ?? null, onFinish: () => thumbnailJob?.trigger() });
  // The rejection handler also marks the promise as handled, so a failed startup is never an unhandled rejection
  ready.then(
    () => { app.locals.dbStatus = 'ready'; },
    err => {
      app.locals.dbStatus = 'failed';
      app.locals.dbError = err;
    },
  );

  // Thumbnails: files already made are served statically, anything else falls through to the fallback, which makes
  // it. Before the directory mounts: isValidDirectoryName rejects "thumbnails", so no directory can take this path.
  app.use('/thumbnails', express.static(thumbnails.dir, { maxAge: '1y', immutable: true, index: false, fallthrough: true }));
  app.use('/thumbnails', thumbnailFallback);

  // set up CDN
  validDirectories.forEach(directory => {
    app.use(`/${directory.name}`, express.static(directory.path));
  });

  // Routes
  app.use('/', indexRouter);
  app.use('/collection', requireDatabase, collectionRouter);
  app.use('/external', externalRouter);
  app.use('/media', requireDatabase, mediaRouter);
  app.use('/status', statusRouter);
  app.use('/tags', requireDatabase, tagsRouter);
  // /user/media and /user/apps come before /user so its routes can't shadow them
  app.use('/user/media', requireDatabase, userMediaRouter);
  app.use('/user/apps', requireDatabase, userAppsRouter);
  app.use('/user', requireDatabase, userRouter);
  app.use('/apps', requireDatabase, appsRouter);
  app.use('/search', requireDatabase, searchRouter);
  app.use('/rank', requireDatabase, rankRouter);
  app.use('/hydrus', requireDatabase, hydrusRouter);

  // catch 404 and forward to error handler
  app.use((req: Request, res: Response, next: NextFunction) => {
    next(createError(404, `Not found: ${req.method} ${req.path}`));
  });

  // error handler: the pug error page for the home page, JSON for everything else.
  // Express only treats a handler with four parameters as an error handler.
  app.use((err: HttpError, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      // too late to send an error response; Express closes the connection
      return next(err);
    }
    const status = err.status || err.statusCode || 500;
    const isDevelopment = req.app.get('env') === 'development';
    // unexpected failures only: deliberate errors like the 503 while starting would flood the log
    if (status === 500) {
      console.error(`${req.method} ${req.originalUrl} failed:`, err);
    }
    // headers a deliberate error carries, like WWW-Authenticate on a 401
    if (err.headers) {
      res.set(err.headers);
    }
    res.status(status);

    if (req.path === '/') {
      // only provide the error in development
      res.locals.message = err.message;
      res.locals.error = isDevelopment ? err : {};
      return res.render('error');
    }
    res.json({ error: err.message, ...(isDevelopment ? { stack: err.stack } : {}) } satisfies ApiError);
  });

  return app;
}

export { createApp, DbStatus };

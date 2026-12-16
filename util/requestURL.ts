import { AsyncLocalStorage } from 'node:async_hooks';
import { NextFunction, Request, Response } from 'express';

/*
 * Media URLs are stored as paths (/<directory>/<file>, /thumbnails/...) and made absolute when a response is built, on
 * the host the request was sent to (specs/cleanup). The base travels with the request through AsyncLocalStorage, so
 * the services that build responses don't need it passed down.
 */
const storage = new AsyncLocalStorage<string>();

/* The base used outside a request: unit tests that call services directly, and anything a background job builds. */
const fallbackBase = (): string => `http://localhost:${process.env.PORT || 3000}`;

/* Middleware: runs the rest of the request with its base (protocol and Host header) available to absoluteURL. */
const requestBase = (req: Request, res: Response, next: NextFunction): void => {
    const host = req.get('host');
    storage.run(host ? `${req.protocol}://${host}` : fallbackBase(), next);
}

/* The current request's base, or the fallback outside a request. */
const currentBase = (): string => storage.getStore() ?? fallbackBase();

/* A stored path as an absolute URL on the current request's host. null stays null. */
function absoluteURL(path: string): string;
function absoluteURL(path: string | null): string | null;
function absoluteURL(path: string | null): string | null {
    return path === null ? null : `${currentBase()}${path}`;
}

export { requestBase, absoluteURL, currentBase };

/*
 * The API's wire types: every response body, and the request bodies a client builds. mimi-api's services return these,
 * and the front end imports them as the package @mimi/api-types (a file: dependency on this folder).
 *
 * Keep this folder self-contained: types only, no imports from the rest of mimi-api. The front end type-checks these
 * files under its own strict settings, and anything they import comes along.
 */
export * from './media';
export * from './collections';
export * from './tags';
export * from './user';
export * from './apps';
export * from './rank';
export * from './hydrus';
export * from './status';

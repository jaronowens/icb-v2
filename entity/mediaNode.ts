/*
 * The media wire types live in api-types/media.ts, which the front end shares. Re-exported here so the server's
 * imports stay in entity/.
 */
export type { MediaNode, MediaFile, MediaDetail, MediaPage, UnmountedMediaNode, UserMediaValues } from '../api-types/media';

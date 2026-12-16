/* Response types for the /apps/:appID routes. */

/* One media item's data for an app: {} if there is none. GET /apps/:appID/media/:mediaID answers with this. */
export type AppData = Record<string, unknown>;

/* GET /apps/:appID/media?ids=..., and PATCH /apps/:appID/media: data by media ID (as a string key). */
export type AppMediaByID = Record<string, AppData>;

/* GET /apps/:appID/media without ?ids=: one page. next is the `after` for the next page, null on the last one. */
export interface AppMediaPage {
    items: AppMediaByID;
    next: number | null;
}

/* One entry of the PATCH /apps/:appID/media body. `set` shallow-merges (null removes a key); `inc` adds to numeric keys. */
export interface AppMediaChange {
    mediaID: number;
    set?: Record<string, unknown>;
    inc?: Record<string, number>;
}

/* One entry of GET /apps/:appID/documents, ordered by key. */
export interface AppDocumentKey {
    key: string;
    updatedAt: number; // ms since epoch
}

/* GET /apps/:appID/documents/*key, and PUT (201 created, 200 replaced). data is any JSON value. */
export interface AppDocument<T = unknown> {
    key: string;
    data: T;
    createdAt: number; // ms since epoch
    updatedAt: number;
}

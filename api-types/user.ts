/* Response types for /user, /user/apps and /search (saved searches). */

/* GET /user. hasPin lets the client prompt for a PIN. */
export interface UserProfile {
    username: string;
    displayName: string;
    hasPin: boolean;
}

/* POST /user (sign up, 201). */
export interface NewUser {
    username: string;
    displayName: string;
}

/* POST /user/login. */
export interface LoginResponse extends NewUser {
    token: string;
}

/* GET /user/apps (in the user's order), and PUT /user/apps/:appID (201 installed, 200 updated). */
export interface InstalledApp {
    appID: string;
    enabled: boolean;
    settings: Record<string, unknown>;
    createdAt: number; // ms since epoch
    updatedAt: number;
}

/* A saved search's query: the GET /media parameters, with `tags` as the JSON array and every other value a string. */
export type SavedQuery = Record<string, string | unknown[]>;

/* GET /search and GET, POST and PUT /search/:id. GET /search/:id/media answers with MediaNode[]. */
export interface SavedSearch {
    id: number;
    name: string;
    description: string | null;
    query: SavedQuery;
    position: number;
    createdAt: number; // ms since epoch
    updatedAt: number;
    unknownTags?: string[]; // tags in the query that no longer exist
}

# Implementation Plan: Collections

Implements `specs/12-collections/spec.md`. This adds a `Collections` table and a `Collections_Media` link table (migration 7), a collection service, and fills in the stubbed `/collection` router. Every route uses the `authenticate` middleware from `specs/11-user-profiles`.

## Decisions

| Topic | Decision |
| --- | --- |
| Route path | Stays `/collection` (singular, like `/media` and `/user`), as in the existing stub. The spec's acceptance line and `test/fixtures/README.md` say `/collections` and are corrected in Step 4. _Decided while planning._ |
| Authentication | Every route uses per-route `authenticate`, the pattern in `routes/user.ts`, and returns `401` without a valid token. In single-user mode every request acts as `default`, so no token is needed. `/collection` gets mounted behind `requireDatabase`, like `/user`. |
| Visibility | Any logged-in user can `GET /collection/:id` of a **public** collection. A **private** collection returns `404` to everyone except its owner, so its existence isn't leaked. `PUT` and `DELETE` on someone else's collection return `403` if it's public (the caller can already see it) and `404` if it's private. `GET /collection` lists only the caller's own collections. _Decided while planning: the spec says "viewable by anyone", but its acceptance criteria require `401` on every route._ |
| Default visibility | New collections are **private** (`isPublic: false`) unless the body says otherwise. This is the safer default. |
| Ordering | There are two orders. **Media within a collection:** `media` on `POST`/`PUT` is an ordered array, and `PUT` replaces the whole list in the order given. **The user's list of collections:** a `position` column; `GET /collection` returns collections in that order, new collections go at the end, and `PUT /collection/order` sets the order. _Decided while planning: spec line 5 was ambiguous._ |
| Media in responses | `GET /collection/:id` (and the `POST`/`PUT` responses) return `media: MediaNode[]`, full nodes in collection order, the same shape as `GET /media`. Unmounted media are included in the unmounted shape (`previewURL: null` and so on). `GET /collection` (the list) returns `mediaIDs: number[]` and `mediaCount` instead, so a user with large collections doesn't get every node of every collection at once. _Decided while planning._ |
| Media IDs on create | They go in the JSON body as `media: [1, 2, 3]`, next to the other fields, not in a query parameter as the spec says. `PUT` uses the same field. A missing or empty `media` creates an empty collection. _Decided while planning._ |
| Media validation | Every ID must be a positive integer that names an existing `Media` row, mounted or not. Otherwise the response is `400`, listing up to 20 bad IDs, and nothing is written. A repeated ID gives `400`. At most 10,000 items per collection. _Decided while planning: no duplicates._ |
| Tags | Collection tags are separate from the `Tags` table, as the spec says. They're stored as **JSON array text** in one column (`'["claude","scenes"]'`), not comma-delimited: commas would need escaping or a ban, and JSON maps straight onto the string array the API returns. Each tag is trimmed, must be 1–64 code points with no control characters, and empty tags are dropped. Duplicates are removed ignoring case (the first spelling is kept), and the input order is preserved. At most 20 tags. _Decided while planning._ |
| Name | Trimmed, 1–128 code points, no control characters. **Not unique per user.** If `POST` omits `name`, the collection gets `Collection <x>`, where x is the lowest integer ≥ 1 that the user doesn't already have as a name (compared ignoring case). The check runs inside the insert transaction. An explicit `""` (or a name that's empty after trimming) gives `400` rather than the default name. `PUT` can't clear the name. _Decided while planning._ |
| Description | Optional string, at most 2,000 code points. `null` or `""` stores `NULL`, and the response returns `null`. |
| Cover image | In requests it's `coverMediaID: number \| null`. In responses it's `coverMediaID` plus `coverImage`, which is the cover's `previewURL` (a thumbnail URL for jpg/png/webp, the file URL for other types, `null` if the media is unmounted or there's no cover). The cover must be in the collection's media list, **after** the request's `media` change has been applied; otherwise `400`. If a `PUT` removes the cover's media from the list and doesn't set `coverMediaID`, the cover is cleared automatically. `coverMediaID: null` removes the cover. |
| `?thumbnails=true` | Adds `thumbnails: string[]` (up to 3 thumbnail URLs) to each collection. If the collection has a cover with a thumbnail, it comes first. The rest are picked at random, without repeats, from the media whose `previewURL` is a real `/thumbnails/...` URL: mounted jpg/jpeg/png/webp items, excluding the cover. GIFs, videos and unmounted media are skipped, because their "preview" would be a full-size file or nothing. The query parameter accepts `true` or `false`; any other value, or any other query parameter, gives `400`, matching `/media`'s strict query parsing. A new random pick is made on every request. _Spec wording fix: "if the media node has a cover image" should read "if the collection has a cover image"._ |
| `POST /collection` | The body has any of `name`, `description`, `coverMediaID`, `tags`, `media` and `isPublic`. Unknown keys give `400`, as on `/user`. A missing body creates an empty collection with the default name. The response is `201` with `Location: /collection/<id>` and the collection in the `GET /collection/:id` shape. |
| `PUT /collection/:id` | Partial update: only the fields that are present change. It accepts the same fields as `POST`. `media` replaces the full ordered list, and `tags` replaces all the tags. An empty body `{}` gives `400`. The response is `200` with the updated collection. It also bumps `updatedAt`. |
| `PUT /collection/order` | The body is `{ "order": [<collection ids>] }` and must be exactly the caller's own collection IDs in the new order (a permutation). Missing, extra or repeated IDs give `400`. The response is `204`. The route is registered before `/:id`. |
| `DELETE /collection/:id` | Deletes the collection and its `Collections_Media` rows in one transaction, and returns `204`. Positions of the remaining collections aren't renumbered: gaps are harmless because only their order is used. |
| Error codes | A bad `:id` gives `400` (`parseId`). A missing collection, or someone else's private one, gives `404`. Editing someone else's public collection gives `403`. Validation errors give `400` with a message naming the field. |
| Timestamps | `createdAt` and `updatedAt` (ms since epoch) are stored and returned. They cost little and will be useful to the front end for sorting. |
| Owner in responses | `owner: { username, displayName }` is included, so a client showing someone else's public collection can say whose it is. |
| Body parsing | `parseBody` (the allowed-keys check) moves from `service/userService.ts` to `util/body.ts`, so both services share it. It isn't rewritten. |
| Vestigial `Media.mediaCollectionID` | Migration 1 left a `mediaCollectionID` column on `Media` with a foreign key to a `Collections_Media` that never existed. **It stays:** SQLite's `ALTER TABLE ... DROP COLUMN` refuses columns that are part of a foreign-key constraint, and removing it would mean rebuilding `Media`. It's never read or written. The new table is named `Collections_Media` anyway, which keeps the old reference roughly accurate. |
| Deleting media later | `DELETE /media` is still unimplemented. When it is, it must delete that media's `Collections_Media` rows and clear any `coverMediaID` that points at it. The `idx_collections_media_mediaID` index is there for that. A note goes in the README's roadmap. |
| Fixture typo | In `test/fixtures/README.md`, the owner of "Waifus!! >_<" is `hopeless-degen`, but the user is `hopeless_degen`. Usernames allow `-`, so as written it would name a user that doesn't exist. Step 4 fixes it to `hopeless_degen`. |

### Schema (migration 7)

```sql
CREATE TABLE Collections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    userID INTEGER NOT NULL REFERENCES Users(id),
    name TEXT NOT NULL,
    description TEXT,
    coverMediaID INTEGER REFERENCES Media(id),   -- NULL: no cover; must be in Collections_Media for this collection
    tags TEXT NOT NULL DEFAULT '[]',             -- JSON array of strings
    isPublic BOOL NOT NULL DEFAULT 0,
    position INTEGER NOT NULL,                   -- order in the owner's list
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL
);
CREATE INDEX idx_collections_user_position ON Collections(userID, position);

CREATE TABLE Collections_Media (
    collectionID INTEGER NOT NULL REFERENCES Collections(id),
    mediaID INTEGER NOT NULL REFERENCES Media(id),
    position INTEGER NOT NULL,                   -- 0..n-1, rewritten whenever the list changes
    PRIMARY KEY (collectionID, mediaID)
);
CREATE INDEX idx_collections_media_mediaID ON Collections_Media(mediaID);
```

`CURRENT_VERSION` goes to 7. `PRAGMA foreign_keys` is off (as for `Media_Tags`), so the service handles cascading deletes itself.

### Response shapes

```jsonc
// GET /collection/:id, and the POST / PUT responses
{
  "id": 3,
  "name": "Scenes",
  "description": "Some interesting scenes generated by Claude.",
  "coverMediaID": 12,
  "coverImage": "http://.../thumbnails/ab/ab…-900.webp",   // or null
  "tags": ["claude", "scenes"],
  "isPublic": false,
  "owner": { "username": "screenshot-lover", "displayName": "Thunder2.0" },
  "createdAt": 1765200000000,
  "updatedAt": 1765200000000,
  "mediaCount": 4,
  "media": [ /* MediaNode, in collection order */ ],
  "thumbnails": ["…", "…", "…"]   // only with ?thumbnails=true
}

// GET /collection: an array of the above, with "mediaIDs": number[] in place of "media". [] if the user has none.
```

---

## Steps

Steps 1 and 2 touch different files and run in parallel against the shared interfaces below. Steps 3 and 4 run in parallel once both are merged. Step 5 is the final check. Progress is tracked in `specs/12-collections/progress.md` (model, duration and tokens per task), and the wrap-up goes in `summary.md`.

### Shared interfaces (fixed before any step starts)

```ts
// entity/collection.ts
type CollectionOwner = { username: string, displayName: string };
interface CollectionBase {
    id: number; name: string; description: string | null;
    coverMediaID: number | null; coverImage: string | null;
    tags: string[]; isPublic: boolean; owner: CollectionOwner;
    createdAt: number; updatedAt: number; mediaCount: number;
    thumbnails?: string[];
}
interface CollectionSummary extends CollectionBase { mediaIDs: number[] }   // GET /collection
interface CollectionDetail extends CollectionBase { media: MediaNode[] }    // GET /collection/:id, POST, PUT

// service/collectionService.ts — every function takes the caller from res.locals.user
listCollections(db, user: CurrentUser, query: unknown): Promise<CollectionSummary[]>
getCollection(db, user: CurrentUser, id: number, query: unknown): Promise<CollectionDetail>   // 404 / visibility rules
createCollection(db, user: CurrentUser, body: unknown): Promise<CollectionDetail>
updateCollection(db, user: CurrentUser, id: number, body: unknown): Promise<CollectionDetail>  // 403 / 404 rules
reorderCollections(db, user: CurrentUser, body: unknown): Promise<void>
deleteCollection(db, user: CurrentUser, id: number): Promise<void>
```

### Step 1: schema, repository, service (Sonnet, high effort)
- `repository/schema.ts`: migration 7, as above. `CURRENT_VERSION = 7`.
- `entity/collection.ts`: the types above.
- `util/body.ts`: move `parseBody` out of `userService.ts` and update its import.
- `repository/collections.ts`: plain SQL. Insert, update and delete a collection; get one by id (joined to `Users` for the owner); list a user's collections by `position`; get and replace a collection's media rows (delete, then insert with positions 0..n-1); find which of a list of media IDs exist (chunked `IN (...)` lookups, to stay under SQLite's parameter limit); get the next position; get a user's collection names; set positions in bulk.
- `service/collectionService.ts`:
  - Validators: name, description, tags, media, coverMediaID, isPublic, and the thumbnails query.
  - The default-name picker.
  - The visibility and ownership checks (`404` vs `403`).
  - Thumbnail selection, using `previewURL` and `THUMBNAIL_TYPES` from `thumbnailSettings.ts`.
  - Building the response: media nodes come from the media repository (add `getMediaNodesByIds(db, ids)`, which returns `toMediaNode`/`unmountedNode` rows in the order asked for).
  - Every write runs in `withTransaction`.
  - Random selection uses a small helper that takes an injectable `random` function, so tests can make it deterministic.

### Step 2: routes and wiring (Sonnet, medium effort)
- `routes/collection.ts`: replace the stubs. The routes are `GET /`, `PUT /order` (before `/:id`), `GET /:id`, `POST /`, `PUT /:id` and `DELETE /:id`, each with `authenticate`, using `parseId` for `:id`. Header comment lists the routes and their auth, in the style of `routes/user.ts`.
- `app.ts`: `app.use('/collection', requireDatabase, collectionRouter)`, and add `/collection` to the doc comment's list of gated routes.

### Step 3: tests and fixtures (Sonnet, high effort)
- `test/fixtures/collections.ts`: the three README collections, with files named by file name and owners by username.
- `test/helpers/index.ts`: add `createFixtureCollections(app, tokens)`, which resolves file names to media IDs through `GET /media?name=` and creates each collection as its owner.
- `test/unit/schema.test.ts`: add the new tables and the version 7 check. Also check that migrating a version-6 DB keeps its users.
- `test/unit/collectionService.test.ts`:
  - Default names: 1, 2, filling the gap after a delete, ignoring case.
  - Tag normalization: trimming, case-insensitive dedupe, limits, commas allowed.
  - Thumbnail selection: cover first, at most 3, no repeats, skips videos, GIFs and unmounted media, deterministic with an injected `random`.
- `test/integration/collection.test.ts`:
  - `401` on every route in multi-user mode without a token. Single-user mode works with no token.
  - `GET /collection` returns `[]` for a user with no collections.
  - Creating: a blank collection (default name), all fields, `201` with `Location`.
  - `400` on: an unknown media ID (and nothing is created), a repeated ID, a cover not in the list, an unknown body key, a bad tag or name, an empty `PUT` body, a bad `?thumbnails=` value.
  - `GET /collection/:id`: `404` for a missing collection, `400` for a bad id. Media come back in order, and unmounted media in the unmounted shape.
  - Visibility: someone else's private collection gives `404` on `GET`/`PUT`/`DELETE`; someone else's public collection gives `200` on `GET` and `403` on `PUT`/`DELETE`.
  - `PUT`: partial update leaves other fields alone; media reorder; removing the cover's media clears the cover; `coverMediaID: null`; toggling `isPublic`; `updatedAt` changes.
  - `PUT /collection/order`: reordering works, and a non-permutation gives `400`.
  - `DELETE` removes the link rows, and a following `GET` gives `404`.
  - `?thumbnails=true` works on both GET routes and is absent without it.
  - The README fixture collections can be created and read back as their owners.

### Step 4: docs (Haiku, low effort)
- `README.md`:
  - Fill in the `/collection` section (rename the heading from `/collections`): routes, body fields, response shape, visibility rules, examples.
  - Add rows to the endpoints table.
  - Mark Collections ✅ in the roadmap, linked to the spec.
  - Add the "deleting media must clean up collections" note.
- `test/fixtures/README.md`: `hopeless-degen` → `hopeless_degen`, and `/collections` → `/collection`.
- `specs/12-collections/spec.md`: add a short note under Acceptance pointing to this plan's decisions, so that the route path, the body field for `media`, and JSON tags don't read as spec violations later.

### Step 5: verification and review (main session)
1. `npx tsc --noEmit`, then the full test suite.
2. Review the service for: ownership checks on every path; every write in a transaction; no N+1 queries when listing collections (one query for the collections and one for all their media links, grouped in JS); the parameter-limit chunking.
3. Run migration 7 on a **copy** of `db/media.sqlite3` in the scratchpad (never the real one). Confirm the version goes 6 → 7, row counts for `Media`, `Users` and `Media_Tags` are unchanged, and a create, read, update and delete pass works against it.
4. Write `summary.md`.

## Out of scope
- Browsing other users' public collections (e.g. `GET /collection?user=<username>`). Today a user needs the ID. It's easy to add later if the front end wants a "discover" view.
- Add and remove endpoints for single items (`POST /collection/:id/media`). `PUT` with the full list covers the spec. If concurrent edits from two devices become a problem, add these and `If-Match`/`updatedAt` checks.
- Sharing private collections with specific users.
- Paging media inside very large collections.

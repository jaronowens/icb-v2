# Implementation Plan: User Data

Implements `specs/13-user-data/spec.md`. Migration 8 adds five tables:

- `UserMedia`: rating, reaction, views and picks per user and media
- `SavedSearches`
- `UserApps`, `AppMediaData` and `AppDocuments`: app data

New services and routers serve `/user/media`, `/user/apps`, `/apps/:appID` and `/search`. `GET /media` gains user-data
filters, sorting and includes. Every `/media` and `/tags` route now requires `authenticate`.

## Decisions

| Topic | Decision |
| --- | --- |
| Auth on `/media` and `/tags` | Every route in `routes/media.ts` and `routes/tags.ts` gets per-route `authenticate`. In single-user mode, `resolveUser` returns the default user without a token, so nothing changes for clients there. Image files (`/<directory name>/...`) and `/thumbnails` stay open: they're static and `<img>` tags can't send a token. _`/tags` decided while planning: the spec only covered `/media`._ |
| Include syntax | Two parameters instead of the spec's single `include`. `include=user` adds `user: { rating, reaction, views, picks }`. `apps=session,trueskill` adds `apps: { session: {...}, trueskill: {...} }`: every app listed appears, as `{}` if it has no data. `apps=*` adds every app that has data for that media. Both work on `GET /media` and `GET /media/:id`, and can be combined. _Decided while planning._ |
| User-data filters | `reaction`, `rating`, `picks` and `views` each take a comma list whose items are ORed. `reaction` items are `like`, `dislike` or `none`. `rating` items are `N`, `N-M`, `N-` or `none`, with N and M from 0 to 5. `picks`/`views` items are `N`, `N-M` or `N-` (whole numbers ≥ 0). Media the user has no `UserMedia` row for counts as unrated, no reaction, 0 views and 0 picks. Examples: `rating=none,4-` (unrated or 4+), `reaction=like,none`. _Extends the spec's one-value examples to lists, so "unrated or 4+" is possible._ |
| Sorting | New `sort` parameter: `id` (the default, ascending, today's order), `rating`, `picks` or `views`. The last three sort descending, with unrated last for `rating`, and ties broken by id ascending. `count` applies after sorting, so `sort=picks&count=20` returns the top 20. |
| Search SQL | `getMedia` takes the caller's user ID and does `LEFT JOIN UserMedia um ON um.mediaID = Media.id AND um.userID = ?`. Filters and sorts use `COALESCE(um.picks, 0)` and the like. The join is only added when a user filter, a user sort or `include=user` is in the query, so plain searches keep today's SQL. |
| One write path | `service/userMediaService.ts` `applyUserMediaChanges` is the only code that writes `UserMedia`. Its header comment marks it as the hook point for a future Hydrus sync. |
| Writing `UserMedia` | Upsert (`INSERT ... ON CONFLICT(userID, mediaID) DO UPDATE`). `inc` is applied in SQL (`views = views + ?`) inside the batch transaction. Rows are **not** deleted when values return to their defaults. This is simpler, and `createdAt` keeps "first touched" (the spec allows either). |
| `PATCH` batches | Both `PATCH /user/media` and `PATCH /apps/:appID/media` take a **bare JSON array**, as the spec says. Limits: at most 5,000 entries; a media ID can appear only once per batch; unknown keys in an entry give `400`. Every entry is checked before anything is written. A failed batch gives `400` listing up to 20 bad entries as `{ index, mediaID, error }`. Media IDs must name an existing `Media` row, mounted or not. Responses: `/user/media` returns the updated rows; `/apps/.../media` returns `{ "<mediaID>": data }`. |
| `inc` values | `views`/`picks`: whole numbers 1–10,000 per entry. App data `inc`: any finite number, including negatives (apps may count down). A key in both `set` and `inc` of one entry gives `400`. `inc` on an existing value that isn't a number gives `400`. |
| Atomicity of app data | `set` and `inc` read the JSON, change it in JS and write it back, all inside `withTransaction`. Every write on the shared connection is queued through `withTransaction`, so this is atomic. It also lets the service check sizes and types after merging, which a single SQL `json_set` couldn't. _Meets the spec's "atomic" requirement differently from its "in SQL" wording._ |
| Body size | `express.json()` defaults to 100 KB, which a 5,000-entry batch or a 64 KiB document plus overhead can exceed. Raise it to `limit: '2mb'` in `app.ts`. _Found while planning._ |
| 64 KiB limit | Measured as `Buffer.byteLength(JSON.stringify(value))` after merging. Over the limit gives `413`. It applies to app settings, each app media data object and each app document. The `$` key rule applies to the **top-level** keys of those values (where operators would go), not nested ones. |
| App IDs | `^[a-z0-9-]{1,32}$`. `core`, `user` and `order` are reserved (`order` would clash with `PUT /user/apps/order`). An invalid or reserved ID gives `400`. _`order` added while planning._ |
| Installed apps | `PUT /user/apps/:appID` creates or updates. A new app starts `enabled: true`, `settings: {}`, at the end of the list. `settings` must be a JSON object and is replaced whole. Unknown body keys give `400`. Returns the app (`201` if new, `200` if updated). `PUT /user/apps/order` takes `{ "order": [appIDs] }`, which must be a permutation of the user's installed apps (as with `/collection/order`), and returns `204`. |
| Uninstalling | `DELETE /user/apps/:appID` gives `404` if the app isn't installed and returns `204` otherwise. With `?purge=true` it also deletes the app's data and returns `204` **even if the app isn't installed**, since data can exist without an installation. |
| Document keys | `^[a-z0-9_./-]{1,128}$`, with no leading or trailing `/`, no empty segments, and no `.` or `..` segments. The route is Express 5's `/:appID/documents/*key`, and the segments are joined with `/`. `GET /apps/:appID/documents?prefix=` lists `[{ key, updatedAt }]` sorted by key. `PUT` returns `201` (new) or `200` with `{ key, data, createdAt, updatedAt }`. `DELETE` returns `204`, or `404` if missing. |
| Reading app data | `GET /apps/:appID/media?ids=1,2,3` returns every requested ID (`{}` if no data). An ID that names no Media row gives `400`. At most 5,000 IDs. Without `ids`, it pages by media ID: `limit` (default 500, max 5,000) and `after`, returning `{ items, next }`. |
| Reading core data in bulk | Add `GET /user/media?ids=1,2,3` (same rules as above), returning an array of `{ mediaID, rating, reaction, views, picks }` in the order asked. Session's end screen needs the current ratings for every liked media node, and `GET /media` can't filter by a list of IDs. _Added while planning._ |
| Saved search query | `query` is a JSON object. Allowed keys are every `GET /media` filter (`name`, `extension`, `is_video`, `hash`, `tags`, `count`, `reaction`, `rating`, `picks`, `views`) plus `sort`. `include` and `apps` aren't allowed (`400`). `tags` is a JSON array; every other value is a string. To validate, the query is turned into the raw-query shape (`tags` → `JSON.stringify`) and run through `parseMediaSearch`. It's stored as `serializeMediaSearch(parsed)`, the inverse of parsing. That normalizes tag names, the hash, ranges (`3-5`), and extension aliases (`jpeg` → `jpg`), and drops an empty `tags`. |
| Running a saved search | `GET /search/:id/media` turns the stored query into the raw shape and overlays the request's own query parameters. A key on the request replaces the saved one whole, including `tags`. The result goes to the same `searchMediaNodes` as `GET /media`, so `include`, `apps` and the rest work. |
| Saved search fields | Name: trimmed, 1–128 code points, no control characters, unique per user ignoring case (`409`). Description: ≤ 2,000 code points, `""`/`null` → `null`. `POST` requires `name` and `query` (`{}` allowed). `PUT` is a partial update, and an empty body gives `400`. Ordering and `PUT /search/order` (`{ "order": [ids] }`) work as for collections. Another user's search gives `404`. Responses include `id, name, description, query, position, createdAt, updatedAt`. `GET /search/:id`, `POST` and `PUT` also add `unknownTags`. |
| Tag renames | `renameOrMergeTag` calls `renameTagInSavedSearches(db, oldName, newName)` inside its existing transaction. That function loads every saved search with a `tags` key (all users: tags are global), replaces the name in plain and negated terms, removes duplicate terms within a group and duplicate groups, and writes the result back. It doesn't bump `updatedAt`, since the user didn't edit it. A merge can create a contradiction (`["a", "-b"]` with `a` → `b`); that's what the merge means, and it's left alone. `removeTag` doesn't touch saved searches. `unknownTags` reports deleted tags when the search is read. |
| Cleanup | `DELETE /media` is still `501`, and users can't be deleted (`service/userService.ts`). So the cleanup functions are written now and called by nothing yet: `deleteUserDataForMedia(db, mediaID)` removes `UserMedia` and `AppMediaData` rows, and `deleteUserDataForUser(db, userID)` removes everything in the new tables. Both get unit tests. The README roadmap note about media deletion is updated to list them. |
| `Media.userDataID` | Left in place and never read, like `mediaCollectionID`. Its foreign key points at a `UserData` table that never existed. |
| Existing tests | Tests that call `/media` or `/tags` in multi-user mode without a token (e.g. `test/integration/collection.test.ts`) get a token. Single-user tests are unchanged. |

### Schema (migration 8)

```sql
CREATE TABLE UserMedia (
    userID INTEGER NOT NULL REFERENCES Users(id),
    mediaID INTEGER NOT NULL REFERENCES Media(id),
    rating INTEGER CHECK (rating BETWEEN 0 AND 5),
    reaction TEXT CHECK (reaction IN ('like', 'dislike')),
    views INTEGER NOT NULL DEFAULT 0 CHECK (views >= 0),
    picks INTEGER NOT NULL DEFAULT 0 CHECK (picks >= 0),
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL,
    PRIMARY KEY (userID, mediaID)
);
CREATE INDEX idx_usermedia_mediaID ON UserMedia(mediaID);
CREATE INDEX idx_usermedia_user_reaction ON UserMedia(userID, reaction);
CREATE INDEX idx_usermedia_user_rating ON UserMedia(userID, rating);
CREATE INDEX idx_usermedia_user_picks ON UserMedia(userID, picks);
CREATE INDEX idx_usermedia_user_views ON UserMedia(userID, views);

CREATE TABLE SavedSearches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    userID INTEGER NOT NULL REFERENCES Users(id),
    name TEXT NOT NULL COLLATE NOCASE,
    description TEXT,
    query TEXT NOT NULL,                 -- JSON object, normalized
    position INTEGER NOT NULL,
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL,
    UNIQUE (userID, name)
);
CREATE INDEX idx_savedsearches_user_position ON SavedSearches(userID, position);

CREATE TABLE UserApps (
    userID INTEGER NOT NULL REFERENCES Users(id),
    appID TEXT NOT NULL,
    enabled BOOL NOT NULL DEFAULT 1,
    position INTEGER NOT NULL,
    settings TEXT NOT NULL DEFAULT '{}',  -- JSON object
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL,
    PRIMARY KEY (userID, appID)
);

CREATE TABLE AppMediaData (
    userID INTEGER NOT NULL REFERENCES Users(id),
    appID TEXT NOT NULL,
    mediaID INTEGER NOT NULL REFERENCES Media(id),
    data TEXT NOT NULL,                   -- JSON object
    updatedAt INTEGER NOT NULL,
    PRIMARY KEY (userID, appID, mediaID)
);
CREATE INDEX idx_appmediadata_mediaID ON AppMediaData(mediaID);

CREATE TABLE AppDocuments (
    userID INTEGER NOT NULL REFERENCES Users(id),
    appID TEXT NOT NULL,
    key TEXT NOT NULL,
    data TEXT NOT NULL,                   -- any JSON value
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL,
    PRIMARY KEY (userID, appID, key)
);
```

`CURRENT_VERSION` goes to 8. `PRAGMA foreign_keys` stays off, so services clean up linked rows themselves.

### Response shapes

```jsonc
// GET /media?include=user&apps=session
[{ /* MediaNode as today */, "user": { "rating": 4, "reaction": "like", "views": 12, "picks": 3 },
   "apps": { "session": { "viewed": 12, "liked": 3 } } }]

// GET /user/media/:id, and each item of GET /user/media?ids= and the PATCH /user/media response
{ "mediaID": 7, "rating": null, "reaction": null, "views": 0, "picks": 0 }

// GET /search/:id
{ "id": 2, "name": "Favourite elves", "description": null,
  "query": { "tags": ["elf"], "reaction": "like", "sort": "picks" },
  "position": 0, "createdAt": 1765400000000, "updatedAt": 1765400000000, "unknownTags": [] }

// GET /user/apps
[{ "appID": "session", "enabled": true, "settings": { "timeLimit": [300, 600] },
   "createdAt": 1765400000000, "updatedAt": 1765400000000 }]

// GET /apps/session/media (no ids)
{ "items": { "7": { "viewed": 3 }, "9": { "viewed": 1, "liked": 1 } }, "next": 9 }   // next: null on the last page
```

---

## Steps

Step 1 lays the foundation. Steps 2, 3 and 4 touch separate files and run in parallel against the shared interfaces
below. Steps 5 and 6 run in parallel once those are merged. Step 7 is the final check. Progress is tracked in
`specs/13-user-data/progress.md` (model, duration and tokens per task), and the wrap-up goes in `summary.md`.

### Shared interfaces (fixed in Step 1, before Steps 2–4 start)

```ts
// entity/userData.ts
type Reaction = 'like' | 'dislike';
interface UserMediaData { mediaID: number; rating: number | null; reaction: Reaction | null; views: number; picks: number }
interface UserMediaChange { mediaID: number; rating?: number | null; reaction?: Reaction | null; inc?: { views?: number; picks?: number } }
interface AppMediaChange { mediaID: number; set?: Record<string, unknown>; inc?: Record<string, number> }
interface InstalledApp { appID: string; enabled: boolean; settings: Record<string, unknown>; createdAt: number; updatedAt: number }
interface SavedSearch { id: number; name: string; description: string | null; query: SavedQuery;
                        position: number; createdAt: number; updatedAt: number; unknownTags?: string[] }
type SavedQuery = Record<string, string | unknown[]>;

// entity/mediaSearch.ts: MediaSearch gains
//   reaction?: (Reaction | 'none')[]; rating?: RangeItem[]; picks?: RangeItem[]; views?: RangeItem[];
//   sort?: 'id' | 'rating' | 'picks' | 'views'
// where RangeItem = { min: number, max: number | null } | 'none'.
// Includes are parsed separately: MediaIncludes = { user: boolean, apps: string[] | '*' | null }

// util/queryParams.ts
parseMediaSearch(query, { allowIncludes: boolean }): { search: MediaSearch, includes: MediaIncludes }
serializeMediaSearch(search: MediaSearch): SavedQuery
savedQueryToRaw(query: SavedQuery): Record<string, string>
parseAppID(raw: unknown): string            // 400 on invalid or reserved
parseIdList(raw: unknown, max: number): number[]

// service/userMediaService.ts
getUserMedia(db, user, ids: number[]): Promise<UserMediaData[]>        // 400 on unknown ids
applyUserMediaChanges(db, user, body: unknown): Promise<UserMediaData[]> // the only UserMedia writer
deleteUserDataForMedia(db, mediaID): Promise<void>
deleteUserDataForUser(db, userID): Promise<void>

// service/appService.ts
listApps, installOrUpdateApp, reorderApps, uninstallApp(db, user, appID, purge)
getAppMedia(db, user, appID, query), patchAppMedia(db, user, appID, body)
listDocuments, getDocument, putDocument, deleteDocument

// service/savedSearchService.ts
listSearches, getSearch, createSearch, updateSearch, reorderSearches, deleteSearch, runSearch(db, user, id, query)
renameTagInSavedSearches(db, oldName: string, newName: string): Promise<void>   // called inside tagService's transaction

// service/mediaService.ts
searchMediaNodes(db, user, rawQuery)     // now takes the caller
getMediaDetail(db, user, id, rawQuery)   // include / apps only
```

### Step 1: foundation (Sonnet, high effort)
- `repository/schema.ts`: migration 8 as above, `CURRENT_VERSION = 8`.
- `entity/userData.ts` and the `entity/mediaSearch.ts` additions.
- `util/queryParams.ts`:
  - Parsers for `reaction`, `rating`, `picks`, `views`, `sort`, `include` and `apps`.
  - `parseMediaSearch` gains the options argument.
  - `serializeMediaSearch`, `savedQueryToRaw`, `parseAppID` and `parseIdList`.
  - Extend `SEARCH_PARAMS`.
- `repository/media.ts`: `getMedia(db, search, userID)` with the conditional `LEFT JOIN`, the filters, `ORDER BY` per `sort`, and `LIMIT` after it.
- New repositories, all plain SQL with bound values and chunked `IN (...)` (reuse `util/chunk.ts`): `repository/userMedia.ts`, `repository/apps.ts` (UserApps, AppMediaData, AppDocuments), `repository/savedSearches.ts`.
- `app.ts`:
  - `express.json({ limit: '2mb' })`.
  - Mount the new routers behind `requireDatabase`: `/user/media` and `/user/apps` **before** `/user`, then `/apps` and `/search`. Each router file starts as an empty `Router()` that later steps fill in.
  - Update the doc comment listing gated routes.

### Step 2: core user data and `/media` (Sonnet, high effort)
- `service/userMediaService.ts`: validation (entry shape, ranges, duplicates, existence, batch size, error list), and the upsert/increment inside `withTransaction`.
- `routes/userMedia.ts`: `GET /` (`?ids=`), `GET /:mediaID`, and `PATCH /`, all with `authenticate`.
- `service/mediaService.ts`:
  - `searchMediaNodes` and `getMediaDetail` take the caller.
  - When asked, attach `user` and `apps` with one bulk query each (no N+1): `UserMedia` rows for the result IDs, and `AppMediaData` rows for the result IDs and the requested apps.
- `routes/media.ts`: `authenticate` on every route (the `501` `DELETE` included), and pass `res.locals.user` through. Update the header comment that documents the parameters.

### Step 3: apps (Sonnet, medium effort)
- `service/appService.ts`:
  - Every function from the shared interfaces.
  - Size and `$`-key checks, merge and `inc` logic, the `purge` rules, key validation, and paging.
- `routes/userApps.ts`: `GET /`, `PUT /order` (before `/:appID`), `PUT /:appID` and `DELETE /:appID`.
- `routes/apps.ts`: `GET /:appID/media`, `GET /:appID/media/:mediaID`, `PATCH /:appID/media`, `GET /:appID/documents`, and `GET|PUT|DELETE /:appID/documents/*key`.
- Every route uses `authenticate`.

### Step 4: saved searches and `/tags` (Sonnet, high effort)
- `service/savedSearchService.ts`: field validation, query validation through `parseMediaSearch` and `serializeMediaSearch`, `unknownTags` (one `Tags` lookup for the search's names), ordering, `runSearch` (overlay and then `searchMediaNodes`), and `renameTagInSavedSearches`.
- `routes/search.ts`: `GET /`, `PUT /order` (before `/:id`), `GET /:id`, `GET /:id/media`, `POST /`, `PUT /:id` and `DELETE /:id`, all with `authenticate`, using `parseId`.
- `service/tagService.ts`: call `renameTagInSavedSearches` inside `renameOrMergeTag`'s transaction.
- `routes/tags.ts`: `authenticate` on every route.

### Step 5: tests (Sonnet, high effort)
- `test/unit/schema.test.ts`: the new tables and version 8. Migrating a version-7 database keeps its users, collections and tags.
- `test/unit/queryParams.test.ts`: every new parameter, valid and invalid. List and range parsing (`rating=none,4-`, `picks=3-`, a range out of order, `rating=6`). `sort` values. `include` and `apps` (`*`, a list, invalid IDs, refused where not allowed). Round trip: `parse(serialize(parse(q)))` equals `parse(q)`, including `jpeg` → `jpg`.
- `test/unit/userMediaService.test.ts`:
  - Validation errors list the bad entries.
  - A duplicate media ID in one batch gives `400`.
  - A failed batch writes nothing.
  - `inc` limits: 0, -1, 1.5 and 10,001 are rejected.
  - The cleanup functions remove the right rows and leave other users' rows alone.
- `test/unit/appService.test.ts`: `set` merging and `null` removal, `inc` on missing, numeric and non-numeric values, set+inc on one key, the 64 KiB limit after merging, top-level `$` keys, app ID and key validation (including `order`, `..` and a trailing `/`).
- `test/unit/savedSearchService.test.ts`: tag rename rewrites plain, negated and OR-group terms and de-duplicates; a merge creating a duplicate; other users' searches are rewritten too; `updatedAt` is unchanged by a rename.
- `test/integration/userMedia.test.ts`:
  - Default values for an untouched media node.
  - `PATCH` sets and clears `rating` and `reaction`, increments `views` and `picks`, and returns the rows.
  - Validation and auth: `400` on bad entries; `401` without a token in multi-user mode; users can't see each other's data.
  - Concurrency: two concurrent `PATCH`es incrementing `picks` both count (`Promise.all`).
  - `GET /user/media?ids=` keeps the order asked for.
- `test/integration/mediaSearch.test.ts` (extend):
  - Each filter, including users with no `UserMedia` rows. `rating=none` includes untouched media. `reaction=like,none`.
  - Sorting: `sort=picks&count=2` gives the top 2; `sort=rating` puts unrated last; ties fall back to id order.
  - `include=user` and `apps=*` / `apps=session` show only the caller's data.
  - Tokens: `401` without a token in multi-user mode; works without a token in single-user mode.
  - Image and thumbnail URLs still load without a token in multi-user mode.
- `test/integration/apps.test.ts`:
  - Install, update, reorder and uninstall apps.
  - Data survives uninstalling and reinstalling; `purge` removes it, including for an app that isn't installed.
  - `PATCH` with `set`/`inc`; concurrent `inc` both count; `413` over the size limit.
  - Paging with no `ids` returns every entry exactly once across pages.
  - Documents: create, update, list with `prefix`, keys containing `/`, `404`, delete.
  - `401` and isolation between users.
- `test/integration/search.test.ts`:
  - Create, read, update, reorder and delete saved searches; `409` on a duplicate name ignoring case; `404` for another user's search; `400` for an invalid query or for `include` in the query.
  - The query is stored normalized.
  - `GET /search/:id/media` matches `GET /media` with the same parameters, and request parameters override saved ones.
  - Renaming a tag through `PUT /tags/:name` updates saved searches; deleting a tag shows up in `unknownTags`.
- `test/integration/tags.test.ts`: `401` without a token in multi-user mode on every route.
- Existing tests: add tokens where multi-user tests call `/media` or `/tags` (e.g. `test/integration/collection.test.ts`).

### Step 6: docs (Haiku, low effort)
- `README.md`:
  - New sections for `/user/media`, `/user/apps`, `/apps/:appID` and `/search`.
  - Under `GET /media`: the new filters, `sort`, `include`, `apps`, and the token requirement. Note that `/tags` needs a token.
  - Rows in the endpoints table. Mark User Data ✅ in the roadmap, linked to the spec.
  - Extend the media-deletion note to mention `deleteUserDataForMedia`.
- `specs/13-user-data/spec.md`: a short "Implementation notes" section pointing at this plan's decisions where they differ from the spec: two include parameters, comma lists for filters, `/tags` auth, `GET /user/media?ids=`, and transactional rather than pure-SQL atomic increments.

### Step 7: verification and review (main session)
1. `npx tsc --noEmit`, then the full test suite.
2. Review:
   - `authenticate` is on every new and changed route.
   - Every query is scoped by `userID`.
   - Every write is in `withTransaction`.
   - No N+1 queries in includes or `unknownTags`.
   - Values are bound and never interpolated in the dynamic search SQL.
   - Chunking under SQLite's parameter limit.
   - `/user/media` and `/user/apps` are mounted before `/user`.
3. Run migration 8 on a **copy** of `db/media.sqlite3` in the scratchpad (never the real one). Check:
   - The version goes from 7 to 8.
   - Row counts for `Media`, `Users`, `Collections` and `Media_Tags` are unchanged.
   - `GET /media?sort=picks&include=user` and a saved search round trip work against it.
4. Write `summary.md`.

## Out of scope
- `include=user` on collection responses (`GET /collection/:id`). `GET /user/media?ids=` covers it for now.
- Server-side filtering or sorting on app data (spec, question 4).
- Merging user data when Media rows merge: the rules are guidance for the near-match duplicates work.
- Blurbs, TrueSkill and Hydrus sync: each has its own spec.
- Sharing saved searches between users.

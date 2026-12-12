*Drafted by Claude from [front-end-apps.md](../ideas/front-end-apps.md) and the follow-up discussion. The questions
raised while drafting, and their answers, are collected at the end.*

With user profiles and collections in place, ICB needs a way to store **user data**: what a user thinks about or has
done with a media node. The front end will support **Apps** (see [front-end-apps.md](../ideas/front-end-apps.md)):
modular programs, installed per user, that take media as input and save data about it. The backend can't know ahead of
time what every app will need, so user data is split into tiers by **who needs to understand it**:

1. **Core user data**: values the server filters, sorts or computes with. They get real columns. Right now that means
   `rating`, `reaction`, `views`, `chances` and `picks` per media, plus the user's **saved searches**.
2. **App data**: values only the app that wrote them reads. The server stores them as JSON under the app's ID and
   doesn't interpret them. Examples are `session.viewed` and `session.liked`.
3. **Features of their own**: data that needs logic on the server or is shared by several apps. Examples are
   TrueSkill tag ranking ([specs/trueskill](../trueskill/claude-spec.md)) and **Blurbs**, which several apps will use.
   Each gets its own spec, tables and routes, and they're out of scope here.

**Promotion rule:** new data starts as app data. When a second app or the server needs to understand a field, a
later spec promotes it to core data with a migration that copies the existing values across. Promote the **concept**,
not one app's field: Session's "liked" count became the general `picks` counter, which any app can add to.

Promotion is about meaning shared between apps. It isn't needed just because an app wants to search its own data:
an app can list its data and filter it in the browser (see `GET /apps/:appID/media`). For example, a dungeon game
looking for "media found on level 3" doesn't need anything promoted.

Everything in this spec belongs to a user. Every route uses `authenticate`, and a user can only read and write their
own data.

## Core user data

Each (user, media) pair can have:

- `rating`: the user's rating for the media. A whole number from 0 to 5, or `null` for unrated. `0` is a real rating
  (zero stars) and is not the same as `null`.
- `reaction`: `"like"`, `"dislike"`, or `null` for no reaction. This replaces the earlier `favorite` boolean so the
  user can send a "dislike" signal as well. "Favorite" can still be the front end's label for `"like"`.
- `views`: how many times any app has shown this media to the user. Whole number, default `0`.
- `chances`: how many times an app has shown this media in a way that let the user pick it. Whole number, default
  `0`. Added by [specs/14-chances](../14-chances/spec.md): `views` counts every showing, so `picks / chances`, not
  `picks / views`, is the pick rate. An app that offers a choice increments `views` and `chances` together; an app that
  only displays media increments `views` alone.
- `picks`: how many times the user has chosen this media in any app, e.g. liking it during a Session or picking it in
  a comparison game. Whole number, default `0`.

`reaction` and `picks` are different signals. A reaction is a lasting opinion the user states. Picks count choices
made in the moment. Media picked often but never explicitly liked is still telling the app something.

`views`, `chances` and `picks` only ever go up, by atomic increments. They add up every app, and each app keeps its own detailed
records, so they **can't be rebuilt** from one place. That's accepted for counts. If it ever isn't, the alternative is
a core event log (one row per view or pick).

A pair with no stored row reads as `{ rating: null, reaction: null, views: 0, chances: 0, picks: 0 }`. Clients never need to create rows. A row whose
values are all back at their defaults may be deleted.

All writes to `UserMedia` go through a single service function, whichever route they come from. A future
Hydrus integration can then hook that one place to push changes out. Mapping ICB values onto Hydrus rating services,
and any bookkeeping for syncing, is left to that integration's spec. (`reaction` was made three-state to match Hydrus
like/dislike services, which take `true`, `false` or `null`.)

### Schema

```
UserMedia (userID, mediaID, rating, reaction, views, picks, createdAt, updatedAt, chances)   PRIMARY KEY (userID, mediaID)
          rating:   INTEGER NULL CHECK (rating BETWEEN 0 AND 5)
          reaction: TEXT NULL CHECK (reaction IN ('like', 'dislike'))
          views:    INTEGER NOT NULL DEFAULT 0 CHECK (views >= 0)
          picks:    INTEGER NOT NULL DEFAULT 0 CHECK (picks >= 0)
          chances:  INTEGER NOT NULL DEFAULT 0 CHECK (chances >= 0)   -- migration 9 (specs/14-chances)
          index on (userID, reaction), (userID, rating), (userID, picks), (userID, views), (userID, chances)
```

`Media.userDataID` (migration 1) points the wrong way for multiple users and nothing reads it. Like
`Media.mediaCollectionID`, it stays in place and is ignored.

## Saved searches

A **saved search** is a named `GET /media` query that a user keeps and can run again. Unlike a collection, its
results aren't fixed: they change as media, tags and user data change. Saved searches belong to the user rather than
to an app, so any app that takes media as input can offer the user's saved searches. Turning a search's current
results into a collection is up to the front end (run the search, then `POST /collection`).

Each saved search has:

- a name (string, required, unique per user, case-insensitive)
- a description (string, optional)
- `query`: the `GET /media` parameters as a JSON object, e.g.
  `{ "tags": ["cat", ["dog", "bird"], "-sky"], "rating": "4-5", "reaction": "like,none", "sort": "picks" }`.
  `tags` is stored as the JSON array itself, not as an encoded string. Any parameter `GET /media` accepts is allowed
  except `include`, which is about how results are returned rather than which media match.
- a position in the user's list of saved searches

Saving a query validates it with the same parser `GET /media` uses (`400` on anything `GET /media` would reject) and
stores it **normalized**: tag names normalized, `extension` lowercased, and so on. An empty `query` is allowed and
means "all media".

Saved searches are private to their owner. User-data filters (`rating`, `reaction`, `picks`, `views`, `chances`) always apply
to the user running the search.

### Tags in saved searches

Tags are stored by name, so the tag service keeps saved searches up to date:

- When a tag is **renamed or merged** into another, every saved search that uses the old name is rewritten to the
  new one, keeping negation and OR groups. This happens in the same transaction as the rename.
- When a tag is **deleted**, saved searches keep the term. The search still runs, and a required tag that no longer
  exists matches nothing. `GET /search/:id` lists such terms in `unknownTags` so the front end can point them out.

### Schema

```
SavedSearches (id, userID, name, description, query, position, createdAt, updatedAt)
              query: TEXT NOT NULL (JSON)
              UNIQUE (userID, name COLLATE NOCASE), index on (userID, position)
```

## Apps

An **app** is identified by an `appID`: lowercase letters, digits and `-`, 1–32 characters (e.g. `session`). The
backend doesn't keep a registry of apps. Any valid ID can store data, so a new front-end app needs no backend change.
`core` and `user` are reserved and can't be used as app IDs.

### Installed apps

Each user has a list of installed apps, stored on the server so it follows them between devices:

- `appID`
- `enabled`: boolean. Turning an app off **keeps** its data.
- `position`: the order of the user's app list
- `settings`: a JSON object the app owns (e.g. Session's default time limit)

### App media data

Per (user, app, media): a JSON object the app owns, e.g. `{ "viewed": 3, "liked": 1 }`. The server never interprets
it beyond these operations:

- `set`: shallow-merge the given keys (a value of `null` removes the key)
- `inc`: add a number to a numeric key; a missing key counts as 0. Every increment in one request is applied
  **atomically** in SQL, so concurrent sessions don't lose counts.

### App documents

Per (user, app, key): a JSON value that isn't about a single media node. Examples: saved presets and session
history records. Keys are path-like strings
(`[a-z0-9-_/.]`, up to 128 characters).

### Limits

- App settings, app media data objects and app documents are each capped at 64 KiB of JSON (`413` above that).
- A JSON object's keys must not start with `$` (reserved for future operators).

### Schema

```
UserApps      (userID, appID, enabled, position, settings, createdAt, updatedAt)   PRIMARY KEY (userID, appID)
AppMediaData  (userID, appID, mediaID, data, updatedAt)                            PRIMARY KEY (userID, appID, mediaID)
              index on (mediaID) for cleanup
AppDocuments  (userID, appID, key, data, createdAt, updatedAt)                     PRIMARY KEY (userID, appID, key)
```

Data in `AppMediaData` and `AppDocuments` does **not** require the app to be in `UserApps`. Writing data doesn't
install an app, and uninstalling doesn't delete data (see `DELETE` below).

## Routes

### Core user data (`/user/media`)

- `GET /user/media/:mediaID` returns `{ mediaID, rating, reaction, views, chances, picks }`, or `404` if the media doesn't exist.
- `PATCH /user/media` takes an array of `{ mediaID, rating?, reaction?, inc?: { views?, chances?, picks? } }` and applies them
  all in one transaction. A field that's left out is unchanged, and `null` clears `rating` or `reaction`. The counters
  can only be changed through `inc`, by a positive whole number, applied atomically in SQL. If any media ID doesn't exist, or any value is invalid, nothing is applied
  and the response is `400` naming the bad entries. Returns the updated rows.
    - Batching is the main way to write: Session's end screen changes many media at once.

### Media routes

Every `/media` route now uses `authenticate`, like the rest of this spec: `GET /media`, `GET /media/unmounted`,
`GET /media/:id`, `POST /media`, `PUT /media/:id` and `DELETE /media`. Leaving `/media` open was a leftover from before
single-user mode existed. In single-user mode nothing changes for clients: `authenticate` resolves every request to
the default user without a token. In multi-user mode, a request without a valid token gets `401`.

Image files and thumbnails are **not** affected. They're served as static files (`/<directory name>/...` and
`/thumbnails/...`), not through `/media`, so `<img>` tags keep working without a token.

The media routes gain:

- `?include=user` adds `user: { rating, reaction, views, chances, picks }` to each media node.
- `?include=apps:session,quiz` (or `apps:*`) adds `apps: { session: {...} }` with that user's app media data.
- New filters:
    - `reaction=like`, `reaction=dislike`, `reaction=none` (several can be combined with commas, e.g.
      `reaction=like,none` to hide disliked media)
    - `rating=3`, `rating=3-5`, `rating=none`
    - `picks=3`, `picks=3-10`, `picks=3-` (at least 3); the same for `views` and `chances`
    - `sort=rating` (descending, unrated last), `sort=picks`, `sort=views`, `sort=chances` (descending), alongside the existing
      ordering

The server doesn't filter or sort on **app** data. An app that needs to search its own data lists it with
`GET /apps/:appID/media` and filters in the browser. Data other apps need to understand gets promoted.

### Saved searches (`/search`)

The route is singular, like `/collection`.

- `GET /search` lists the user's saved searches in order.
- `GET /search/:id` returns one saved search with `unknownTags`, or `404`.
- `POST /search` creates a saved search from `{ name, description?, query }`. A new search goes to the end of the
  list. A duplicate name returns `409`.
- `PUT /search/:id` changes the name, description and/or query.
- `PUT /search/order` takes an array of IDs as the new order, the same way `PUT /collection/order` works.
- `DELETE /search/:id` deletes a saved search.
- `GET /search/:id/media` runs the search and returns the same response as `GET /media` would. Query parameters on
  this request are added to the saved ones, and override any saved parameter with the same name. That allows
  `?include=user` or `?count=20` for one run without changing the saved search.

Another user's saved search returns `404`, the same as one that doesn't exist.

### Apps (`/user/apps`)

- `GET /user/apps` lists the user's installed apps in order.
- `PUT /user/apps/:appID` installs an app or updates it. The body can have `enabled` and/or `settings` (the settings
  object is replaced whole). A new app goes to the end of the list.
- `PUT /user/apps/order` takes an array of app IDs as the new order, the same way `PUT /collection/order` works.
- `DELETE /user/apps/:appID` uninstalls the app and **keeps** its data.
    - `?purge=true` also deletes all of that user's `AppMediaData` and `AppDocuments` for the app.

### App data (`/apps/:appID`)

- `GET /apps/:appID/media/:mediaID` returns the app's data object for that media (`{}` if none).
- `GET /apps/:appID/media?ids=1,2,3` returns `{ "<mediaID>": {...} }` for several at once.
- `GET /apps/:appID/media` without `ids` lists all of the app's media data, in pages ordered by media ID:
  `?limit=` (default 500, maximum 5000) and `?after=<mediaID>`. The response is
  `{ items: { "<mediaID>": {...} }, next: <mediaID> | null }`, where `next` is passed as `after` to get the next page.
- `PATCH /apps/:appID/media` takes an array of `{ mediaID, set?, inc? }`, applied in one transaction with the same
  all-or-nothing `400` rule as `PATCH /user/media`.
- `GET /apps/:appID/documents` lists document keys (with `updatedAt`), optionally filtered by `?prefix=history/`.
- `GET | PUT | DELETE /apps/:appID/documents/:key` reads, replaces or deletes one document. `GET` on a missing key
  returns `404`.

## Cleanup

`PRAGMA foreign_keys` is off, so the services remove links themselves:

- When a Media row is deleted, delete its `UserMedia` and `AppMediaData` rows (the same place collections are cleaned
  up).
- Nothing merges Media rows today. Identity is the sha256 of a file's bytes, so identical files share one Media row
  from the start, and resized copies get rows of their own. The near-match duplicates work
  ([specs/near-match-duplicates](../near-match-duplicates/spec.md)) may later merge rows. When it does, it combines
  user data so as little as possible is lost:
    - `rating`: the higher one
    - `reaction`: the surviving row's if it has one, otherwise the other row's
    - `views`, `chances`, `picks`: summed
    - tag-ranking comparisons ([specs/trueskill](../trueskill/claude-spec.md), decision F): pointed at the surviving
      item, and any that would then compare an item with itself are deleted
    - app media data: kept from the surviving row and **not** merged, since the server doesn't know whether an app's
      values should be summed or overwritten
    - collections and tags: outside this spec, handled by the merge feature
- When a user is deleted, delete all of their rows in these tables, including their saved searches.

## The Session app, as a worked example

To check that the design covers the motivating case:

1. The user installs Session: `PUT /user/apps/session { "enabled": true, "settings": { "timeLimit": [300, 600] } }`.
2. The media input is a collection, a saved search (`GET /search/:id/media`), or a one-off `GET /media` query.
3. Blurbs come from the Blurbs feature (a later spec). Until it exists, Session uses its built-in default blurbs.
4. As each slide is shown or liked, the front end keeps the record locally. "Liking" a slide in a session only adds
   it to the session's liked list. It isn't the same as the core `reaction`.
5. When the session ends, the front end saves it as history:
   `PUT /apps/session/documents/history/<ISO start time>` with
   `{ startedAt, endedAt, endedBy: "timeout" | "finish", input, shown: [mediaID...], liked: [mediaID...] }`,
   where `input` describes the collection or query the session used. For a saved search, `input` records the
   query itself as well as the search ID, since the saved search can be edited or deleted later. The history is the source of truth for the
   Session counters.
6. It then updates two sets of counters, one request each:
   - `PATCH /user/media` with `inc: { views, chances, picks }`: a view and a chance for every media node shown (any
     shown slide could be liked), and a pick for each liked one. These are the core counters other
     apps read.
   - `PATCH /apps/session/media` with `inc: { viewed, liked }`, Session's own counts. These are a cache: if they ever
     drift, Session can rebuild them from history by recounting and `set`ting them.
7. On the end screen, likes, dislikes and ratings go to `PATCH /user/media`, tags to the existing `/tags` routes, and
   "save as collection" to `POST /collection`.

A history record of a few hundred media IDs is a few KiB, well under the 64 KiB document limit. A session long enough
to exceed it splits its history record across several documents.

## Acceptance

- Every route above, including every `/media` route, returns `401` without a valid token in multi-user mode, and
  users can't read or change each other's data.
- In single-user mode, every route works without a token and acts as the default user.
- Image files and thumbnails are still served without a token.
- `GET /user/media/:id` for media the user has never touched returns `{ rating: null, reaction: null, views: 0, chances: 0, picks: 0 }`.
- A batch `PATCH` with one invalid entry changes nothing and returns `400`.
- Two concurrent `inc` requests on the same key both count, for both app data and `views` / `chances` / `picks`.
- `views`, `chances` and `picks` can't be set directly, decreased, or incremented by a non-positive or fractional amount (`400`).
- `GET /apps/:appID/media` with no `ids` pages through all of the app's data, and every entry appears exactly once.
- Uninstalling an app keeps its data; reinstalling shows the same data again; `?purge=true` removes it.
- Invalid values (`rating: 6`, `rating: 2.5`, `reaction: "love"`) are rejected with `400`.
- `GET /media?reaction=`, `?rating=`, `?picks=`, `?views=` and `?chances=` filter correctly, `sort=picks|views|chances|rating` orders
  correctly, and `include=user` / `include=apps:...` return the caller's data only.
- Deleting a media node removes its user data and app media data.
- A saved search with an invalid query is rejected with `400`. A saved query is stored normalized, and
  `GET /search/:id/media` returns the same results as `GET /media` with those parameters.
- Parameters on `GET /search/:id/media` override saved ones for that request only.
- Renaming or merging a tag rewrites the saved searches that used it, including negated terms and OR groups.
  Deleting a tag leaves the term in place and lists it in `unknownTags`.
- Saved search names are unique per user, ignoring case (`409`), and other users' searches return `404`.

## Implementation notes

The build is planned in [implementation.md](implementation.md), which records the decisions made while planning. Where
the build differs from this spec:

- **Two include parameters.** `include=user` adds the `user` object. `apps=session,quiz` (or `apps=*`) adds the
  `apps` object. The spec's single `include` with `apps:` syntax is split into these two.
- **Filters take comma lists.** `reaction`, `rating`, `picks`, `views` and `chances` each accept several values, ORed together
  (for example `rating=none,4-`).
- **`/tags` needs a token too.** The spec only covered `/media`.
- **`GET /user/media?ids=` added.** Bulk read of core data for a list of media IDs, because `GET /media` can't filter
  by a list of IDs. Session's end screen needs it.
- **Atomic app-data increments.** `inc` is applied inside the batch transaction in JavaScript, not as one SQL
  `json_set`. Every write goes through the transaction queue, so a batch is still atomic, and the service can check
  sizes and types after merging.

## Questions and answers

1. ~~**Rating scale.**~~ **Answered:** whole numbers 0–5, `null` for unrated. TrueSkill should use a different name
   (`skill` / `score`) so the two don't collide.
2. ~~**Blurbs.**~~ **Answered:** Blurbs are their own feature, shared by several apps, and will get their own spec.
3. ~~**Session history.**~~ **Answered:** yes. Each session is saved as a history document, and the counters are a
   cache rebuilt from it (worked example, steps 5–6).
4. ~~**Filtering on app data.**~~ **Answered:** no filtering on app data on the server. Signals other apps need
   are promoted (Session likes became core `picks`, plus `views`). An app searches its own data through the
   `GET /apps/:appID/media` listing.
5. ~~**Merging duplicates.**~~ **Answered:** keep as much data from both rows as possible (rules under Cleanup).
   Nothing merges Media rows yet, so this is guidance for the near-match duplicates work, not something to build
   here.
6. ~~**Saved searches.**~~ **Answered:** part of this spec, as user data that doesn't belong to any app
   (see Saved searches).
7. ~~**Auth on `/media`.**~~ **Answered:** every `/media` route requires a token in multi-user mode. Single-user
   mode is unchanged, since `authenticate` resolves to the default user without one.
8. ~~**Long sessions.**~~ **Answered:** keep the 64 KiB limit. A history record fits several thousand media IDs,
   which is enough for any realistic session; Session splits a record only in the unlikely case it doesn't fit.

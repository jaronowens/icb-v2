## Overview

Mimi-API (formerly Image Collection Backend, or ICB) is a REST API that indexes image files and web-safe video files from local directories that are provided at runtime from `/directories.json`, and stores them in a Sqlite database along with relevant metadata. These images are then made available at various endpoints that allow for organization, filtering, and displaying the media in a front-end application.

This is a hobby project, and as such is currently intended to run locally, and be accessed by a front-end that also runs locally.

### Media
Images and videos that are loaded into the app are saved in the database as Media nodes. Media nodes will eventually be available from multiple sources, but currently only local media is supported.

Media nodes persist between server restarts, and images are linked to their relevant data based on an image hash. If a media node that was once available to the server is not available during startup, it unmounts from the list of active nodes, but its data is saved. If you ever re-link the same image, the relevant data should show back up, even if the location or filename changes.

Byte-for-byte duplicate files are merged into the same Media node, which is identified by the sha256 of the file's bytes (`imageHash`, 64 lowercase hex characters). Copies that are resized or compressed differently are separate nodes; a system to sort out these near-matches is planned as a future feature.

#### Loading Local Media
In order to use Mimi-API, first load images that you want to be made available. On server start, the app checks `directories.json` for each `name`/`path` provided, and either creates or re-mounts the images to media nodes.

Supported file types are `jpg`, `jpeg`, `png`, `webp`, `gif`, `mp4` and `webm`, in any case (`photo.JPG` is a `jpg`). Each file's header is checked before it's added: a file whose contents don't match its extension (a text file named `.png`, say) is skipped with a warning and gets no Media node. A file whose header is fine but whose data is damaged is still added, but gets no thumbnail.

Media URLs (`imageURL`, `previewURL`, collection covers) are built on the host each request was sent to, so they work from any device that can reach the server.

**Note:** The image hash generation process is slow, so loading a lot of new images into the database can cause delays in startup the first time. After the hashes have been generated, they aren't regenerated unless a change is detected, so subsequent startups should be much faster.

## Technical Specifications

The API uses Express.js for server logic, and a simple Sqlite database to store data.

When a call is made, the API finds image nodes in the database that match the request parameters and responds with JSON objects that provide links to the image or video, along with metadata about the images.

### Use of Typescript

All app source is written in Typescript, using `import`/`export`, and compiles to CommonJS Javascript in `/build`, which is what the server runs. The only plain Javascript files are the build helpers in `scripts/`, which Node runs directly before anything is compiled.

Compiled output lives only in `/build`, which is git-ignored and regenerated on every build. Never edit files in `/build`. `views/` and `public/` are copied, and `directories.json` is emitted by the compiler, at build time, so they take effect on the next `npm start`.

## Usage and available scripts

### Endpoints

*This section is a stub and will be expanded upon as more endpoints are added.*
#### All Endpoints:

| Route    | Method | Function                                                                                              |
| -------- | ------ | ----------------------------------------------------------------------------------------------------- |
| `/media` | GET    | Returns one page (`{ total, items }`) of the media with a file, local or loaned from Hydrus, filtered by optional query parameters (see below). |
| `/media` | POST | Adds a file from one of the mounted directories without a restart (`{ "filepath": ... }`). Returns `201` for a new Media node, `200` for a known one, `409` for a file whose media was deleted, and `400` for an unsupported or invalid file. |
| `/media/:id` | DELETE | Deletes one media node and everything attached to it, and blacklists its hash. Files on disk are untouched. Returns `204`. |
| `/media` | DELETE | Deletes up to 500 media nodes in one go (`{ "media": [ids] }`). Returns `{ deleted, notFound }`. |
| `/media/deleted` | GET | Lists deleted media (the blacklist), newest first, with what each item was and any of its files still on disk. |
| `/media/deleted/:hash` | DELETE | Restores a deleted hash. Files with that hash get a new media node, with no tags or user data. |
| `/user/login` | POST | Exchanges a username and PIN for a 30-day bearer token. No token needed. |
| `/user` | GET | Returns the current user's username, display name and whether they have a PIN. |
| `/user` | POST | Signs up a new user. No token needed. Refused with `409` until `default` has a PIN. |
| `/user` | PUT | Changes the current user's display name and/or PIN. |
| `/collection` | GET | Lists the current user's collections, in their order. Accepts `?thumbnails=true`. |
| `/collection/:id` | GET | Returns one collection. Public collections of other users are visible; private ones give `404`. Accepts `?thumbnails=true`. |
| `/collection` | POST | Creates a collection owned by the current user. Returns `201`. |
| `/collection/:id` | PUT | Partially updates a collection the current user owns. Someone else's public collection gives `403`. |
| `/collection/order` | PUT | Sets the order of the current user's collections. Returns `204`. |
| `/collection/:id` | DELETE | Deletes a collection the current user owns. Returns `204`. |
| `/user/media/:mediaID` | GET | Returns the current user's rating, reaction, views, chances and picks for one media node. |
| `/user/media` | GET | Bulk read of the same data with `?ids=1,2,3`. |
| `/user/media` | PATCH | Applies a batch of rating, reaction and counter changes. All or nothing. |
| `/user/apps` | GET | Lists the current user's installed apps, in their order. |
| `/user/apps/:appID` | PUT | Installs an app or updates its `enabled` flag and `settings`. |
| `/user/apps/order` | PUT | Sets the order of the current user's installed apps. Returns `204`. |
| `/user/apps/:appID` | DELETE | Uninstalls an app. Keeps its data unless `?purge=true`. |
| `/apps/:appID/media/:mediaID` | GET | Returns one app's data object for one media node (`{}` if none). |
| `/apps/:appID/media` | GET | Bulk read with `?ids=`, or a paged list of all the app's media data. |
| `/apps/:appID/media` | PATCH | Applies a batch of `set` and `inc` changes to app data. All or nothing. |
| `/apps/:appID/documents` | GET | Lists document keys, optionally filtered with `?prefix=`. |
| `/apps/:appID/documents/*key` | GET | Returns one app document. |
| `/apps/:appID/documents/*key` | PUT | Creates or replaces one app document. |
| `/apps/:appID/documents/*key` | DELETE | Deletes one app document. Returns `204`. |
| `/search` | GET | Lists the current user's saved searches, in order. |
| `/search/:id` | GET | Returns one saved search. |
| `/search` | POST | Creates a saved search. Returns `201`. |
| `/search/:id` | PUT | Partially updates a saved search. |
| `/search/order` | PUT | Sets the order of the current user's saved searches. Returns `204`. |
| `/search/:id` | DELETE | Deletes a saved search. Returns `204`. |
| `/search/:id/media` | GET | Runs a saved search. Accepts the same query as `GET /media`, which overrides the saved values. |
| `/rank/matchup` | GET | Returns two media to compare, chosen to teach the tag ranking the most. |
| `/rank/comparisons` | POST | Records which of two media the user preferred, or a draw. Returns `201`. |
| `/rank/comparisons` | GET | Lists the current user's comparisons, newest first. |
| `/rank/comparisons/latest` | DELETE | Undoes the current user's newest comparison. |
| `/rank/tags` | GET | Lists the current user's tag affinities. |
| `/rank/exclusions` | GET | Returns the tags and namespaces the current user leaves out of ranking. |
| `/rank/exclusions` | PUT | Replaces that list. Returns `204`. |
| `/rank/rebuild` | POST | Rebuilds the current user's tag affinities from their comparisons. Returns `204`. |
| `/rank/agreement` | GET | Compares rank scores with the current user's star ratings. |
| `/hydrus` | GET | Returns the Hydrus connection (never its access key) and whether Hydrus answers. |
| `/hydrus` | PUT | Creates or changes the Hydrus connection. Returns `201` when created. |
| `/hydrus` | DELETE | Removes the Hydrus connection and the sync record. Mimi's data stays. Returns `204`. |
| `/hydrus/services` | GET | Lists Hydrus's services, for choosing settings. |
| `/hydrus/sync` | POST | Starts a sync of tags and ratings with Hydrus, or a dry run. Returns `202`. |
| `/hydrus/sync` | GET | Returns the sync job's progress and the last report. |
| `/hydrus/files` | GET | Searches Hydrus in its own terms and returns the media nodes Mimi has for a page of the matches. |
| `/hydrus/files/:hash` | GET | Streams a loaned file from Hydrus, with `Range` support. No token needed. |
| `/hydrus/files/buy` | POST | Copies loaned files into the import directory, making them local. |
| `/hydrus/files/domains` | POST | Copies files into Hydrus file domains, or takes them out. Linked user only. |
| `/hydrus/files/trash` | POST | Sends loaned files to Hydrus's trash and deletes them in Mimi. Linked user only. |


*Detailed usage descriptions of endpoints and their usage will go under the headers below as they are created.*
#### `/media`

`GET /media` returns the media with a file, one item per Media node, ordered by `id`: local items, and loaned items from Hydrus while there's a connection (see [Mirroring](#mirroring)). It answers one page as `{ total, items }`: `total` counts every match, and `items` holds up to `count` of them (100 by default) from `offset`. Every parameter given must match (they combine with AND). Unknown or repeated parameters, and malformed values, get a `400` that names the parameter. It never calls Hydrus, so it works the same when Hydrus is down.

| Parameter   | Description |
| ----------- | ----------- |
| `name`      | Case-insensitive (ASCII letters only) substring of the file name. `%`, `_` and `\` are matched literally. |
| `extension` | One of the supported file types, case-insensitive. `jpg` and `jpeg` match each other. Unsupported types get `400`. |
| `isVideo`  | `true` for videos, `false` for images. |
| `hash`      | A sha256 hash, as `<64 hex>` (the form `imageHash` takes) or `sha256:<64 hex>`, case-insensitive. Gets `404` if no media with a file has that hash. |
| `tags`      | A JSON array, URL-encoded. Items are ANDed; an inner array is an OR group. A leading `-` negates a tag. `[]` applies no tag filter. Up to 100 terms. |
| `fileSource` | `local` for items with a file on disk, `hydrus` for loaned items. |
| `domain`    | Comma list of Hydrus local file domain keys: only items whose file is in one of them, as recorded at the last sync. Local items Hydrus also has count. Matches nothing without a connection. |
| `count`     | 1 to 500, default 100: the page size. Applied after sorting. |
| `offset`    | A whole number, default 0: how many matches to skip before the page. Not stored in saved searches. |
| `reaction`  | Comma list of `like`, `dislike` or `none`. Items are ORed. Media with no reaction counts as `none`. |
| `rating`    | Comma list of `N` (exact), `N-M` (range), `N-` (at least N) or `none` (unrated), with N and M from 0 to 5. Items are ORed. |
| `picks`     | Comma list of `N`, `N-M` or `N-`, where each is a whole number of 0 or more. Items are ORed. |
| `views`     | Same format as `picks`. |
| `chances`   | Same format as `picks`. |
| `sort`      | `id` (the default, ascending), `newest` (`id` descending), `rating`, `picks`, `views`, `chances` or `rank`. All but `id` sort descending, with unrated media last for `rating` and media with no rank score last for `rank`. Ties are broken by id, ascending. |
| `include`   | A comma list of `user` and `rank`. `user` adds a `user` object to each item: `{ rating, reaction, views, chances, picks }`. `rank` adds `rankScore`, the caller's rank score (see [`/rank`](#rank)), or `null`. |
| `apps`      | A comma list of app IDs, for example `session,quiz`. Adds an `apps` object with each app's data for that media, as `{}` if it has none. `*` adds every app that has data for that media. |

The `reaction`, `rating`, `picks`, `views`, `chances` and `sort` parameters, and `include`, use the caller's own user data. Media the user has no data for counts as unrated, with no reaction and 0 for every counter. Different parameters combine with AND. Items within one comma list are ORed.

For example, to get the top 20 liked or unrated media by picks:

```
GET /media?reaction=like,none&sort=picks&count=20
```

`name`, `extension` and `isVideo` match a loaned item's Hydrus file, and its name is `<hash>.<extension>`. `GET /media/unmounted` pages the same way, taking only `count` and `offset`.

`include` and `apps` work on `GET /media` and `GET /media/:id`, and can be combined:

```
GET /media?include=user&apps=session,quiz
```

Each item then looks like this, with the `user` and `apps` objects added to the usual fields:

```json
{ "id": 7, "...": "...", "user": { "rating": 4, "reaction": "like", "views": 12, "chances": 10, "picks": 3 },
  "apps": { "session": { "viewed": 12, "liked": 3 }, "quiz": {} } }
```

**Where an item's file comes from.** Every media node has `fileSource`: `local` when the item has a file on disk, `hydrus` when it's a *loaned* item whose file comes from Hydrus (see [`/hydrus`](#hydrus)), or `null` when it has no file anywhere, in which case every file field is `null`. `GET /media`, `GET /media/:id`, collections and rank matchups show loaned items too. `GET /media/unmounted` lists items with no file anywhere, leaving out the ones Hydrus had when Mimi last checked.

**Authentication:** every `/media` route needs a token in the `Authorization: Bearer <token>` header in multi-user mode, including `GET /media/:id`, `POST`, `PUT` and `DELETE`. In single-user mode no token is needed. Image files (`/<directory name>/...`) and `/thumbnails` stay open, because `<img>` tags can't send a token. A missing, malformed, invalid or expired token gets `401`.

For example, the tags filter `["elf",["sfw","-nsfw"]]` (elf AND (sfw OR NOT nsfw)) is written in the URL as:

```
GET /media?tags=["elf",["sfw","-nsfw"]]        (decoded, for reading)
GET /media?tags=%5B%22elf%22%2C%5B%22sfw%22%2C%22-nsfw%22%5D%5D   (URL-encoded, what you send)
```

**Note:** `name`, `extension` and `isVideo` only match each item's *representative* file: the lowest-id file with that image hash, whose fields `GET /media` returns. When identical files share one Media node (say `scene-a.png` and `scene-a-copy.png`), searching for the other file's name or extension won't find the item. Which file is the representative depends on the order files were first indexed, so this can differ between machines. Use `GET /media/:id` to see every file behind an item. An option to search across all of an item's files is planned.

##### Deleting media

`DELETE /media/:id` deletes one media node. `DELETE /media` with `{ "media": [3, 8, 21] }` deletes 1 to 500 of them in one transaction, and answers `{ "deleted": [3, 8], "notFound": [21] }`: IDs with no media node are skipped, so retrying a request is harmless. A missing or empty list, more than 500 IDs, anything other than positive whole numbers, or any other field gets `400`. Any signed-in user can delete media, as they can edit tags.

Deleting removes the media node and everything attached to it: its tags (the tags themselves stay, even at a count of 0), **every** user's rating, reaction, counters and app data for it, its place in every collection (a collection whose cover it was has no cover after), and its Hydrus sync record. Its thumbnail is deleted. Tag-ranking comparisons are kept, and the users who made them get their ranking rebuilt without it.

**Files on disk are never touched, and neither is Hydrus.** Instead, the item's sha256 hash goes on a **blacklist**, so its files stay hidden while they're still on disk: startup sync still indexes them, but makes no media node for them, and `POST /media` for one answers `409` with `{ error, imageHash }`. To get rid of a file itself, delete it outside Mimi.

`GET /media/deleted` lists the blacklist, newest first:

```json
[{ "imageHash": "<64 hex>", "deletedAt": 1765750000000, "name": "blurry.jpg", "extension": "jpg",
   "tags": ["blurry", "cat"], "files": [{ "imageURL": "http://localhost:3000/cats/blurry.jpg" }] }]
```

`name`, `extension` and `tags` are a snapshot from when the item was deleted, only so you can tell what it was. `name` and `extension` are `null` if it had no file then. `files` are the files with that hash still on disk.

`DELETE /media/deleted/<hash>` restores a hash: 64 hex digits, any case, optionally prefixed with `sha256:`. It answers `{ "imageHash", "mediaID" }`. If files with that hash are on disk, `mediaID` is a **new** media node for them, with no tags or user data: the snapshot's tags aren't applied. Otherwise it's `null`, and a node is made when a file with that hash next appears. A hash that isn't on the blacklist gets `404`, a malformed one `400`.

Code that removes media without blacklisting it, such as merging duplicates, calls `purgeMediaRows` in `service/mediaDeletionService.ts`, inside its own transaction.

#### `/tags`

Every `/tags` route needs a token in multi-user mode, the same as `/media`. In single-user mode no token is needed.

Tag names can't start with `-`, because a leading `-` means negation in the `tags` parameter of `/media`. Creating or renaming a tag to a name that starts with `-` (through `/tags` or `/media/:id`) gets `400`.

#### `/collection`

Collections are ordered, named lists of media nodes owned by a user. Every route needs a token in the `Authorization: Bearer <token>` header, except in single-user mode, where no token is needed and every request acts as `default`. A missing, malformed, invalid or expired token gets `401`.

**Visibility:** a private collection (the default) is visible only to its owner. Anyone else gets `404`, so its existence isn't revealed. Any logged-in user can read a public collection, but only its owner can change or delete it: other users get `403`. `GET /collection` lists only the caller's own collections.

| Endpoint | Body | Success | Errors |
| -------- | ---- | ------- | ------ |
| `GET /collection` | | `200` array of collections (`mediaIDs` in place of `media`), `[]` if none | `400` bad query, `401` |
| `GET /collection/:id` | | `200` the collection | `400` bad id, `401`, `404` missing or someone else's private collection |
| `POST /collection` | `{ name?, description?, coverMediaID?, tags?, media?, isPublic? }` | `201` with `Location: /collection/<id>`, body is the collection | `400` invalid data or unknown field, `401` |
| `PUT /collection/:id` | same fields, partial (at least one; `{}` is refused) | `200` the updated collection | `400` invalid data, `401`, `403` someone else's public collection, `404` missing or someone else's private collection |
| `PUT /collection/order` | `{ order: [ids] }` | `204` | `400` not exactly the caller's collection IDs (missing, extra or repeated), `401` |
| `DELETE /collection/:id` | | `204` | `400` bad id, `401`, `403` someone else's public collection, `404` missing or private |

`media` replaces the whole list on `PUT`, and the order given is the collection's order. Unknown body fields get `400`.

**Field rules:**

- `name`: 1 to 128 characters after trimming, no control characters. Names don't need to be unique. If `POST` omits `name`, the collection is called `Collection <x>`, where `<x>` is the lowest number from 1 that the user doesn't already use as a name (ignoring case). An empty name gets `400`, and `PUT` can't clear the name.
- `description`: up to 2,000 characters. `null` or `""` clears it.
- `coverMediaID`: a media ID, or `null` to remove the cover. It must be in the collection's media after the request's changes, or the request gets `400`. If a `PUT` removes the cover's media and doesn't set a new cover, the cover is cleared.
- `tags`: up to 20 strings. Each is trimmed, 1 to 64 characters, with no control characters, and empty ones are dropped. Duplicates are removed ignoring case (the first spelling is kept). These are separate from the `/tags` endpoint.
- `media`: an ordered array of up to 10,000 media IDs, with no repeats. Every ID must be a positive integer naming an existing media node, mounted or not. Otherwise the request gets `400`, listing up to 20 bad IDs, and nothing is saved.
- `isPublic`: `true` or `false`. Defaults to `false`.

**`?thumbnails=true`** (on both `GET` routes) adds `thumbnails`: up to three thumbnail URLs. The cover comes first if it has a thumbnail, and the rest are picked at random, without repeats, from mounted JPG, PNG and WebP media. GIFs, videos and unmounted media are skipped. Other values, or any other query parameter, get `400`. A new random pick is made on every request.

**Response shape:**

```json
{
  "id": 3,
  "name": "Scenes",
  "description": "Some interesting scenes generated by Claude.",
  "coverMediaID": 12,
  "coverImage": "http://.../thumbnails/ab/ab...-900.webp",
  "tags": ["claude", "scenes"],
  "isPublic": false,
  "owner": { "username": "screenshot-lover", "displayName": "Thunder2.0" },
  "createdAt": 1765200000000,
  "updatedAt": 1765200000000,
  "mediaCount": 4,
  "media": [ "...MediaNode objects, in collection order..." ],
  "thumbnails": [ "...only with ?thumbnails=true..." ]
}
```

`coverImage` is the cover's `previewURL`, or `null` if there is no cover or it isn't mounted. `GET /collection` returns an array of the same objects, with `mediaIDs` (an array of numbers) in place of `media`.

**Examples:**

```
curl -X POST http://localhost:<port>/collection \
  -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"name":"Scenes","tags":["claude","scenes"],"media":[12,7,31],"coverMediaID":12,"isPublic":true}'

curl -X PUT http://localhost:<port>/collection/order \
  -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"order":[3,1,2]}'
```

**Note:** when a media node is deleted (see [Deleting media](#deleting-media)), it leaves every collection it was in, and a collection whose cover it was has no cover. Those collections get a new `updatedAt`. The other media keep their order. All of this cleanup is in `deleteMedia` and `purgeMediaRows` (`service/mediaDeletionService.ts`).

#### `/user`

User profiles are what collections and user data will belong to. Every database starts with one user, `default`, which has no PIN. Until someone creates another user, the server is in single-user mode: no token is needed, every request acts as `default`, and any `Authorization` header is ignored.

Creating another user is refused with `409` until `default` has a PIN, so that `default` can still log in once the server has more than one user. Set it with `PUT /user`.

Outside single-user mode, `GET /user` and `PUT /user` need a token in the `Authorization: Bearer <token>` header. Get one from `POST /user/login`. Tokens expire after 30 days, and there's no refresh: log in again. A missing, malformed, invalid or expired token gets `401` with `WWW-Authenticate: Bearer`.

`POST /user/login` and `POST /user` need no token. Registration is open to anyone who can reach the server, so it's only suitable for local use.

| Endpoint | Body | Success | Errors |
| -------- | ---- | ------- | ------ |
| `POST /user/login` | `{ username, pin }` | `200 { token, username, displayName }` | `400` malformed body, `401` wrong username or PIN |
| `GET /user` | | `200 { username, displayName, hasPin }` | `401` (multi-user mode, no valid token) |
| `POST /user` | `{ username, pin, displayName? }` | `201` with `Location: /user`, body `{ username, displayName }` | `400` invalid data, `409` username taken (ignoring case), or `default` has no PIN yet |
| `PUT /user` | `{ displayName?, pin? }` (at least one) | `204` | `400` invalid data, `401` (multi-user mode, no valid token) |

**Field rules:**

- `username`: 3 to 32 characters, letters, digits, `_` and `-`. Unique ignoring case, so `Lenny_Face` and `lenny_face` clash. It can't be changed.
- `pin`: a JSON **string** of 4 to 8 digits, so leading zeros count (`"012345"`). A JSON number gets `400`.
- `displayName`: 1 to 64 characters after trimming, with no control characters. Defaults to the username on sign-up. `default` starts as `Default User`.
- Unknown fields get `400`.

#### `/user/media`

Core user data is what the server filters and sorts on: a rating (0 to 5), a reaction (`like` or `dislike`), and the `views`, `chances` and `picks` counters, per user and media node. Media with no row counts as unrated, with no reaction and 0 for every counter.

The three counters measure different things. `views` counts every time any app shows the media. `chances` counts only the times it was shown in a way that let the user pick it, and `picks` counts the times they did. An app that offers a choice adds to `views` and `chances` together; an app that only displays media adds to `views` alone. The pick rate is `picks / chances`, which clients work out themselves. The server doesn't require `picks ≤ chances ≤ views`, since apps may send the increments separately. Every route needs a token in multi-user mode (see [`/collection`](#collection) for how tokens work).

| Endpoint | Body | Success | Errors |
| -------- | ---- | ------- | ------ |
| `GET /user/media/:mediaID` | | `200` one item | `400` bad ID, `401`, `404` no such media |
| `GET /user/media?ids=1,2,3` | | `200` array of items, in the order asked | `400` bad or unknown ID, more than 5,000 IDs, `401` |
| `PATCH /user/media` | a bare JSON array of `{ mediaID, rating?, reaction?, inc?: { views?, chances?, picks? } }` | `200` array of the updated items | `400` invalid entries, `401` |

Each item looks like this:

```json
{ "mediaID": 7, "rating": 4, "reaction": "like", "views": 13, "chances": 11, "picks": 3 }
```

**Field rules:**

- `rating`: a whole number from 0 to 5, or `null` to clear it. Omitting it leaves it unchanged.
- `reaction`: `like`, `dislike`, or `null` to clear it. Omitting it leaves it unchanged.
- `inc.views`, `inc.chances` and `inc.picks`: whole numbers from 1 to 10,000 per entry, added to the stored value. The counters can only change through `inc`.
- Each media ID can appear once per batch, and a batch can have at most 5,000 entries. Unknown keys give `400`.
- Every entry is checked before anything is written. If any entry is bad, nothing is saved, and the `400`'s `error` message ends with a JSON list of up to 20 bad entries as `{ index, mediaID, error }`. Media IDs must name an existing media node, mounted or not.

**Example:**

```
curl -X PATCH http://localhost:<port>/user/media \
  -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '[{"mediaID":7,"rating":4,"reaction":"like","inc":{"views":1}},{"mediaID":9,"reaction":null}]'
```

#### `/user/apps`

Apps are programs a user installs. An app stores its own data under its `appID` (see [`/apps/:appID`](#appsappid)), and the server doesn't interpret that data. Installing an app doesn't create any data. Uninstalling keeps the data unless it's purged.

App IDs are 1 to 32 characters of lowercase letters, digits and `-`. `core`, `user` and `order` are reserved, and an invalid or reserved ID gets `400`.

| Endpoint | Body | Success | Errors |
| -------- | ---- | ------- | ------ |
| `GET /user/apps` | | `200` array of installed apps, in order | `401` |
| `PUT /user/apps/:appID` | `{ enabled?, settings? }` | `201` with `Location: /user/apps/<appID>` and the app if new, `200` if updated | `400` invalid body or unknown field, `401`, `413` settings over 64 KiB |
| `PUT /user/apps/order` | `{ order: [appIDs] }` | `204` | `400` not exactly the user's installed apps (missing, extra or repeated), `401` |
| `DELETE /user/apps/:appID` | | `204` | `400` bad ID, `401`, `404` not installed |

A new app starts enabled, with empty settings, at the end of the list. `settings` must be a JSON object and is replaced whole on each `PUT`. `DELETE ...?purge=true` also deletes all of that user's data for the app, and returns `204` even if the app isn't installed.

Each installed app looks like this:

```json
{ "appID": "session", "enabled": true, "settings": { "timeLimit": [300, 600] },
  "createdAt": 1765400000000, "updatedAt": 1765400000000 }
```

**Example:**

```
curl -X PUT http://localhost:<port>/user/apps/session \
  -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"settings":{"timeLimit":[300,600]}}'
```

#### `/apps/:appID`

App data is stored per user, app and media node, and per user, app and document key. The server stores it as JSON and doesn't read it, except for the rules below. Every route needs a token in multi-user mode.

- **Media data:** one JSON object per media node. Each object is limited to 64 KiB. Its top-level keys can't start with `$` (kept for future operators) or be `__proto__`. The same rules apply to app settings.
- **Documents:** any JSON value, stored under a key. Each document is limited to 64 KiB. Keys are 1 to 128 characters of lowercase letters, digits, `_`, `.`, `/` and `-`, with no leading or trailing `/`, no empty segments, and no `.` or `..` segments.

| Endpoint | Body | Success | Errors |
| -------- | ---- | ------- | ------ |
| `GET /apps/:appID/media/:mediaID` | | `200` the app's object for that media, `{}` if none | `400` bad ID, `401` |
| `GET /apps/:appID/media?ids=1,2,3` | | `200 { "<mediaID>": {...} }`, with `{}` for IDs that have no data | `400` bad or unknown ID, more than 5,000 IDs, `ids` combined with `limit` or `after`, `401` |
| `GET /apps/:appID/media` | | `200 { items, next }`, in pages ordered by media ID | `400` bad `limit` or `after`, `401` |
| `PATCH /apps/:appID/media` | a bare JSON array of `{ mediaID, set?, inc? }` | `200 { "<mediaID>": {...} }` with the updated objects | `400` invalid entries, `401`, `413` an object over 64 KiB |
| `GET /apps/:appID/documents?prefix=` | | `200` array of `{ key, updatedAt }`, sorted by key | `400` bad prefix, `401` |
| `GET /apps/:appID/documents/*key` | | `200 { key, data, createdAt, updatedAt }` | `401`, `404` missing |
| `PUT /apps/:appID/documents/*key` | any JSON value, stored as `data` | `201` if new, `200` if updated, with the document | `400` bad key, `401`, `413` over 64 KiB |
| `DELETE /apps/:appID/documents/*key` | | `204` | `401`, `404` missing |

**Paging:** `GET /apps/:appID/media` without `ids` returns up to `limit` items (default 500, maximum 5,000), ordered by media ID. Pass the returned `next` as `after` to get the next page. `next` is `null` on the last page.

```json
{ "items": { "7": { "viewed": 3 }, "9": { "viewed": 1, "liked": 1 } }, "next": 9 }
```

**Batch writes:** `PATCH /apps/:appID/media` takes a bare JSON array of `{ mediaID, set?, inc? }`. `set` replaces the given top-level keys. `inc` adds to existing numeric values, and can be negative. The same key can't be in both `set` and `inc` in one entry. Batches have at most 5,000 entries and the same all-or-nothing rules as [`PATCH /user/media`](#usermedia). Each entry is applied in order inside one transaction.

**Example:**

```
curl -X PATCH http://localhost:<port>/apps/session/media \
  -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '[{"mediaID":7,"inc":{"viewed":1}},{"mediaID":9,"set":{"liked":true}}]'
```

#### `/search`

A saved search is a named query, owned by a user, that can be run again later. The route is singular, like `/collection`. Every route needs a token in multi-user mode. A search that belongs to someone else gets `404`, the same as one that doesn't exist.

The query is a JSON object. It takes the same filters as `GET /media` (`name`, `extension`, `isVideo`, `hash`, `tags`, `fileSource`, `domain`, `count`, `reaction`, `rating`, `picks`, `views`, `chances`) plus `sort`. `tags` is a JSON array, and every other value is a string. `include`, `apps` and `offset` aren't allowed in a saved query, because they're request options. A `count` saved before the 500 cap runs as 500. The query is normalized when it's saved, so `jpeg` becomes `jpg`, tag names are cleaned up, and an empty `tags` is dropped. `unknownTags` lists any tags in the query that no longer exist. It's worked out when the search is read, and isn't stored.

| Endpoint | Body | Success | Errors |
| -------- | ---- | ------- | ------ |
| `GET /search` | | `200` array of saved searches, in order | `401` |
| `GET /search/:id` | | `200` one saved search, with `unknownTags` | `400` bad ID, `401`, `404` |
| `POST /search` | `{ name, description?, query }` | `201` with `Location: /search/<id>`, body is the saved search | `400` invalid data or unknown field, `401`, `409` name already used |
| `PUT /search/:id` | `{ name?, description?, query? }` (at least one) | `200` the updated saved search | `400` invalid data or empty body, `401`, `404`, `409` name already used |
| `PUT /search/order` | `{ order: [ids] }` | `204` | `400` not exactly the user's search IDs, `401` |
| `DELETE /search/:id` | | `204` | `400` bad ID, `401`, `404` |
| `GET /search/:id/media` | optional `GET /media` query parameters, `offset` included | `200` `{ total, items }`, the same as `GET /media` | `400` bad parameter, `401`, `404` |

**Field rules:**

- `name`: 1 to 128 characters after trimming, with no control characters. Unique for the user, ignoring case.
- `description`: up to 2,000 characters. `null` or `""` clears it.
- `query`: see above. `PUT` replaces the whole query.

`GET /search/:id/media` runs the saved query with the request's own parameters added. A parameter on the request replaces the saved one with the same name, including `tags`. This lets you add `?include=user` or `?count=20` for one run without changing the saved search.

Each saved search looks like this:

```json
{ "id": 2, "name": "Favourite elves", "description": null,
  "query": { "tags": ["elf"], "reaction": "like", "sort": "picks" },
  "position": 0, "createdAt": 1765400000000, "updatedAt": 1765400000000, "unknownTags": [] }
```

**Example:**

```
curl -X POST http://localhost:<port>/search \
  -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"name":"Favourite elves","query":{"tags":["elf"],"reaction":"like","sort":"picks"}}'

curl "http://localhost:<port>/search/2/media?count=20&include=user" -H "Authorization: Bearer <token>"
```

#### `/rank`

Tag ranking learns which tags a user likes from which of two images they prefer. Each image is a team whose players are its tags, and the [OpenSkill](https://github.com/philihp/openskill.js) rating model (Plackett–Luce) updates an **affinity** for each tag after every answer. Affinities then give a **rank score** to any media item, including ones the user has never compared. The full design is in [specs/trueskill/claude-spec.md](specs/trueskill/claude-spec.md). Every route needs a token in multi-user mode, and all data is the caller's own.

- **Affinity:** a tag's learned value. Every tag starts at 0 (neutral): positive means the user tends to pick media with the tag, negative means they tend to pass on it. `sigma` is how uncertain it still is, and shrinks with each comparison.
- **Lower bound:** `affinity - 3 × sigma`. Orders tag lists, so a tag with one lucky win doesn't top them.
- **Rank score:** the mean affinity of a media item's tags, with tags that have no affinity yet counting as 0. `null` when none of its tags has one.
- **Comparisons** are the source of truth: affinities are rebuilt from them whenever a tag is merged or deleted, the exclusion list changes, or a comparison is undone. Tags on both images cancel out and don't change.
- **Exclusions** are tag names, or namespace prefixes ending in `:` (like `meta:`), that take no part in ranking.
- No `/rank` route changes `views`, `chances` or `picks`. The comparison app sends those through `PATCH /user/media`: one view and one chance for each image shown, and one pick for the winner.

| Endpoint | Body | Success | Errors |
| -------- | ---- | ------- | ------ |
| `GET /rank/matchup` | | `200` `{ left, right, winProbability }` | `400` bad parameter, `401`, `404` unknown `search`, `409` no pair to compare |
| `POST /rank/comparisons` | `{ left, right, result }` | `201` the stored comparison | `400` bad body or the same media twice, `401`, `404` unknown media |
| `GET /rank/comparisons` | | `200` array of comparisons, newest first | `400` bad `count`, `401` |
| `DELETE /rank/comparisons/latest` | | `200` the removed comparison | `401`, `404` nothing to undo |
| `GET /rank/tags` | | `200` array of `{ name, affinity, sigma, lowerBound, comparisons }` | `400` bad parameter, `401` |
| `GET /rank/exclusions` | | `200` `{ patterns }` | `401` |
| `PUT /rank/exclusions` | `{ patterns: [...] }` | `204` | `400` bad pattern or more than 200, `401` |
| `POST /rank/rebuild` | | `204` | `401` |
| `GET /rank/agreement` | | `200` `{ items, correlation, aboveModel, belowModel }` | `400` bad `count`, `401` |

**Parameters and fields:**

- `GET /rank/matchup` takes the `GET /media` filters to narrow the pool, or `search=<id>` for a saved search, with any other filters laid over it. `sort` and `count` are ignored. `include` and `apps` work as on `GET /media` for the two nodes. The pool is images (never videos) with at least 3 tags that aren't excluded. Pairs the user has already compared never come back, and items from the last 20 matchups are avoided while there are others. `winProbability` is the predicted chance that `left` wins.
- `result` is `left`, `right` or `draw`. A comparison is `{ id, left, right, result, createdAt }`, where `left` and `right` are media IDs.
- `GET /rank/comparisons?count=<n>`: default 50, at most 1,000.
- `GET /rank/tags?count=<n>&order=<order>&reverse=true`: `order` is `confident` (the default, by lower bound), `affinity` or `uncertain` (by sigma), each highest first. `reverse=true` flips it, so `order=affinity&reverse=true` lists the tags the user likes least. `count` defaults to 50, at most 1,000.
- Exclusion patterns are normalized like tag names. Renaming a tag rewrites patterns that name it; merging rewrites them to the surviving tag. Patterns for deleted tags stay in the list, and prefixes are never rewritten.
- `GET /rank/agreement?count=<n>` looks at the media the user has both rated and given a rank score. `correlation` is the Spearman correlation between the two (`null` with fewer than 10 items). `aboveModel` lists the media rated higher than their tags predict, `belowModel` lower, by the gap between their percentile ranks (`residual`, from -1 to 1). Up to `count` of each, default 10, at most 100.

Matchups and comparisons look like this:

```json
{ "left": { "id": 7, "...": "..." }, "right": { "id": 9, "...": "..." }, "winProbability": 0.62 }
{ "id": 12, "left": 7, "right": 9, "result": "left", "createdAt": 1765400000000 }
```

**Example:**

```
curl "http://localhost:<port>/rank/matchup?reaction=like,none&include=rank" -H "Authorization: Bearer <token>"

curl -X POST http://localhost:<port>/rank/comparisons \
  -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"left":7,"right":9,"result":"left"}'

curl "http://localhost:<port>/media?sort=rank&include=rank&count=20" -H "Authorization: Bearer <token>"
```

#### `/hydrus`

Links Mimi to a [Hydrus](https://hydrusnetwork.github.io/hydrus/) client through its [Client API](https://hydrusnetwork.github.io/hydrus/developer_api.html), and syncs tags, ratings and reactions for the media both sides have. It can also use files only Hydrus has (see [Loaned media](#loaned-media)). The design is in [specs/16-hydrus-integration/spec.md](specs/16-hydrus-integration/spec.md). Mimi works the same with no connection.

- **Linking is by hash.** A Media row is linked when Hydrus has a file with the same sha256 in a local file domain (not only in the trash). Media Hydrus doesn't have is never sent to it.
- **The linked user.** One Mimi user's `rating` and `reaction` sync with Hydrus. Tags are shared by every user, so they always sync. The linked user is the only one who can change the connection, list services, sync, or move and trash files in Hydrus; anyone logged in can read `GET /hydrus`, search Hydrus and buy files.
- **The record.** Mimi keeps what Hydrus looked like for each linked item at the last sync. Each sync compares Mimi now, Hydrus now and the record, and copies whatever changed on one side to the other. When both sides changed a rating, **Mimi wins**. The first sync of an item merges both sides and removes nothing.
- **Tags** sync in Hydrus's stored form (no siblings or parents). Tags added in Mimi go to `pushTagService`. A tag removed in Mimi is deleted from every synced Hydrus service that has it.
- **Syncs only run when asked**, in the background, one at a time. A dry run reports what a real sync would change and changes nothing.

**Setting up:**

1. In Hydrus, open `services > review services > client api` and add an access key with these permissions: *search for and fetch files*, *edit file tags* and *edit file ratings*. Add *import and delete files* to move files between domains and trash them from Mimi.
2. Connect: `PUT /hydrus` with `{ "accessKey": "<key>" }`. Everything else has a default: the URL `http://localhost:45869`, every local tag service, pushing to `my tags`, and the only 0–5 numerical rating service and the only like/dislike service, if there's exactly one of each. The caller becomes the linked user.
3. Preview: `POST /hydrus/sync` with `{ "dryRun": true }`, then read the report from `GET /hydrus/sync`.
4. Sync: `POST /hydrus/sync` with `{}`. Repeat whenever you want the two sides brought together.

| Endpoint | Body | Success | Errors |
| -------- | ---- | ------- | ------ |
| `GET /hydrus` | | `200` the connection and its `state` | `401`, `404` no connection |
| `PUT /hydrus` | `{ url?, accessKey?, userID?, tagServices?, pushTagService?, ratingService?, reactionService?, importDirectory?, mirrorDomains? }` | `201` created, `200` changed | `400` bad value, unknown service or refused key, `401`, `403` not the linked user, `409` a sync is running, `502` Hydrus can't be reached |
| `DELETE /hydrus` | | `204` | `401`, `403`, `404`, `409` |
| `GET /hydrus/services` | | `200` array of `{ key, name, type, typePretty, minStars?, maxStars?, allowsZero? }` | `401`, `403`, `404`, `502` |
| `POST /hydrus/sync` | `{ dryRun?, media? }` | `202` `{ status, report }` | `400` bad body, unknown media or missing permissions, `401`, `403`, `404`, `409` already running, `502` |
| `GET /hydrus/sync` | | `200` `{ status, report }` | `401`, `403`, `404` |
| `GET /hydrus/files` | query: `domain?`, `tags?`, `sort?`, `count?`, `offset?`, `include?`, `apps?` | `200` `{ total, missing, items }` | `400` bad query or not a local file domain, `401`, `404`, `409` a synced service or mirrored domain is gone, `502` |
| `GET /hydrus/files/:hash` | | `200`, or `206` for a `Range` | `404` not a loaned file, or no connection, `502` |
| `POST /hydrus/files/buy` | `{ media }`, up to 100 IDs | `200` `{ results }` | `400` bad body or no import directory, `401`, `404`, `502` |
| `POST /hydrus/files/domains` | `{ media, add?, remove? }`, up to 500 IDs | `200` `{ results }` | `400` bad body, not a local file domain or missing permission, `401`, `403`, `404`, `502` |
| `POST /hydrus/files/trash` | `{ media, reason? }`, up to 500 IDs | `200` `{ results }` | `400` bad body or missing permission, `401`, `403`, `404`, `502` |

**Fields:**

- `GET /hydrus` and `PUT /hydrus` answer with the settings, `hasAccessKey: true` in place of the key, `state` (`connected`, `unreachable` or `unauthorized`), `hydrusVersion`, `apiVersion` and `missingPermissions`.
- `ratingService` must be a numerical service with 0 to 5 stars that allows zero; `reactionService` a like/dislike service. Either can be `null` to not sync it. Removing a service from `tagServices` forgets its part of the record, so adding it back later starts with a first sync for it.
- `media` in `POST /hydrus/sync` limits the sync to those media IDs.
- The report is `{ dryRun, state, startedAt, finishedAt, error?, totals, items, skippedTags, displayOnlyTags }`. `items` lists only media with a change, a conflict or a skip. `skippedTags` are Hydrus tags Mimi can't hold (such as ones starting with `-`). `displayOnlyTags` counts tags Hydrus shows only through parents, which this version doesn't sync. Only the last report is kept, until the server restarts.
- `GET /media/:id` includes `hydrus: { syncedAt }` for a linked item, or `null`.
- `mirrorDomains` is the local file domains whose files get loaned items (see [Mirroring](#mirroring)): an array of service keys, `null` (the default) for every local file domain, or `[]` for none. A sync fails with "update the connection" if one of them is gone from Hydrus.
- The report's `totals` include `created` (loaned items made for new files) and `pruned` (items removed, see below). A dry run counts both.
- `importDirectory` is the name of a directory in `directories.json`, where bought files go, or `null`. `missingPermissions` includes *import and delete files* when the key lacks it, though syncing doesn't need it.

##### Loaned media

Mimi can use files that **only Hydrus has**. The design is in [specs/18-hydrus-loaned-media/spec.md](specs/18-hydrus-loaned-media/spec.md) and [specs/19-hydrus-mirror/spec.md](specs/19-hydrus-mirror/spec.md). A *loaned* item is an ordinary media node whose file comes from Hydrus, so it can be rated, tagged, compared and added to collections like any other. With no connection, loaned items have no file (`fileSource: null`), drop out of `GET /media`, and come back when a connection is made.

###### Mirroring

- **A full sync makes the loaned items.** It lists the supported files in the `mirrorDomains` and makes a loaned item for each one Mimi has no item for, oldest import first. Its first sync copies the file's Hydrus tags and the linked user's rating and reaction into Mimi, and never writes to Hydrus. Hashes on the [deleted list](#deleting-media) are skipped. A sync limited to `media` makes none.
- **Every item Hydrus has**, local ones included, gets its Hydrus file domains and import time recorded at each sync. `GET /media?domain=` reads them, so it never asks Hydrus.
- **Pruning.** When a loaned item's file has left every mirrored domain (deleted in Hydrus, or moved out), the next sync removes the item, unless something keeps it. It's removed like a deleted item but **not** put on the deleted list, so if the file comes back, the next sync makes a new item. With `mirrorDomains: []` nothing is pruned. An item is only removed when Hydrus's own data about the file, read in the same sync, shows it outside the mirror: a failed or partial read removes nothing.
- **Kept items** are never pruned. An item is kept if it has a file on disk or was bought, any user data (a rating or reaction, including one copied from Hydrus, or a single view), a place in a collection, app data, or tags edited in Mimi with `PUT /media/:id`. Bulk changes through `/tags` don't keep an item. A kept item whose file Hydrus no longer has shows up in `GET /media/unmounted`.
- After a real sync, the background thumbnail job makes thumbnails for the loaned images (about 75 KB each).

###### Using loaned files

- **Search in Hydrus's terms.** `GET /hydrus/files` searches Hydrus and answers with the items Mimi already has for one page of the matches, in Hydrus's order. It makes no items and runs no sync. Use `GET /media` to browse; use this for Hydrus's `system:` predicates.
  - `domain`: a local file domain's service key, or `all` (the default): every local file domain, not the trash.
  - `tags`: a JSON-URL-encoded array of Hydrus search terms, sent as they are, `system:` predicates included. `[]` (the default) finds everything. Mimi adds a `system:filetype` term so only the file types it supports come back.
  - `sort`: `imported` (the default, newest first) or `random`. `count`: 1 to 500, default 100. `offset`: how many matches to skip, default 0.
  - `include` and `apps` as on `GET /media`.
  - The answer: `total` is Hydrus's number of matches; `missing` counts the page's files that have no item (outside the mirror, deleted in Mimi, or new since the last sync); `items` are the nodes.
- **Files and thumbnails.** A loaned node's `imageURL` is `/hydrus/files/<hash>`, which streams the file from Hydrus and passes `Range` through, so videos can seek. It serves only loaned files' hashes. `previewURL` is a thumbnail, made by the thumbnail job after a sync, or from Hydrus on its first request, and then served from disk.
- **Buying** copies a loaned file into the connection's `importDirectory` as `<hash>.<extension>`, checks its hash, and makes the item local, keeping its ID, tags, user data and collections. A bought item is never pruned. Each ID is answered with `bought`, `already local`, `not loaned` or `failed` (with a `reason`).
- **Domains** (`add`, `remove`: arrays of local file domain keys) works on items Hydrus has, loaned or local. A removal that would leave a file in no local file domain would send it to Hydrus's trash, so it's refused as `use trash`. Each ID is answered with `done`, `use trash`, `not in Hydrus` or `failed`.
- **Trash** sends loaned files to Hydrus's trash, then deletes those items in Mimi and puts their hashes on the [deleted list](#deleting-media), so a later sync doesn't mirror them again even if they're restored in Hydrus. Items with a file on disk are never trashed (`local`). `reason` goes to Hydrus, default `"Trashed from Mimi"`. Nothing is deleted permanently in Hydrus. Each ID is answered with `deleted`, `local`, `not loaned` or `failed`.
- `results` lists every ID given, in order, as `{ id, status, reason? }`.

**Example:**

```
curl -X PUT http://localhost:<port>/hydrus -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"accessKey":"<64 hex characters>"}'

curl -X POST http://localhost:<port>/hydrus/sync -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"dryRun":true}'

curl http://localhost:<port>/hydrus/sync -H "Authorization: Bearer <token>"

curl -X PUT http://localhost:<port>/hydrus -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"mirrorDomains":["<my files key>","<repository key>"]}'

curl "http://localhost:<port>/media?domain=<repository key>&fileSource=hydrus&sort=rank&count=200&include=user,rank" -H "Authorization: Bearer <token>"

curl "http://localhost:<port>/hydrus/files?tags=%5B%22system%3Aimport%20time%20%3C%201%20day%22%5D&count=50" -H "Authorization: Bearer <token>"

curl -X POST http://localhost:<port>/hydrus/files/buy -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"media":[12,15]}'
```

### Available Commands
``npm run build``

Deletes `/build`, compiles all Typescript (and `directories.json`) into `/build` with the same directory structure as the project root, then copies runtime assets (`views/`, `public/`) into it. The build fails without emitting anything if there are type errors.

``npm start``

Runs a fresh build (via `prestart`), then starts the server from `build/bin/www.js`.

``npm run clean``

Deletes the `/build` directory.

``npm test``

Runs the test suite with Mocha. Tests run against the source through `tsx`, so there's no need to build first. Set `TEST_LOGS=1` to see the app's console output, which is silenced during tests by default.

## Testing

Tests use [Mocha](https://mochajs.org/) as the runner, [Supertest](https://www.npmjs.com/package/supertest) for requests against the app, and `node:assert` for assertions. They never touch `./db/media.sqlite3` or the folders in `directories.json`: each suite gets a fresh in-memory database, and the app serves `test/fixtures/images/` at `/fixtures`.

- `test/unit/` for repository and service functions, called directly with a test database.
- `test/integration/` for HTTP requests against the app.
- Name test files `<module>.test.ts` after the module they cover.

Helpers in `test/helpers/index.ts`:

- `createTestDb()`: a fresh in-memory database with the current schema.
- `createTestApp({ directories, sync })`: the app on a fresh test database, serving the fixtures by default. Runs startup sync and waits for it unless `sync` is `false`. Returns `{ app, db }`.

Close the database from either helper with `db.close()` when the test or suite is done. `test/fixtures/README.md` lists what each fixture file covers.

The app is built by `createApp({ db, directories })` in `app.ts`, which has no side effects. `bin/www.ts` opens the real database and runs startup sync (`startup` in `service/startupService.ts`), so tests can build the app against anything.

## Planned Features

The features below are planned to be implemented. They are listed roughly in order of dependency and/or priority (features closer to the top should be implemented sooner to make less work for features towards the bottom). If we discover blockers, the list can be re-ordered.

| Planned Feature                                                         | Description                                                                                                                                                                                                                        | Implemented?  | Spec?                                       |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- | ------------------------------------------- |
| Local Media Loading                                                     | Load media from local sources.                                                                                                                                                                                                     | ✅            | -                                          |
| Persistence                                                             | Media nodes persist between server start/stop.                                                                                                                                                                                     | ✅            | [yes](specs/02-persistence/spec.md)        |
| Local Media Data                                                        | Determine `width` and `height` for local media and add it to the imports.                                                                                                                                                          | ✅            | [yes](specs/04-local-media-data/spec.md)   |
| Testing Framework                                                       | Add a testing framework to the project to make unit and/or integration tests more accessible and reliable.                                                                                                                         | ✅            | [yes](specs/05-testing-framework/spec.md)  |
| Convert to Typescript                                                   | Convert the last Javascript files (`app.js`, `bin/www`, `routes/`, `util/`) to Typescript with `import`/`export`.                                                                                                                  | ✅            | [yes](specs/05-convert-to-typescript/spec.md) |
| Media Endpoints                                                         | Make the existing `/media` route reliable: answer `503` until startup sync finishes and add endpoints that expose CRUD functions on media nodes via API request.                                                                   | ✅            | [yes](specs/06-media-route/spec.md)        |
| Identity/Perceptual Hashing Split                                       | Switches to SHA256 for all file identity hashing and moves perceptual hashing to background workers. Switches from `image-hash` decoding to `sharp` decoding.                                                                      | ✅            | [yes](specs/07-background-perceptual-hash/spec.md) |
| Hydrus Research                                                         | Review Hydrus's data model (tags, ratings, duplicate/alternate relationships, SHA-256 file hashes) so the features below are designed to sync with it later.                                                                       | ✅            | [yes](specs/08-hydrus-research/API/Hydrus%20API%20Research.md)  |
| Tags                                                                    | Add tags to media, and expose endpoints that allow for media to be searched by tags.                                                                                                                                               | ✅            | [yes](specs/09-tags/spec.md)               |
| Thumbnails                                                              | Generate WebP thumbnails with `sharp`, cached on disk by sha256 and served statically, with on-demand generation for misses and a background job to pre-generate them. `previewURL` points at the thumbnail.                       | ✅            | [yes](specs/10-thumbnails/spec.md)         |
| Near-match comparison                                                   | Find pairs of images whose hashes are _close_ but not equal, and let the user decide what each pair is.                                                                                                                            | ❌            | [yes](specs/near-match-duplicates/spec.md) |
| Remote Image Loading                                                    | Load media from an external API (i.e. boorus), choose what to add to the database (and save locally).                                                                                                                              | ❌            | -                                          |
| User profiles                                                           | Optional profile system to associate user data and collections with different users.                                                                                                                                               | ✅            | [yes](specs/11-user-profiles/spec.md)      |
| Collections                                                             | Add media to a collection that is saved to the database, then expose endpoints to manage that collection.                                                                                                                          | ✅            | [yes](specs/12-collections/spec.md)        |
| User Data                                                               | Set media as favorites, and collect usage data on media. Expose endpoints to allow for user data to be changed by API requests with the proper permissions.                                                                        | ✅            | [yes](specs/13-user-data/spec.md)          |
| Chances                                                                 | Add a `chances` counter (times media was shown where it could be picked) so pick rates aren't diluted by display-only views.                                                                                                       | ✅            | [yes](specs/14-chances/spec.md)            |
| Trueskill/OpenSkill                                                     | Add endpoints to support learning a user's tag preferences by showing them two media items and asking which one they prefer.                                                                                                       | ✅            | [yes](specs/trueskill/claude-spec.md)      |
| [Hydrus](https://hydrusnetwork.github.io/hydrus/index.html) Integration | Uses the [Hydrus Client API](https://hydrusnetwork.github.io/hydrus/developer_api.html) to sync Mimi-API's state with Hydrus and allow for changes to relevant user data to also affect Hydrus. Tags and ratings sync both ways, loaned media lets Mimi show, buy and trash files only Hydrus has, and the mirror brings chosen Hydrus file domains into `GET /media`. | ✅            | [yes](specs/16-hydrus-integration/spec.md), [yes](specs/18-hydrus-loaned-media/spec.md), [yes](specs/19-hydrus-mirror/spec.md) |
| Media Deletion                                                          | Delete media nodes and everything attached to them, with a blacklist of hashes so deleted files on disk stay hidden, and a way to list and restore them.                                                                          | ✅            | [yes](specs/17-media-deletion/spec.md)     |


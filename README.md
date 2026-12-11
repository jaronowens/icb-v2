## Overview

The Image Collection Backend (ICB) is a REST API that indexes image files and web-safe video files from local directories that are provided at runtime from `/directories.json`, and stores them in a Sqlite database along with relevant metadata. These images are then made available at various endpoints that allow for organization, filtering, and displaying the media in a front-end application.

This is a hobby project, and as such is currently intended to run locally, and be accessed by a front-end that also runs locally.

### Media
Images and videos that are loaded into the app are saved in the database as Media nodes. Media nodes will eventually be available from multiple sources, but currently only local media is supported.

Media nodes persist between server restarts, and images are linked to their relevant data based on an image hash. If a media node that was once available to the server is not available during startup, it unmounts from the list of active nodes, but its data is saved. If you ever re-link the same image, the relevant data should show back up, even if the location or filename changes.

Currently, duplicate images are automatically merged into the same Media node. This should work even if the image is compressed differently or resized, but it's not foolproof and some edge cases might slip through. A more robust system to sort out near-matches is planned as a future feature.

#### Loading Local Media
In order to use ICB, first load images that you want to be made available. On server start, the app checks `directories.json` for each `name`/`path` provided, and either creates or re-mounts the images to media nodes.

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
| `/media` | GET    | Returns the mounted media, filtered by optional query parameters (see below).                         |
| `/media` | *POST* | *this method doesn't actually exist, but if it did a short description of its function would go here* |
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


*Detailed usage descriptions of endpoints and their usage will go under the headers below as they are created.*
#### `/media`

`GET /media` returns the mounted media, one item per Media node, ordered by `id`. Every parameter given must match (they combine with AND). With no parameters, every mounted item is returned. Unknown or repeated parameters, and malformed values, get a `400` that names the parameter.

| Parameter   | Description |
| ----------- | ----------- |
| `name`      | Case-insensitive (ASCII letters only) substring of the file name. `%`, `_` and `\` are matched literally. |
| `extension` | One of the supported file types, case-insensitive. `jpg` and `jpeg` match each other. Unsupported types get `400`. |
| `is_video`  | `true` for videos, `false` for images. |
| `hash`      | A sha256 hash, as `sha256:<64 hex>` or just `<64 hex>`, case-insensitive. Returns an array. Gets `404` if no mounted media has that hash. |
| `tags`      | A JSON array, URL-encoded. Items are ANDed; an inner array is an OR group. A leading `-` negates a tag. `[]` applies no tag filter. Up to 100 terms. |
| `count`     | A positive integer: return at most this many items, lowest ids first. |

For example, the tags filter `["elf",["sfw","-nsfw"]]` (elf AND (sfw OR NOT nsfw)) is written in the URL as:

```
GET /media?tags=["elf",["sfw","-nsfw"]]        (decoded, for reading)
GET /media?tags=%5B%22elf%22%2C%5B%22sfw%22%2C%22-nsfw%22%5D%5D   (URL-encoded, what you send)
```

**Note:** `name`, `extension` and `is_video` only match each item's *representative* file: the lowest-id file with that image hash, whose fields `GET /media` returns. When identical files share one Media node (say `scene-a.png` and `scene-a-copy.png`), searching for the other file's name or extension won't find the item. Which file is the representative depends on the order files were first indexed, so this can differ between machines. Use `GET /media/:id` to see every file behind an item. An option to search across all of an item's files is planned.

#### `/tags`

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

**Note:** `DELETE /media` isn't implemented yet. When it is, deleting a media node must also remove it from every collection and clear any `coverMediaID` that points at it.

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

#### `/hydrus`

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
| User Data                                                               | Set media as favorites, and collect usage data on media. Expose endpoints to allow for user data to be changed by API requests with the proper permissions.                                                                        | ❌            | -                                          |
| [Hydrus](https://hydrusnetwork.github.io/hydrus/index.html) Integration | Uses the [Hydrus Client API]([https://hydrusnetwork.github.io/hydrus/](https://hydrusnetwork.github.io/hydrus/client_api.html)) to sync ICB's state with Hydrus and allow for changes to relevant user data to also affect Hydrus. | ❌            | -                                          |


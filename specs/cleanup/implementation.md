# Pre-alpha Cleanup: Implementation

Plan for [spec.md](spec.md). Ten steps in the spec's three parts. The parts touch many of the same files (schema,
sync, media service, fixtures), so the steps run **in order, one at a time**, and each ends with the full suite
passing (`npm test`). No subagents: there is nothing here that can run in parallel without conflicting.

## Decisions made while planning

| Question | Decision |
| --- | --- |
| `is_video` in the API | Renamed to `isVideo` everywhere: the column, `MediaNode` and file entries, the `GET /media` query parameter, and saved-search queries. It ships together with the bare `imageHash`, so clients adapt once. `is_video` stops being a known parameter. |
| How the request's base reaches the services | A middleware stores `${req.protocol}://${req.get('host')}` in an `AsyncLocalStorage`. One helper, `absoluteURL(path)`, turns a stored path into a URL. Outside a request (unit tests that call services directly, background jobs) it falls back to `http://localhost:${PORT ?? 3000}`. No service signature changes. |
| Where connection settings live | A new `configureConnection(db)` in `repository/schema.ts` sets `foreign_keys` (Part 1) and later WAL (Part 3). `startup` calls it before `migrate`, and so does `createTestDb`. |
| `ON DELETE` on the Local ↔ Media links | `SET NULL` on both, as the spec says. Every other foreign key keeps SQLite's default (`NO ACTION`): the services delete children first. |
| The dimension backfill in `syncDirectory` | Removed (`unmeasuredNodes`, `updateLocalNodeDimensions`). It existed for rows from before schema version 2 and for images whose header couldn't be read. After the reset neither can exist: an image with an unreadable header never gets a row. |
| The four Media steps of startup | Run together in one `withTransaction`, so a failure can't leave rows half-linked. |

## Part 1: Schema reset

### Step 1: One migration, connection settings, foreign keys

**`repository/schema.ts`**
- Replace migrations 1–10 with a single migration 1 that creates every table and index as migrations 1–10 leave
  them today, with these changes:
  - `Media`: no `mediaCollectionID` or `userDataID`. `sourceID INTEGER REFERENCES Local(id) ON DELETE SET NULL`.
    Keep `perceptualHash TEXT` (from migration 3).
  - `Local`: `isVideo BOOL` instead of `is_video`. `mediaID INTEGER REFERENCES Media(id) ON DELETE SET NULL`,
    nullable, no default. Has `width` and `height` (migration 2), no `previewURL`.
  - Indexes: everything migrations 1–10 create, including `idx_usermedia_user_chances`. Add `idx_local_mediaID` on
    `Local(mediaID)`: SQLite needs an index on the child column to check `ON DELETE` quickly, and
    `getLocalNodesForMedia` filters on it already.
  - Still inserts the `default` user and the `jwtSecret` setting.
- Keep the useful explanations from the old migrations' comments next to the tables they describe: why `Local.imageHash`
  isn't unique, what `TagAffinities` and `RankState` are, and so on. Drop the ones that describe migration history.
- `CURRENT_VERSION = 1`. The too-new error becomes: `Database schema version N predates the schema reset (specs/cleanup).
  Delete db/media.sqlite3 and restart to rebuild it.`
- Add `configureConnection(db)`: `PRAGMA foreign_keys = ON`, then reads it back and throws if it isn't `1` (an old
  SQLite build without foreign key support). Must run outside a transaction.
- Add `checkForeignKeys(db)`: runs `PRAGMA foreign_key_check` and throws, listing the first few violations, if it
  returns any rows.

**`service/startupService.ts`**: `configureConnection`, then `migrate`, then `checkForeignKeys`, before anything else.

**`repository/media.ts`**: drop `mediaCollectionID, userDataID` from the `INSERT`s in `populateMediaFromSource` and
`insertMedia`.

**`test/helpers/index.ts`**: `createTestDb` calls `configureConnection` before `migrate`.

**`test/unit/schema.test.ts`**: rewrite. Keep only:
- A fresh database reaches version 1 with every table, column and index (compare `sqlite_master` and
  `pragma_table_info` against an expected list), the default user and a `jwtSecret`.
- `migrate` on a version 1 database does nothing.
- A database at version 2–10 is refused with the delete message, and isn't changed.
- A failing migration rolls back and leaves `user_version` where it was (use `migrateTo` with a temporary bad
  migration, as the current test does).
- The `CHECK` constraints that existing tests cover (`UserMedia.rating`, `Comparisons` same-media) keep their tests.
- `configureConnection` turns on foreign keys, and an insert with a missing parent fails with `FOREIGN KEY constraint
  failed`.
- Deleting a `Local` row sets its Media row's `sourceID` to `NULL`. Deleting a `Media` row sets `Local.mediaID` to
  `NULL` (the app never deletes Media rows, but the schema promises it, so it gets a test).

**Foreign key fallout (most of this step's work).** Turning enforcement on will fail tests that insert rows pointing at
IDs that don't exist. Run the suite after the schema change and fix each failure by creating the parent rows (with
`insertTestMedia`, `insertTestUser` and `insertTagLink`), not by loosening the schema. Then check each service's
delete paths, because an order that worked without enforcement may not now:
- `removeTag` / `deleteTag`: `TagAffinities` rows for the tag must go before the `Tags` row (`beforeTagDeleted`
  should already do this; confirm). Merges (`moveTagLinks`, then deleting the old tag) likewise.
- Collections: `Collections_Media` before `Collections`.
- Anything that deletes per user (`deleteRankDataForUser`, apps, saved searches) runs before any `Users` delete. (No
  code deletes users today.)
- `deleteLocalNodes` and `deleteLocalNodesOutsideDirectories` rely on `SET NULL` for `Media.sourceID`; then
  `refreshMediaSources` and `synchronizeMedia` work as before.

### Step 2: Bare SHA-256 hashes, and removing the re-key

- `service/hashService.ts`: `computeFileHash` returns the bare hex digest. Remove `SHA256_PREFIX` and `isCurrentHash`.
  `sha256File` and `computeFileHash` are now the same thing; keep one (`computeFileHash`) and update callers.
- `service/localFileService.ts`: drop the `isCurrentHash` condition in `syncDirectory`.
- Delete `service/rekeyService.ts`, its import and call in `startupService.ts` (and the comment about it), and
  `test/unit/rekey.test.ts`.
- `util/queryParams.ts` `parseHash`: still accepts `sha256:<hex>` and `<hex>` in either case, returns bare lowercase
  hex. Update the error message to `hash must be 64 hex digits, optionally prefixed with sha256:`.
- `service/thumbnailSettings.ts` `previewURL`: a hash is used as-is. Replace the `startsWith('sha256:')` check with
  `/^[0-9a-f]{64}$/` so a malformed hash still falls back to `imageURL` instead of making a broken URL. Remove the
  `phash16` identity-hash test in `thumbnailSettings.test.ts` and replace it with one for a malformed hash.
- `service/thumbnailJob.ts`: remove `HASH_PREFIX` and the slicing.
- `routes/thumbnails.ts`: look up `getThumbnailSource(db, hex)`.
- `repository/media.ts` `getMediaNeedingThumbnail`: drop `AND Media.imageHash LIKE 'sha256:%'`.
- `test/helpers/index.ts`: `insertTestMedia` and `insertMountedTestMedia` use `randomBytes(32).toString('hex')`.
- Tests: about 15 assertions change from `/^sha256:[0-9a-f]{64}$/` to `/^[0-9a-f]{64}$/` and drop `.replace('sha256:', '')`.
  `queryParams.test.ts` keeps its cases for prefixed and uppercase input, now expecting bare hex out.
- `README.md`: the `hash` parameter and anywhere responses show `imageHash`.

### Step 3: `isVideo` and `NULL` for unlinked files

- `entity/localFileNode.ts`, `entity/mediaNode.ts`: `is_video` → `isVideo`.
- `repository/local.ts`, `repository/media.ts`: the column name in every `SELECT`, `INSERT` and filter.
  `insertLocalNodes` inserts `mediaID` `NULL`; `updateChangedLocalNodes` sets `mediaID = NULL`.
  `syncUnlinkedLocalNodes` filters `WHERE Local.mediaID IS NULL`. Update the comments that mention `-1`.
- `service/mediaService.ts`: `toMediaNode`, `unmountedNode` and the file entries return `isVideo`.
- `util/queryParams.ts`: the search parameter is `isVideo` (in `SEARCH_PARAMS`, the parser, its error message, and
  `serializeMediaSearch`). Saved searches store it under the new name.
- `routes/media.ts`: the doc comment.
- Tests: the 44 references, and any test that sends `is_video=`.
- `README.md`: the `GET /media` parameter table, the representative-file note, the saved search query list, and
  response examples.

### Step 4: URL paths in the database, absolute URLs per request

- New `util/requestURL.ts`:
  - `requestBase` middleware: runs the rest of the request inside `storage.run(base, next)`, where `base` is
    `` `${req.protocol}://${req.get('host')}` ``.
  - `absoluteURL(path: string | null): string | null`: `null` stays `null`; otherwise the stored base (or the
    fallback) plus the path.
  - Mounted first in `app.ts`, before every router and static handler.
- `service/localFileService.ts`: remove `BASE_URL`. `initializeLocalNode` takes the directory name and builds
  `imageURL` as `` `/${encodeURIComponent(directoryName)}/${encodeURIComponent(fileName)}` ``, so names with spaces or
  `#` give working URLs. (Today the file name is inserted unencoded. Check how `express.static` decodes it, and test
  with a fixture name that needs encoding if one exists; otherwise a unit test of `initializeLocalNode`.)
- `scanDirectory` and `addLocalFile` pass the directory name instead of a URL prefix.
- `service/thumbnailSettings.ts` `previewURL`: returns a path (`/thumbnails/...`) or the stored `imageURL` path. It no
  longer imports from `localFileService`.
- Turning paths into URLs happens in one place per response shape:
  - `service/mediaService.ts`: `toMediaNode` and the file entries in `getMediaDetail` wrap `imageURL` and `previewURL`
    in `absoluteURL`.
  - `service/collectionService.ts`: the cover and thumbnail URLs built at line ~261. `hasThumbnail` compares paths
    before they're made absolute, or compares the absolute values consistently; check it still works.
  - `routes/thumbnails.ts`: the redirect for an undecodable image uses `absoluteURL(row.imageURL)`.
- Everything that returns media to a client goes through these, including saved-search media (`searchMediaNodes`)
  and rank matchups (`getNodesWithIncludes`), so no other changes are needed. Grep for `imageURL` and `previewURL`
  at the end to confirm nothing builds a URL another way.
- Background jobs (`thumbnailJob`, `perceptualHashService`) read `Local.source`, not URLs: no change.
- Tests:
  - `media.test.ts`'s `THUMBNAIL_FORM` and `thumbnailSettings.test.ts` stop hard-coding `localhost:3000`.
    Integration tests check that URLs start with the host supertest used: read it from `res.request.url`.
  - New integration test: the same `GET /media` with `Host: 192.168.1.20:3000` returns URLs on that host, and the
    `imageURL` it returns is served (`GET` the path gives `200`).
  - New unit test: `absoluteURL` outside a request uses the fallback, and `PORT` changes it.
- `README.md`: note that URLs follow the host the request was sent to.

## Part 2: Sync accepts only valid files

### Step 5: Header checks before hashing, and lowercase extensions

**New `service/fileCheck.ts`** (replaces `readDimensions` in `dimensionService.ts`, which keeps
`measureLocalNodes` only if anything still needs it; otherwise the module is folded into this one):
- `inspectFile(source, extension)` resolves to one of:
  - `{ status: 'valid', width, height }`: an image whose header `image-size` parses with a non-zero size
    (orientation-corrected, as now), or a video whose magic bytes match (`width`/`height` `null`).
  - `{ status: 'invalid', reason }`: the file was read but isn't what its extension says.
  - `{ status: 'unreadable', reason }`: opening or reading failed (`EACCES`, `EBUSY`, `ENOENT`...).
- Video checks: `mp4` needs bytes 4–7 to be `ftyp`; `webm` needs bytes 0–3 to be `1A 45 DF A3`. Reads at most the
  same 512 KiB as now (a few bytes for videos).
- Never throws.

**`service/localFileService.ts`**
- `getFileExtension` lowercases. `name`, `source` and `imageURL` keep the real spelling.
- `supportedFileTypes`, `EXTENSION_ALIASES` and `getFileExtension` move to `util/fileTypes.ts` in Step 7. If moving
  them here is simpler, do it here, and Step 7 only moves `normalizeTag`.
- `syncDirectory`, for new and changed files: `inspectFile` first, then hash only the valid ones.
  - Valid: hashed and inserted or updated with their dimensions, as now.
  - Invalid and new: skipped. Invalid and changed: its source joins `missingSources`, so its row is deleted and its
    Media row is unmounted by the later steps. Both are logged as warnings with the reason.
  - Unreadable: new files skipped, changed files keep their old row (as a hash failure does today), retried next start.
  - Remove the `unmeasuredNodes` backfill and `updateLocalNodeDimensions` (see Decisions).
  - The summary line adds an `invalid` count.
- `isVideo` comes from the lowercased extension.

**`service/mediaService.ts` `addLocalFile`**: `inspectFile` after the `stat`, before hashing.
`invalid` → `400 Not a valid <extension> file: <path>`; `unreadable` → `400 Could not read file: <path>`. The
dimensions come from the inspection, so `measureLocalNodes` isn't called.

**`repository/media.ts`**: the `lower(Local.extension)` in the perceptual and thumbnail queries can become plain
`Local.extension`, since extensions are now stored in lowercase.

### Step 6: Fixtures and tests for Part 2

New fixtures, made once with a small script in the scratchpad (not committed) and described in
`test/fixtures/README.md`:
- `truncated.jpg`: a new small JPEG (not a copy of an existing fixture, so it gets its own Media row) cut off partway
  through its scan data. **Check before relying on it** that `image-size` reads its header and that `sharp` (with the
  options the perceptual-hash worker and thumbnail service use) refuses to decode it. If sharp decodes it with only a
  warning, corrupt the scan data instead of truncating it.
- `upper-case.JPG`: a new small JPEG with its own content. Its name must not equal another fixture's apart from case.
- `not-a-video.mp4`: a few lines of text.

Test changes:
- `not-an-image.png`: tests now expect no Local or Media row (`startupService.test.ts`, `media.test.ts`), and a
  `POST /media` for it returns `400` (`mediaPost.test.ts`). Remove it from `tags.ts` and `media.test.ts`'s expected
  dimensions.
- The tests that used `not-an-image.png` as the undecodable image switch to `truncated.jpg`:
  `perceptualHash.test.ts` (marked `none`), `thumbnailJob.test.ts` (not thumbnailed; attempted once before marking,
  skipped after), `thumbnailService.test.ts` (`decode` error), `thumbnails.test.ts` (redirect to the image),
  `mediaSearch.test.ts` (no thumbnail URL).
- Fixture Media rows change by one overall: `truncated.jpg` and `upper-case.JPG` add one each, and `not-an-image.png`
  no longer has one. Update the counts in `tags.test.ts`, `mediaSearch.test.ts` and any other test that counts fixture
  rows. Give both new fixtures the `claude` tag in `tags.ts`, as every other test fixture has.
- `upper-case.JPG`: synced with `extension: 'jpg'`, measured, gets a thumbnail URL, and matches `?extension=jpg`.
- `not-a-video.mp4`: no rows after sync; `POST /media` gives `400`.
- A sync test for a file that becomes invalid: copy a valid image into a temp directory, sync, overwrite it with text
  (new size and mtime), sync again. The Local row is gone, the Media row is unmounted, and a tag set before survives.
- A sync test for an unreadable changed file is hard to make portable; cover `inspectFile`'s `unreadable` result with a
  unit test on a missing path instead.
- `fileCheck` unit tests: each image type valid, EXIF rotation, text-as-png invalid, both video checks, missing file
  unreadable.

## Part 3: Small fixes

### Step 7: The import loop

- New `util/tags.ts` with `normalizeTag` (and any small helpers it uses) moved out of `service/tagService.ts`.
  `tagService` re-exports nothing; callers import from `util/tags.ts`.
- New `util/fileTypes.ts` with `supportedFileTypes`, `EXTENSION_ALIASES` and `getFileExtension` (if Step 5 didn't move
  them already). `localFileService`, `mediaService` and `queryParams` import from it.
- Check: `util/queryParams.ts` imports nothing from `service/`, and `npx madge --circular --extensions ts .` (run once
  with `npx`, not added as a dependency) reports no cycles involving these modules. Report any other cycles it finds in
  the summary rather than fixing them here.

### Step 8: Startup errors and startup transactions

- `repository/media.ts`: remove the `try`/`catch` in `populateMediaFromSource` and `syncUnlinkedLocalNodes`.
- `service/localFileService.ts` `syncDirectory`: the write block uses `withTransaction` instead of its own
  `BEGIN`/`COMMIT`/`ROLLBACK`.
- `service/startupService.ts`: the four Media steps (`populateMediaFromSource`, `syncUnlinkedLocalNodes`,
  `refreshMediaSources`, `synchronizeMedia`) run inside one `withTransaction`. `deleteLocalNodesOutsideDirectories`
  runs in its own. Directory read errors are still caught per directory as now.
- The migration runner keeps its own `BEGIN`: it runs before anything else can use the connection.
- Tests: `startupService.test.ts` gets a case where a Media step fails (for example, drop the `Media` table after
  migrating, or stub the step) and `startup()` rejects; and an integration case where `/status` then reports `failed`.
  A grep test or a check in the summary that no `BEGIN` remains outside `util/transaction.ts` and `schema.ts`.

### Step 9: WAL

- `configureConnection` also runs `PRAGMA journal_mode = WAL` and `PRAGMA synchronous = NORMAL`. In-memory databases
  (tests) answer `memory` for the journal mode; that's expected and not an error.
- Test: open a database file in a temp folder, call `configureConnection`, and check `journal_mode` is `wal` and
  `foreign_keys` is `1`.
- `db/` is already ignored by git, so the `-wal` and `-shm` files need nothing.

## Step 10: Wrap up

- Delete `db/media.sqlite3` (and its `-wal`/`-shm` if present), start the server against the real `directories.json`,
  and check: startup reaches `Database ready`, `/status` is `ready`, `PRAGMA foreign_key_check` is empty, a few
  `GET /media` URLs load from the browser, and thumbnails still come from the existing cache. **Ask before deleting
  the database**, since it holds whatever test data exists.
- Grep for leftovers: `sha256:` outside `parseHash` and its tests, `is_video`, `BASE_URL`, `rekey`, `isCurrentHash`,
  `mediaID = -1`, `localhost:3000`.
- `README.md`: the API changes in one place: `imageHash` is bare hex, `is_video` is now `isVideo`, URLs follow the
  request's host, invalid files are skipped and `POST /media` refuses them.
- Write `progress.md` as the work goes and `summary.md` at the end, per the usual workflow.

## Risks

- **Foreign key fallout is the unknown.** It's the only step whose size can't be read from the code in advance. If it
  turns out large, the fixes are still mechanical (create parent rows), so it costs time, not design.
- **`truncated.jpg` may decode.** libvips tolerates some truncation. Step 6 checks this before the tests rely on it.
- **`AsyncLocalStorage` and the `sqlite3` callbacks.** The context must survive the `await`s on database calls.
  Node propagates it through promises, and `sqlite` wraps every call in one, so it should hold. The Step 4 integration
  test with a custom `Host` header proves it end to end.
- **Fixture counts.** Adding and removing fixtures changes counts across several test files. Update them together,
  in Step 6, from the actual numbers rather than arithmetic.

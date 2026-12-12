# Pre-alpha Cleanup: Summary

Implemented [spec.md](spec.md) following [implementation.md](implementation.md), as a single agent (Claude Opus 5.5)
working through the steps in order. No `progress.md` this run, by request. Time and token counts weren't measured.

**Result:** 994 tests passing (977 before; the re-key and migration tests went, and new tests came in for the schema,
foreign keys, file checks, request URLs and startup failures). `npm run build` succeeds.

## What changed

### Part 1: Schema reset
- **One migration.** `repository/schema.ts` creates the whole schema as version 1. The leftover `Media.mediaCollectionID`
  and `Media.userDataID` are gone, `Local.is_video` is `Local.isVideo`, unlinked files have `mediaID` `NULL`, and
  `UserMedia.chances` now sits next to `views` and `picks`.
- **Pre-reset databases are refused.** Migration 1 stamps `PRAGMA application_id` (`ICB2`). A database with a
  `user_version` but no stamp is refused with a message to delete `db/media.sqlite3`. This goes a little beyond the plan,
  which only compared version numbers. That would have broken as soon as a real migration 2 existed: an old version-5
  database would then look like a valid new one.
- **Foreign keys are enforced.** `configureConnection()` turns them on for every connection, startup runs
  `PRAGMA foreign_key_check` after migrating, and `Local.mediaID` and `Media.sourceID` are declared with
  `ON DELETE SET NULL`, with a new index on `Local(mediaID)`.
- **Bare hashes.** `imageHash` is 64 lowercase hex characters everywhere. `?hash=` still accepts `sha256:<hex>`.
  `rekeyService`, `isCurrentHash`, `SHA256_PREFIX` and the old `phash16` identity-hash fallback are gone.
- **`isVideo` in the API.** Responses, the `GET /media` query parameter and saved-search queries use `isVideo`.
- **URLs per request.** `Local.imageURL` stores the path (`/<directory>/<file>`, now URL-encoded). `util/requestURL.ts`
  keeps each request's protocol and host in `AsyncLocalStorage`, and `absoluteURL()` builds the URLs in responses on that
  host. Outside a request it falls back to `http://localhost:<PORT>`. `BASE_URL` is gone.

### Part 2: Sync accepts only valid files
- **`service/fileCheck.ts`** checks a file before it's hashed: image headers through `image-size` (which also gives the
  dimensions, so `dimensionService.ts` is gone) and video signatures (`ftyp` for mp4, EBML for webm). A file is
  `valid`, `invalid` or `unreadable`.
- **Sync.** An invalid new file gets no rows. A changed file that has become invalid loses its Local row, and its Media
  row is unmounted with its tags kept. Unreadable files are tried again on the next start. The unused dimension backfill
  is gone.
- **`POST /media`** makes the same check and answers `400 Not a valid .<ext> file` for an invalid file.
- **Extensions** are compared and stored in lowercase, so `photo.JPG` syncs as a `jpg`. They now live in
  `util/fileTypes.ts`.
- **Fixtures.** New: `truncated.jpg` (valid header, undecodable body; it took over `not-an-image.png`'s role as the
  image that can't be decoded), `upper-case.JPG` and `not-a-video.mp4`. `not-an-image.png` is now the example of a file
  that gets no rows.

### Part 3: Small fixes
- **Import loop.** `normalizeTag` moved to `util/tags.ts`, so `util/queryParams.ts` imports nothing from `service/`.
- **Startup errors stop startup.** `populateMediaFromSource` and `syncUnlinkedLocalNodes` no longer catch their errors.
  The per-directory `catch` in `startup` is also gone: it would have swallowed database errors too, and a directory
  that can't be read is already skipped inside `syncDirectory`.
- **Startup transactions go through the queue.** `syncDirectory` uses `withTransaction`, and the four Media steps run
  in one transaction. The only `BEGIN` left outside `util/transaction.ts` is the migration runner's.
- **WAL.** `configureConnection()` sets `journal_mode = WAL` and `synchronous = NORMAL`.

## Problems found and fixed along the way

- **Comparisons and deleted media.** Enforcing foreign keys on `Comparisons.leftMediaID` and `rightMediaID` broke the
  tag-ranking design, which keeps a comparison after its media is deleted so history isn't rewritten. Those two
  columns are now left without a foreign key, with a comment in the schema explaining why. Every other link is
  enforced.
- **Supertest ports.** Each `request(app)` call runs on a new port, so once URLs followed the request's host, the same
  media got a different URL in every response, and 27 tests failed. The test helpers now map supertest's
  `127.0.0.1:<port>` host to a fixed `icb.test` (`withStableHost` in `test/helpers/index.ts`). Tests that set their own
  `Host` keep it.
- **README.** It still said `POST /media` didn't exist, and that resized copies merge into one Media node, which
  stopped being true with sha256 identity. Both are fixed.

## Left for later

- **Two import cycles between services** remain, both found by `madge` and not part of the reported loop:
  `mediaService` → `tagService` → `savedSearchService` → `mediaService`, and the same loop entered through
  `collectionService`. `savedSearchService` needs `searchMediaNodes`, and `tagService` needs
  `renameTagInSavedSearches`. They're harmless while nothing runs at load time.
- **`test/integration/rank.test.ts:162`** fails `tsc` on the test project (`'patch'` isn't one of the allowed method
  names). This was already the case before this work; mocha runs it through tsx, which doesn't type-check.
- **A future media-delete feature** must remove a media's `Media_Tags`, `Collections_Media`, `UserMedia` and
  `AppMediaData` rows before the Media row. Foreign keys now refuse the delete otherwise. Comparisons stay.

## Database rebuild

With the user's go-ahead, `db/media.sqlite3` was deleted and rebuilt by starting the server against `directories.json`
(the hydrus export, 670 files):
- Startup: `670 new, 0 invalid`, 670 Media rows created, linked and mounted, `Database ready`.
- The database is at version 1 with the application id, in WAL mode, with every file linked. `PRAGMA foreign_key_check`
  finds nothing. Every extension is stored in lowercase (`jpg` 505, `png` 146, `gif` 18, `webp` 1).
- `GET /media` returns bare hashes and `isVideo`, and builds URLs on the request's host (a `Host: 192.168.1.20:3000`
  request got `http://192.168.1.20:3000/hydrus/...`). An image file and a thumbnail from the existing cache both load.
- The server was stopped partway through the first perceptual hash pass. The pass continues on the next start.
- `media.sqlite3.pre-sha256.bak` was left in place.

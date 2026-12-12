# Pre-alpha Cleanup

Loose ends from earlier specs, gathered before the end of pre-alpha. The review behind each item is in
[cleanup.md](cleanup.md). Mocha stays as the test runner.

## Why

Until specs 13–15, everything in the database could be rebuilt from the files on disk, so the schema grew through ten
migrations, a one-time re-key of identity hashes, and columns that couldn't be removed without rebuilding a table. From
here on the database holds data that can't be rebuilt (users, tags, ratings, comparisons), so this is the last cheap
moment to reset the schema to the shape it should have had, and to tighten the startup sync now that a silent failure
can lose real data.

The work comes in three parts that can ship separately, in this order.

## Part 1: Schema reset

### One migration

- Migrations 1–10 in `repository/schema.ts` become a single migration 1 that creates the current schema with the
  changes below. `CURRENT_VERSION` goes back to `1`.
- The migration framework stays as it is (`migrate`, `migrateTo`, one transaction per migration). From now on every
  migration must keep existing data.
- Migration 1 still creates the `default` user (no PIN) and the `jwtSecret` setting.
- A database whose `user_version` is higher than `CURRENT_VERSION` still stops startup, but the message says what to do:
  the database predates the schema reset and `db/media.sqlite3` must be deleted. (Every database from before this
  spec is at version 2–10, so all of them hit this.)
- The existing database is deleted and rebuilt by the next start. The thumbnail cache (`db/thumbnails`) is kept: it is
  keyed by the bare hex hash, which doesn't change.

### Schema changes

| Table | Change |
| --- | --- |
| `Media` | Drop `mediaCollectionID` and `userDataID` and their foreign keys. Nothing reads them, and they point the wrong way. |
| `Local` | `mediaID` is `NULL` when the file isn't linked to a Media row, instead of `-1`. |
| `Local` | `is_video` becomes `isVideo`, like every other column, and so does the API key (see [Decisions](#decisions)). |
| `Local` | `imageURL` holds the URL path (`/<directory>/<file>`), not an absolute URL. See [URLs](#urls). |
| `Media`, `Local` | `imageHash` holds the bare lowercase hex SHA-256 (64 characters), with no `sha256:` prefix. |

Every other table, column, constraint and index is created exactly as migrations 1–10 leave it today, apart from the
foreign key changes below.

### Foreign keys are enforced

The schema already declares foreign keys, but `PRAGMA foreign_keys` is off, so nothing checks them. From now on they
are enforced, as a safety net for the cleanup the services already do.

- `PRAGMA foreign_keys = ON` is set on every connection as soon as it opens, outside any transaction (SQLite ignores
  it inside one): the app's connection in `startup`, and the test helpers' connections.
- The services keep removing linked rows themselves, in the right order. No `ON DELETE CASCADE` is added: a service
  that forgets a link should fail loudly, not delete data quietly.
- The two links between `Local` and `Media` are declared, with `ON DELETE SET NULL`, because sync depends on them
  outliving the row they point at:
  - `Local.mediaID REFERENCES Media(id) ON DELETE SET NULL`
  - `Media.sourceID REFERENCES Local(id) ON DELETE SET NULL`: a deleted file's Media row keeps its tags and user
    data, and `refreshMediaSources` points it at another file or leaves it `NULL` (unmounted).
- After migrating, `startup` runs `PRAGMA foreign_key_check` and stops if it finds any violation.
- Tests that insert rows pointing at made-up IDs (for example `UserMedia` or `Comparisons` rows for media that doesn't
  exist) are changed to create the parent rows first. Tests that check a `404` for a missing ID still work: the
  service checks for the row before writing.

### Identity hashes without a prefix

- `hashService` returns the bare hex digest. `SHA256_PREFIX` and `isCurrentHash` are removed, along with the
  `isCurrentHash` check in `syncDirectory`.
- `imageHash` in API responses (`MediaNode` and file entries) is the bare hex digest. **This changes what clients
  see.**
- `?hash=` on `GET /media` (and in saved searches) still accepts `sha256:<hex>` as well as `<hex>`, in either case, and
  normalizes to bare lowercase hex.
- The thumbnail code (`thumbnailJob`, `thumbnailSettings`, `routes/thumbnails.ts`) and
  `getMediaNeedingThumbnail`'s `LIKE 'sha256:%'` work with bare hashes.
- Perceptual hashes keep their `phash16:` prefix and the `none` marker. The prefix records the bit count, so hashes
  made with different settings are never compared.

### Removed with the re-key

- `service/rekeyService.ts`, its call in `startupService`, and `test/unit/rekey.test.ts`.
- `previewURL`'s fallback for files whose identity hash is still a `phash` hash (`thumbnailSettings.ts`) and its test.
- Comments that describe a migration step that no longer exists.
- `test/unit/schema.test.ts` keeps only what still applies: a fresh database gets the full schema (every table,
  column and index) at version 1, a newer database is refused with the delete message, and a failing migration rolls
  back and leaves `user_version` unchanged.
- `goldenHashes.ts` stays: `perceptualHash.test.ts` uses it.

### URLs

`Local.imageURL` today is built from a hard-coded `http://localhost:3000`, so setting `PORT` gives wrong URLs, and
the URLs don't work from another device on the network.

- The database stores the path (`/<directory>/<file>`). `imageURL` and `previewURL` in responses are built from that
  path when the response is built, the same way `previewURL` already is.
- The base comes from each request: `req.protocol` and the `Host` header. A request to `http://192.168.1.20:3000`
  gets URLs on that address, so they work from any device that can reach the server. Express's `trust proxy` stays
  at its default; a proxy that rewrites the host is out of spec.
- `BASE_URL` in `localFileService.ts` is removed. Code that builds responses outside a request (if there is any) takes
  the base as an argument rather than reading a constant.
- The sync step that rewrites changed URLs (`updateLocalNodeURLs`) now only fires when a directory's name changes.

## Part 2: Sync accepts only valid files

### Invalid files get no rows

A file with a supported extension currently gets a Local row and a Media row even if it isn't an image, because its
identity is a SHA-256 of its bytes and nothing checks the contents until the background perceptual-hash job fails to
decode it.

- Sync checks each new or changed file's header **before** hashing it. The dimension read (`readDimensions`) moves ahead
  of hashing and is that check for images (`jpg`, `jpeg`, `png`, `webp`, `gif`). An image whose header can't be parsed
  is skipped with a warning: no Local row, no Media row, and no hash.
- Videos get a magic-bytes check: `mp4` must have `ftyp` at byte 4, and `webm` must start with the EBML header
  `1A 45 DF A3`. A video that fails is skipped the same way.
- A changed file that is now invalid loses its Local row, as if it had been deleted. If that was the last file for its
  Media row, the row is unmounted by the existing mount step, and its tags and user data are kept.
- An invalid file is checked again on every start. Only its header is read, so this costs little.
- A file that can't be read at all (permissions, a file in use) is skipped for this start and tried again on the next,
  as it is today. It is never treated as invalid.
- `POST /media` runs the same check and answers `400` for a file that fails it.
- A file whose header is valid but whose body is corrupt (a truncated JPEG, for example) still gets rows. Sync doesn't
  decode whole files, so this can't be caught there. The perceptual-hash job still marks it `none`, and the thumbnail
  job still skips it.

### Uppercase extensions

`getFileExtension` doesn't lowercase, so `photo.JPG` is skipped by sync and refused by `POST /media`.

- Extensions are compared and stored in lowercase. `name`, `source` and `imageURL` keep the file's real spelling.
- This applies everywhere an extension is read: the supported-type check, `isVideo`, dimensions, perceptual and
  thumbnail types, and the `?extension=` filter.

### Fixtures

- `not-an-image.png` stays as the example of an invalid file: tests now expect it to have no Local or Media row, and a
  `POST /media` for it returns `400`. It loses its entry in `tags.ts`, and the fixture README is updated.
- A new `truncated.jpg` (a valid JPEG header with its data cut off) takes over the old role of `not-an-image.png`: it
  gets a Media row and dimensions, its perceptual hash is `none`, and it gets no thumbnail.
- A new `upper-case.JPG` checks that an uppercase extension is synced and stored as `jpg`. (On a case-insensitive file
  system it must not have the same name as another fixture apart from case.)
- A new `not-a-video.mp4` (text with an `.mp4` extension) checks the video check.

## Part 3: Small fixes

- **Import loop.** `normalizeTag` moves out of `service/tagService.ts` into a module with no service imports (for
  example `util/tags.ts`). `supportedFileTypes` and `EXTENSION_ALIASES` move out of `service/localFileService.ts` the
  same way, so `util/queryParams.ts` imports nothing from `service/`.
- **Startup errors stop startup.** `populateMediaFromSource` and `syncUnlinkedLocalNodes` stop catching and logging
  their errors. A failure in any startup step rejects `startup()`, so the server reports `failed` on `/status` instead
  of `Database ready`. (A directory that can't be read is still skipped, as it is today.)
- **Startup transactions go through the queue.** `syncDirectory`, and any other startup step that opens a
  transaction, uses `withTransaction` instead of its own `BEGIN`/`COMMIT`. The readiness gate stays, but correctness no
  longer depends on every writing route being behind it.
- **WAL mode.** The connection is opened with `PRAGMA journal_mode = WAL` and `PRAGMA synchronous = NORMAL`, for crash
  safety and faster writes. The `-wal` and `-shm` files live in `db/`, which is already ignored by git.

## Out of spec

- Changing the test runner. Mocha with tsx stays.
- A second, read-only connection for GET requests. Reads on the shared connection can see another request's
  uncommitted writes. For a single-user local app the window is tiny; revisit only if it causes a problem.
- Decoding whole files during sync to catch corrupt bodies.
- Replacing the remaining express-generator leftovers (`debug ~2.6.9`, `http-errors ~1.6.3`, the pug views).

- A configured public URL (`PUBLIC_URL`) for running behind a proxy that rewrites the host.
- `ON DELETE CASCADE` on the links the services already clean up.

## Decisions

1. **Foreign keys are enforced** (`PRAGMA foreign_keys = ON`), with the services' own cleanup kept and no cascades.
   See [Foreign keys are enforced](#foreign-keys-are-enforced).
2. **The URL base comes from each request**, not from a configured value. See [URLs](#urls). It reaches the services
   through `AsyncLocalStorage`, so no service signature changes.
3. **`is_video` becomes `isVideo` in the API too**: in responses, the `GET /media` query parameter, and saved-search
   queries. It ships with the bare `imageHash`, so clients adapt once.

## Acceptance

- A fresh start creates a version 1 database with the full schema: no `mediaCollectionID` or `userDataID` on `Media`,
  `Local.isVideo`, `Local.mediaID` `NULL` when unlinked, and paths in `Local.imageURL`.
- Starting against a version 2–10 database fails with a message saying to delete `db/media.sqlite3`.
- `rekeyService.ts`, `rekey.test.ts`, `isCurrentHash` and `SHA256_PREFIX` are gone, and nothing refers to them.
- Every `imageHash` in the database and in responses is 64 lowercase hex characters. `?hash=` accepts the digest
  with or without `sha256:`, in either case. Thumbnails are made, cached and served under the bare hash.
- `imageURL` and `previewURL` in responses are absolute URLs on the host and port the request was sent to, and they
  follow a change of `PORT` without resyncing.
- `PRAGMA foreign_keys` reads `1` on the app's connection and on the test connections, and `PRAGMA foreign_key_check`
  finds nothing after startup or after the full test suite's fixtures are loaded.
- Inserting a row that points at a missing parent (for example a `UserMedia` row for a media ID that doesn't exist)
  fails with a foreign key error.
- Deleting a file from disk and restarting leaves its Media row with `sourceID` `NULL` (or another file's id) and its
  tags and user data intact.
- `not-an-image.png` and `not-a-video.mp4` get no Local or Media row on sync, and `POST /media` for either returns
  `400`. `truncated.jpg` gets a Media row and dimensions, perceptual hash `none`, and no thumbnail.
- A file that becomes invalid after it was synced loses its Local row, and its Media row is unmounted if it has no
  other file; its tags and user data survive.
- `upper-case.JPG` is synced, stored with extension `jpg`, measured and thumbnailed, and matches `?extension=jpg`.
- `util/queryParams.ts` imports nothing from `service/`, and `tagService` and `savedSearchService` no longer import
  each other in a loop.
- A failure in `populateMediaFromSource` or `syncUnlinkedLocalNodes` makes `startup()` reject and `/status` report
  `failed`.
- No code outside `util/transaction.ts` and the migration runner issues its own `BEGIN`.
- `PRAGMA journal_mode` reads `wal` on the app's connection.
- The full test suite passes.

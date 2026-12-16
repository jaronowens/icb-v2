# Implementation Plan: Hydrus loaned media

Implements `specs/18-hydrus-loaned-media/spec.md`. Migration 4 adds `HydrusFiles`. A new service owns everything
about loaned files: search, streaming, buying, and domain and trash actions. Existing code changes in six places:

- The Hydrus client gains search, file download, and the two file actions. Its metadata also returns file facts.
- The spec 16 sync is split so that search can run one batch inside its own transaction, and it keeps `HydrusFiles`
  up to date.
- Every place that builds a media node applies the file-source rule through one shared helper.
- The thumbnail service can make a thumbnail from bytes it fetches, not only from a path, and the `/thumbnails`
  fallback uses that for loaned rows.
- `purgeMediaRows` and the deletion snapshot know about `HydrusFiles`.
- `PUT /hydrus` gains `importDirectory`, and `GET /hydrus` lists the extra permission.

Things checked against the user's real Hydrus (693, API 96) while planning:

- `search_files` with `["system:everything"]` and no domain returned all 3,759 files in about 15 ms. An empty tag list
  returns nothing.
- `system:filetype = jpeg, png, webp, gif, animated gif, mp4, webm` left out exactly the 5 unsupported files.
- The `combined local file domains` service (type 21) covers every local domain without the trash.
- `/get_files/file` answers `Range` with `206`, `Content-Range` and `Accept-Ranges`. A file Hydrus doesn't have is a
  `404` with a JSON error.
- Metadata includes `mime`, `size`, `width` and `height`, even with `only_return_basic_information`.
- The testing key has permissions 3 and 13 only: search and fetch, and see local paths.

## Decisions

| Topic | Decision |
| --- | --- |
| Shape of the code | New `service/hydrusFilesService.ts` for search, streaming, buying, domains and trash. New `repository/hydrusFiles.ts` for the table. New `service/fileSource.ts` for the file-source rule. `hydrusService.ts` stays about the connection and the sync job. `mediaService.ts` stays about reading and adding media. |
| File types from Hydrus | Decided by `mime`, not by `ext`. A new `HYDRUS_MIME_TYPES` map in `util/fileTypes.ts`: `image/jpeg`→`jpg`, `image/png`→`png`, `image/webp`→`webp`, `image/gif`→`gif`, `video/mp4`→`mp4`, `video/webm`→`webm`. Anything else (including `image/apng`) is unsupported. `isVideo` comes from `isVideoType`. |
| Type filter in search | _Spec updated._ Every search adds `system:filetype = jpeg, png, webp, gif, animated gif, mp4, webm` (one constant, `HYDRUS_FILETYPE_TERM`). The `unsupported` count stays as a safety net. With `tags: []`, Mimi sends `["system:everything", <filter>]`. |
| Domain `all` | The `combined local file domains` service (type 21), found through `getServices`. Any other `domain` must be a type-2 service (`400` otherwise). `SERVICE_TYPES` gains `combinedLocalFileDomains: 21`. If a Hydrus has no type-21 service, the domain key is left out, and Hydrus's default is the same set. |
| Search sorts | `imported` is `file_sort_type=2`, `file_sort_asc=false`. `random` is `file_sort_type=4`. |
| Search: creating and syncing rows | _Differs from the spec_, which has row creation (step 3) and the first sync (step 4) as two transactions. Here they're one: no new row is ever committed without its tags. This needs the sync's batch split (next row). Metadata is read before the transaction, and nothing inside it calls Hydrus. |
| Splitting the sync batch | `runBatch` in `hydrusSync.ts` becomes two parts. 1. Read metadata (outside the transaction). 2. `syncBatchInTransaction(ctx, batch, metadata, report, { pullOnly })`, which is today's `work()`. `runBatch` keeps its behavior: it reads metadata, then calls the second part in `withTransaction` (or directly for a dry run). Search calls the second part inside its own transaction with `pullOnly: true`. Under `pullOnly`, a plan that would write to Hydrus throws, which rolls the search back. For a brand-new row this can't happen (Mimi has no tags, user data or record), and a test checks the guard. |
| Search and a running manual sync | Search uses the batch function directly, not the job, so it never gets the job's `409`. Its transaction queues behind the sync's batch transactions, as any write does. |
| `HydrusFiles` from the sync | `syncBatchInTransaction` updates the `HydrusFiles` row (facts, `inHydrus`, `seenAt`) of each item that already has one, linked or not. It doesn't make new rows: only search does. It writes nothing in a dry run, like the rest of the sync. |
| `inHydrus` | The same test the sync's `isLinked` uses: Hydrus knows the file, and it's currently in at least one type-2 domain. `isLinked` moves to `hydrusClient.ts` (or a small helper) so both use one definition. |
| The file-source rule | `service/fileSource.ts` exports `resolveFile(row, hydrusActive)`. It returns `{ fileSource, name, extension, isVideo, width, height, source, imageURL, previewURL }`: from `Local` when `isMounted`, from `HydrusFiles` when `inHydrus = 1` and `hydrusActive`, otherwise all `null`. `hydrusActive` is `getHydrusConnection(db) !== null`, read once per request. Each repository query that feeds a node gains `LEFT JOIN HydrusFiles hf ON hf.mediaID = Media.id` with `hf.extension`, `hf.isVideo`, `hf.width`, `hf.height` and `hf.inHydrus`. `toMediaNode` and `unmountedNode` become one `toNode(row, hydrusActive)`. |
| Where the rule applies | `getMediaById` and `GET /media/:id`, `getMediaRowsByIds` (collections, rank matchups, search results), and `getMediaPreviewRowsByIds` (collection covers and summary thumbnails). `getMedia` (`GET /media`, saved searches, rank candidates) stays joined to `Local`, and its nodes get `fileSource: 'local'`. |
| `MediaNode.fileSource` | New field `'local' \| 'hydrus' \| null`, placed after `previewURL`. A loaned node has `name` `<hash>.<extension>`, `source: null`, `imageURL` `/hydrus/files/<hash>` (absolute, like other URLs), and `previewURL` from the existing `previewURL()` with that path. |
| `GET /media/unmounted` | Adds `AND NOT EXISTS (SELECT 1 FROM HydrusFiles WHERE mediaID = Media.id AND inHydrus = 1)`, whether or not a connection exists. |
| Loaned rows in `Media` | `type = 'Hydrus'`, `isMounted = 0`, `sourceID = NULL`. New `insertHydrusMedia(db, hash)`. `SOURCE_TABLES` stays `['Local']`: `populateMediaFromSource` is for startup only. |
| Streaming `GET /hydrus/files/:hash` | The client's new `getFile(hash, { range, signal })` returns Hydrus's `Response`. Its timeout covers only the wait for headers (`STATUS_TIMEOUT_MS`, 5 s), not the body, so a long video isn't cut off. The route copies the status (`200`, `206` or `416`) and `Content-Type`, `Content-Length`, `Content-Range` and `Accept-Ranges`, and sets `Cache-Control: public, max-age=31536000, immutable` (content is fixed by its hash). The body is piped with `Readable.fromWeb`. If the client disconnects, the upstream request is aborted. `HEAD` gets the headers and no body. A hash with no `HydrusFiles` row, a malformed hash, or no connection is `404`. An unreachable Hydrus, a timeout, or a Hydrus `404` (the file has left) is `502`. |
| Thumbnails for loaned rows | `ThumbnailService.ensure(hex, size, source, priority)` takes `source` as a path or a loader, `() => Promise<Buffer>`. A loader's failure becomes a `ThumbnailError` of kind `'read'`. `getThumbnailSource` returns `{ kind: 'local', source, extension, imageURL }` or `{ kind: 'hydrus', extension }`, using the same rule as nodes (local first, then `inHydrus = 1` with a connection). For Hydrus, the fallback answers `502` on a `'read'` error. On a `'decode'` error it redirects to `/hydrus/files/<hash>`, as it does to the local file (_spec clarified_: its "`502` and doesn't redirect" covers Hydrus being unreachable). The background job is unchanged: `getMediaNeedingThumbnail` already joins `Local`. |
| Buying | `buyMedia(db, client, directories, connection, ids)`. One ID at a time, because the list is short and the work is disk and Hydrus. Per ID: 1. Classify (`already local`, `not loaned`). 2. Download into the import directory as `.<hash>.<random>.mimi-download`. The extension isn't a supported type, so startup sync ignores it. sha256 is computed while the file is written, so it isn't read a second time. 3. On a hash mismatch, delete the temp file: `failed`. 4. Rename it to `<hash>.<extension>`. If that name already exists, keep the existing file and delete the temp file. 5. `addLocalFile(db, directories, finalPath)`. A `blacklisted` result is `failed: deleted while buying`. A file that turns out to belong to another row is `failed`. The temp file is removed in `finally`. Downloads have the same 5 s header timeout, plus a 30 s idle timeout on the body. After the loop, if anything was bought, the perceptual hash job is triggered, because a newly mounted row has no perceptual hash. |
| `importDirectory` | Optional key on the connection: a directory name from `app.locals.directories` (the valid ones), or `null`. `PUT /hydrus` checks it (`400` for an unknown name), so `saveConnection` gains `directories`. Buying checks it again, because `directories.json` can change between restarts. Missing or unset is a `400`. |
| Domain actions | Linked user only (`requireLinkedUser`). Needs the *import and delete files* permission (id 1), checked with one `verifyAccessKey` call (`400` if missing). `add` and `remove` must be type-2 domains (`400`). The flow: 1. Classify the rows (`not in Hydrus` if there's no `HydrusFiles` row with `inHydrus = 1`). 2. Read fresh metadata. 3. Work out each file's domains after the action: current domains, plus `add`, minus `remove`. If that's empty, the file is `use trash`. 4. Run `migrateFiles` for each `add` domain, then `deleteFiles` for each `remove` domain, each grouped over the files that need it. Adding first means a move between domains never passes through "no domain". A failed Hydrus call marks its files `failed`, and the rest go on. 5. Read the metadata again and update `HydrusFiles`. |
| Trash action | Linked user only, same permission. Only rows with no local file and `HydrusFiles.inHydrus = 1`: local rows are `local`, others `not loaned`. One `deleteFiles(hashes, <combined local file domains>, reason)` sends them to the trash. Then the metadata is read again: rows whose file is in no local domain go to `deleteMedia` (blacklist and thumbnails included). The rest are `failed: still in Hydrus`, and their `HydrusFiles` rows are updated. If the Hydrus call itself fails, every item is `failed` and nothing is deleted. |
| Bodies | `{ media: number[] }` bodies are checked by a general `parseMediaListBody(raw, { max, keys })` taken out of `parseDeleteBody`, which then uses it too. The maximum is 100 for buy and 500 for domains and trash. Extra keys are a `400`. `domains` also needs at least one of `add` or `remove`, each an array of service keys. `reason` is a string of up to 500 characters. |
| Permissions | `REQUIRED_PERMISSIONS` stays the list the sync needs (`startSync` checks only those). A new `ACTION_PERMISSIONS` has *import and delete files*. `GET /hydrus`'s `missingPermissions` lists both, so a key without it shows the gap. Search, streaming and buying need only *search for and fetch files*, which is already required. |
| Search query parsing | Allowed keys: `domain`, `tags`, `sort`, `count`, `include` and `apps`. `tags` is a JSON array of non-empty strings (at most 100). `count` is 1–500, default 100. Anything else is a `400`. Includes are parsed with `parseMediaSearch(..., { allowIncludes: true })`, as `getNodesWithIncludes` does, and the nodes are built through it. That means `include=rank` runs `ensureFresh` after the transaction, when the new tags are in place. |
| Metadata in chunks | Search and the file actions read metadata 100 hashes at a time, the sync's batch size, which keeps the GET URL a reasonable size. 500 at once worked against the real Hydrus, but there's no need to rely on that. |
| Blacklist checks in search | A bulk `getBlacklistedHashes(db, hashes)` in `repository/deletedMedia.ts`, run before the metadata read and again inside the transaction. |
| `DELETE /hydrus` | Unchanged apart from keeping `HydrusFiles` (it already doesn't touch it). |

### Schema (migration 4)

```sql
CREATE TABLE HydrusFiles (
    mediaID INTEGER PRIMARY KEY REFERENCES Media(id),
    extension TEXT NOT NULL,        -- one of Mimi's supported types, from Hydrus's mime type
    isVideo BOOL NOT NULL,
    width INTEGER,
    height INTEGER,
    size INTEGER NOT NULL,
    inHydrus BOOL NOT NULL,         -- in a Hydrus local file domain (not only the trash) when last read
    seenAt INTEGER NOT NULL         -- when Mimi last read this file's metadata
);
```

`CURRENT_VERSION` becomes 4. The primary key covers every lookup, so no other index is needed. `purgeMediaRows`
deletes the row before the Media row.

### Hydrus client additions

| Method | Hydrus call |
| --- | --- |
| `searchFiles({ tags, fileServiceKey?, sort })` → `string[]` | `GET /get_files/search_files` with `return_hashes=true`, `return_file_ids=false` |
| `getMetadata` (extended) | Same call. `HydrusFileMetadata` gains `mime`, `size`, `width` and `height` |
| `getFile(hash, { range?, signal? })` → `Response` | `GET /get_files/file?hash=`. Timeout on headers only |
| `migrateFiles(hashes, fileServiceKey)` | `POST /add_files/migrate_files` |
| `deleteFiles(hashes, fileServiceKey, reason)` | `POST /add_files/delete_files` |

Task 2 checks the parameter names for the two `POST` calls against the Hydrus API docs.

The fake Hydrus gains per-file `mime`, `size`, `width`, `height` and bytes (from the test fixtures). It also gets a
search that filters by domain, by plain tags in the storage tags, by `system:everything` and by the filetype term, and
sorts by an import order. Its `getFile` honors `Range`. `migrateFiles` adds a domain. `deleteFiles` takes the file out
of one domain, or out of all of them when given the combined key, and moves it to the trash when no local domain is
left, as Hydrus does.

## Files

| File | What |
| --- | --- |
| `repository/schema.ts` | Migration 4 |
| `repository/hydrusFiles.ts` | Upsert, update from metadata, get by media IDs and by hash, delete for media |
| `repository/hydrus.ts` | `importDirectory` on `HydrusConnection` |
| `repository/media.ts` | `LEFT JOIN HydrusFiles` in `getMediaById`, `getMediaRowsByIds`, `getMediaPreviewRowsByIds` and `getDeletionSnapshots` (snapshot name `COALESCE(Local.name, Media.imageHash \|\| '.' \|\| hf.extension)`); `getUnmountedMedia` filter; `getThumbnailSource` returns local or Hydrus; `insertHydrusMedia`; bulk `getMediaByHashes` |
| `repository/deletedMedia.ts` | `getBlacklistedHashes(db, hashes)` |
| `util/fileTypes.ts` | `HYDRUS_MIME_TYPES`, `HYDRUS_FILETYPE_TERM` |
| `service/hydrusClient.ts` | New calls, extended metadata, `combinedLocalFileDomains`, `isInLocalDomain`, the import-and-delete permission ID |
| `service/hydrusSync.ts` | Split `runBatch`; `pullOnly`; `HydrusFiles` updates |
| `service/hydrusService.ts` | `importDirectory` in `PUT /hydrus` and its view; `ACTION_PERMISSIONS` |
| `service/hydrusFilesService.ts` | Search, stream lookup, buy, domains, trash |
| `service/fileSource.ts` | `resolveFile(row, hydrusActive)` |
| `service/mediaService.ts` | `toNode` with the rule; `hydrusActive` passed through; `fileSource` on `GET /media` nodes |
| `service/collectionService.ts` | Covers and previews through `resolveFile` |
| `service/mediaDeletionService.ts` | `purgeMediaRows` deletes `HydrusFiles`; `parseMediaListBody` taken out of `parseDeleteBody` |
| `service/thumbnailService.ts` | `source` may be a loader |
| `routes/thumbnails.ts` | The Hydrus branch: loader, `502`, redirect on decode |
| `routes/hydrus.ts` | `GET /files`, `GET /files/:hash`, `POST /files/buy`, `POST /files/domains`, `POST /files/trash` |
| `entity/mediaNode.ts` | `fileSource` |
| `test/helpers/fakeHydrus.ts` | The fake additions above |
| `README.md` | `/hydrus` section: loaned media, search, files, buying, actions, `importDirectory`, the permission; `fileSource` on media nodes; `GET /media/unmounted` note. Endpoint table rows. Roadmap row |

## Tasks

Each task ends with its tests passing and the whole suite green.

1. **Schema and repository.** Migration 4, `repository/hydrusFiles.ts`, `insertHydrusMedia`, `getMediaByHashes`,
   `getBlacklistedHashes`, and `purgeMediaRows` deleting `HydrusFiles`. Tests:
   - Migrating from 3 to 4 keeps data, and `foreign_key_check` stays clean.
   - Upserting and updating a row round-trips.
   - Deleting a row with a `HydrusFiles` row removes it, and `purgeMediaRows` alone does too.
   - Startup's `synchronizeMedia` leaves a loaned row unmounted, with its `HydrusFiles` row.
2. **Hydrus client.** `searchFiles`, extended metadata, `getFile` with the headers-only timeout, `migrateFiles` and
   `deleteFiles`. Check the parameter names against the Hydrus API docs. Unit tests with a stubbed `fetch`, as
   `hydrusClient.test.ts` does:
   - Query strings and bodies are right.
   - `Range` is forwarded.
   - A slow body isn't cut off by the timeout, but slow headers are.
   - Errors map to the existing error classes.

   Extend the fake Hydrus to match.
3. **File-source rule.** `resolveFile`, the joins, `toNode`, `fileSource` on every node, the
   `GET /media/unmounted` filter, collection previews, and the deletion snapshot. Tests:
   - A row seeded as loaned reads as `hydrus` from `GET /media/:id`, collections and rank matchups, with the right
     URLs and `files: []`.
   - With no connection it reads as `null`.
   - A row with both a local file and a `HydrusFiles` row reads as `local`.
   - `GET /media` is unchanged apart from `fileSource: 'local'`.
   - `GET /media/unmounted` leaves out `inHydrus = 1` rows with or without a connection, and keeps `inHydrus = 0`
     rows.
   - Deleting a loaned row snapshots `<hash>.<extension>`.
4. **Sync split.** `syncBatchInTransaction` with `pullOnly`, and `HydrusFiles` updates in the sync. The existing
   `hydrusSync.test.ts` suite must pass unchanged. New tests:
   - A sync updates the facts and `inHydrus` of rows that have a `HydrusFiles` row and makes none for rows that
     don't.
   - A file trashed in Hydrus flips `inHydrus` to 0.
   - A dry run writes nothing to `HydrusFiles`.
   - `pullOnly` throws, and rolls back, when a plan would write to Hydrus.
5. **Search.** `GET /hydrus/files`. Integration tests with the fake:
   - New hashes get exactly one `Hydrus` row each, with tags and the linked user's rating from Hydrus, and nothing is
     written to Hydrus (no `addTags` or `setRating` calls).
   - Existing local and unmounted rows are reused, get a `HydrusFiles` row, and aren't synced.
   - A blacklisted hash gets no row and counts in `deleted`. That includes a hash blacklisted between the first check
     and the transaction (block the fake's `getMetadata`, delete, release).
   - An unsupported mime type that gets past the filter counts in `unsupported`.
   - The filetype term and `system:everything` are sent.
   - `domain`: `all`, a type-2 key, and a bad key (`400`).
   - `sort`, `count` bounds, unknown keys (`400`).
   - Results are in Hydrus's order. `include=user,rank` works, and `rankScore` reflects the new tags.
   - Two concurrent searches for the same hashes make one row each.
   - A search while a manual sync is blocked mid-batch succeeds without a `409`.
   - No connection is `404`. An unreachable Hydrus is `502`.
6. **Streaming and thumbnails.** `GET /hydrus/files/:hash`, the thumbnail loader and the fallback's Hydrus branch.
   Tests:
   - Streams bytes and `Content-Type`. `Range` gives `206`.
   - `HEAD` works.
   - An unknown hash, a malformed hash, or no connection is `404`.
   - An unreachable Hydrus, or a file Hydrus no longer has, is `502` within the timeout (a fake that never answers,
     with a short test timeout).
   - The first thumbnail request for a loaned image makes it from Hydrus, and a second is served from disk with
     Hydrus unreachable.
   - A decode failure redirects to `/hydrus/files/<hash>`. An unreachable Hydrus gives `502`.
   - Deleting a loaned row removes its thumbnail.
7. **Buying.** `importDirectory` in `PUT /hydrus`, and `POST /hydrus/files/buy`. Tests use a temporary directory as the
   import directory:
   - A bought file appears as `<hash>.<extension>` and the row is mounted, with the same ID, tags, user data and
     collection memberships. `fileSource` becomes `local`.
   - `already local` and `not loaned` are reported.
   - A hash mismatch (the fake serves different bytes) is `failed` and leaves no file.
   - A download that fails partway leaves no file and no temp file.
   - A blacklisted row deleted mid-buy is `failed`.
   - No `importDirectory`, or one no longer in `directories`, is `400`.
   - More than 100 IDs is `400`.
   - Startup sync after a buy sees an unchanged file.
   - The perceptual hash job is triggered.
8. **Domain and trash actions.** `POST /hydrus/files/domains` and `POST /hydrus/files/trash`, and the permission.
   Tests:
   - Add, remove and move between domains.
   - A removal from the last domain is `use trash`, with the file untouched, and other files in the request go
     ahead.
   - `not in Hydrus`.
   - `inHydrus` is updated afterwards.
   - Trash deletes only the rows Hydrus trashed (the fake leaves one in a domain) and blacklists them.
   - Local rows are `local` and untouched, including their files on disk.
   - A failed Hydrus call deletes nothing.
   - `reason` is passed, with its default.
   - `403` for another user in multi-user mode, and both work without a token in single-user mode.
   - A missing permission is `400`, and `GET /hydrus` lists it.
9. **Worked example.** An integration test that follows the spec's Discover example from end to end with the fake:
   search a `repository` domain, rate and collect, buy two, copy one into `my files`, trash the ignored ones, and run
   a manual sync that sends the new ratings to Hydrus. Then a later search skips the trashed hashes, even after the
   fake restores them from its trash.
10. **Live check against the real Hydrus.** Not committed. A script in the scratchpad that builds the app with
    `createApp`, as the integration tests do, on a throwaway database and a temporary import directory, with the real
    client. It uses `ACCESS_KEY` from `local-hydrus.env`, which has had *import and delete files* since 2026-12-14.
    The test files are in the user's `mimi-testing` domain, where anything is fair game. Write steps touch only files
    in that domain, and trash only files that are in no other local domain, since trashing takes a file out of every
    domain. Steps:
    - Search that domain, and check the counts and the filetype filter.
    - Stream a file, with and without `Range`. Get a thumbnail.
    - Buy one file into the temporary directory.
    - Copy a file into another domain, then remove it again.
    - Trash one set-aside file, and check it's in Hydrus's trash and blacklisted in the throwaway database.

    The user restores it from Hydrus's trash afterwards. Results go in `progress.md`.
11. **Docs.** README updates. Add "Implementation notes" to the spec listing where this plan differs from it or
    fills it in:
    - Search makes rows and syncs them in one transaction.
    - The filetype term (already in the spec).
    - A thumbnail that can't be decoded redirects to `/hydrus/files/<hash>`.
    - A dry-run sync doesn't touch `HydrusFiles`.
    - `Cache-Control` on streamed files.
    - The temp file name used while buying.

## Acceptance

The spec's acceptance list, plus:

- A search never commits a new row without the tags its first sync brought in.
- A long video streams past the 5-second header timeout without being cut off.
- A buy that fails at any step leaves nothing in the import directory.
- The existing spec 16 sync tests pass unchanged after the batch split.
- The live check (task 10) passes against the user's Hydrus.

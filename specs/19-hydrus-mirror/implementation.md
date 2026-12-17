# Implementation Plan: Hydrus mirror

Implements `specs/19-hydrus-mirror/spec.md`. Migration 5 adds `HydrusFileDomains`, `HydrusFiles.importedAt` and
`Media.tagsEditedAt`. Most of the work moves existing code rather than writing new code:

- The row-making half of `searchHydrusFiles` (`service/hydrusFilesService.ts`) moves into the sync, which also gains
  a listing step before its batches and a pruning step inside each batch.
- `getMedia` (`repository/media.ts`) swaps `Media.isMounted = 1` and `JOIN Local` for the file-source rule, which
  `getMediaRow` and `resolveFile` already implement. Its callers (`GET /media`, saved searches, the matchup pool) follow.
- `GET /media`, saved search runs and `GET /media/unmounted` answer `{ total, items }`.
- The thumbnail job learns to make thumbnails from Hydrus, using spec 18's loader.

Checked against the user's real Hydrus (693, API 96) while planning:

- `file_metadata`'s `file_services.current` is an object keyed by service key, and each entry has `time_imported` in
  **seconds**. The virtual services (type 15 `hydrus local file storage`, type 21 `combined local file domains`) appear
  in it too, so `importedAt` must only look at type-2 keys.
- Local file domains (type 2): `my files`, `repository`, `mimi-testing`, `model sets`, `success`. The user will mirror
  `my files` and `repository`. Files only in `model sets` or `success` won't be mirrored.

## Decisions

| Topic | Decision |
| --- | --- |
| `mirrorDomains` storage | _Decided while planning._ `HydrusConnection.mirrorDomains?: string[] \| null`. Missing or `null` means "every local file domain", worked out at each sync, so a new Hydrus domain is mirrored automatically. A list pins it. `PUT /hydrus` takes an array (every key must be a type-2 service, `400` otherwise) or `null` to go back to "all". `[]` is allowed. `GET /hydrus` shows the stored value (`null` for "all"). |
| A mirrored domain that's gone | _Decided while planning._ `checkServices` (`hydrusSync.ts`) also checks a pinned `mirrorDomains`: a key that's no longer a type-2 service fails the sync at the start with "update the connection", as a missing tag service does. Nothing is listed, synced or pruned. |
| Mirror off | `mirrorDomains: []`: no listing, no new rows and no pruning. The sync is spec 16's plus the `HydrusFiles` updates. |
| Listing (step 1) | For each mirrored key: `searchFiles({ tags: ['system:everything', HYDRUS_FILETYPE_TERM], fileServiceKey: key, sort: 'imported' })`, hashes lowercased, union taken. Order: one more search on the `combined local file domains` service with the same terms, reversed (oldest first), filtered to the union. Without a type-21 service, the union keeps the order it was built in. Blacklisted hashes (`getBlacklistedHashes`) and hashes that already have a row (`getMediaByHashes`) are dropped. Each search costs about 15 ms. |
| Step order | Step 2 (sync existing rows, with pruning), then step 3 (make new rows). `GET /status` progress counts both: `total` = existing rows + new hashes. A `media`-list sync does step 2 only. |
| Making rows (step 3) | New `createMirroredRows` in `hydrusSync.ts`, taken from `searchHydrusFiles` lines 137–180. For each batch of 100 new hashes, in order: read metadata outside the transaction; then in one `withTransaction`, check the blacklist again, skip any hash that has gained a row since step 1 (a buy or `POST /media`), skip a hash with no usable facts or not in a local domain, `insertHydrusMedia`, write `HydrusFiles` and its domains, and run `syncBatchInTransaction(..., { pullOnly: true })`. Hashes skipped here don't count as `created`. A dry run counts the step 1 list as `created` without reading metadata. |
| `HydrusFiles` from metadata | `refreshHydrusFiles` (update-only) is replaced by `recordHydrusFiles(db, rows, metadata, localDomains, seenAt)` in `repository/hydrusFiles.ts`. For each row: if Hydrus has it in a local domain and `fileFacts` works, upsert `HydrusFiles` (facts, `inHydrus = 1`, `seenAt`, `importedAt`) and replace its `HydrusFileDomains` rows with its current type-2 keys. Otherwise, if it has a `HydrusFiles` row, set `inHydrus = 0` and delete its domain rows. Local rows Hydrus has now get a `HydrusFiles` row as well (spec: "local rows included"). Used by the sync batch (not in a dry run) and by spec 18's `refreshFromMetadata` after domain actions. |
| `importedAt` | The client's `parseMetadata` gains `importTimes: Record<string, number>` (service key → `time_imported` seconds) from `file_services.current`. `recordHydrusFiles` stores the smallest time among the local (type-2) keys, × 1000, so it's in ms like `seenAt`. `null` if none. |
| Pruning | Inside each step-2 batch's transaction, **after** the batch's plans are applied, so any change Mimi still owed Hydrus (a bulk tag rename) has gone to Hydrus first. A row is pruned when the mirror is on, `Media.type = 'Hydrus'`, `isMounted = 0`, it isn't kept (one query: `EXISTS` on `UserMedia`, `Collections_Media` and `AppMediaData`, or `tagsEditedAt IS NOT NULL`; the `mediaID` indexes exist for all three), and the batch's metadata shows it outside every mirrored domain (unknown to Hydrus, or no mirrored key in `currentFileServices`). Removal is `purgeMediaRows(ids)`, so no blacklist. Thumbnails are removed after the commit with the thumbnail cache's `remove(hex)`. A dry run counts them only. Because the keep check is inside the transaction, a rating made while the batch waits keeps the row. |
| Thumbnails in the sync | `createHydrusSyncJob(db, { thumbnails?, onFinish? })`. `thumbnails` is for removing pruned rows' thumbnails. `onFinish` runs after a sync that isn't a dry run and didn't fail; `createApp` wires it to `thumbnailJob?.trigger()`. |
| Report | `HydrusSyncTotals` gains `created` and `pruned` (`api-types/hydrus.ts`). Neither adds per-item entries. |
| `GET /hydrus/files` | Search as now, then slice `[offset, offset + count)` (`offset` new, whole number, default 0). Look the page's hashes up with `getMediaByHashes`, and build nodes with `getNodesWithIncludes`, in Hydrus's order. No metadata read, no transaction, no sync. Answer `{ total, missing, items }`. `syncNewRowsInTransaction` stays, now called by `createMirroredRows` only. |
| `tagsEditedAt` | Set in `setMediaTags` (`tagService.ts`) when `setMediaTagsInTransaction` returns `true`, in the same transaction. Not in `setMediaTagsInTransaction` itself, which the sync uses, and not in `renameOrMergeTag` or `removeTag`. |
| Buying | `buyOne` sets `Media.type = 'Local'` after `addLocalFile` mounts the row (a new `setMediaType` in `repository/media.ts`), so a bought row is never pruned. |
| `getMedia` and the file-source rule | Takes `hydrusActive` (one `isHydrusActive` per request, as elsewhere). `LEFT JOIN Local ON Local.id = Media.sourceID LEFT JOIN HydrusFiles hf ON hf.mediaID = Media.id`, selecting `HYDRUS_FILE_COLUMNS` too, so `toNode(row, hydrusActive)` works unchanged. Base condition `(Media.isMounted = 1 OR (? AND hf.inHydrus = 1))` with `hydrusActive` bound. `name`, `extension` and `isVideo` use `CASE WHEN Media.isMounted = 1 THEN Local.x ELSE hf.x END`, and a loaned row's name is `Media.imageHash \|\| '.' \|\| hf.extension`. |
| `fileSource` filter | `local`: `Media.isMounted = 1`. `hydrus`: `Media.isMounted = 0 AND ? AND hf.inHydrus = 1`. Anything else is `400`. |
| `domain` filter | A comma list of service keys, each lowercase hex of 1 to 128 characters (`400` otherwise), ORed: `EXISTS (SELECT 1 FROM HydrusFileDomains d WHERE d.mediaID = Media.id AND d.serviceKey IN (…))`, ANDed with `hydrusActive`. `GET /media` never calls Hydrus, so an unknown key just matches nothing, and searching works with Hydrus offline. |
| `sort=newest` | `ORDER_BY.newest = 'Media.id DESC'`. |
| Paging | `count` stays in `MediaSearch` (saved searches keep it) and is now capped at 500 by `parseMediaSearch`. The default of 100 is applied in `searchMediaNodes`, not in `getMedia`, so the matchup pool still gets every match. `offset` is new and request-only (_decided while planning_): it's parsed alongside `include` and `apps`, so it's rejected when saving a search, as they are. `getMediaDetail` and `getNodesWithIncludes` keep accepting only `include` and `apps`. `getMedia` gains `OFFSET ?`. `total` comes from a second query, `countMedia(db, search, userID, hydrusActive)`, built from the same `FROM`/`WHERE` builder without the select columns, order or limit. |
| Saved searches | `runSearch` answers `{ total, items }`. A stored `count` above 500 (saved before the cap) is clamped to 500 in `savedQueryToRaw`, so old searches still run. Saving one above 500 is a `400`. |
| `hash` | `404` when no row with a file has it: `getMediaByHash`, then the same rule (mounted, or `inHydrus = 1` with `hydrusActive`). |
| `GET /media/unmounted` | Takes only `count` (default 100, max 500) and `offset`; anything else is `400`. `getUnmountedMedia` gains `LIMIT`/`OFFSET` and a count query. Answers `{ total, items }`. |
| Matchup pool | No code change beyond `getMedia`: `matchupPool` already passes `isVideo = false` and drops `count`, and `isVideo` now follows the rule. Its doc comment changes from "mounted images" to "images with a file". Showing a loaned image in a matchup adds a `chances` count, which keeps the row. |
| Thumbnail job | `getMediaNeedingThumbnail` also returns loaned images when a connection exists (not mounted, `hf.inHydrus = 1`, `hf.extension` in `THUMBNAIL_TYPES`), local rows first, each marked `kind: 'local'` with `source` or `kind: 'hydrus'`. `createThumbnailJob(db, thumbnails, { hydrusClientFactory })` builds the loader with spec 18's `hydrusThumbnailLoader`. `bin/www.ts` passes the real factory. A loaned image that fails to decode is added to an in-memory skip set, so the job doesn't download it again every pass until a restart (local images use the perceptual hash job's `unhashable` mark for this, and loaned rows have no perceptual hash). |
| Shared types | `api-types/media.ts` gains `MediaPage<T> { total: number, items: T[] }`. `GET /media` and saved search runs are `MediaPage<MediaNode>`, `GET /media/unmounted` is `MediaPage<UnmountedMediaNode>`. `api-types/hydrus.ts`: `mirrorDomains` on the connection view, `created` and `pruned` on the totals, and the new `GET /hydrus/files` answer. |
| Spec 18 rows already in a database | No migration step. The first full sync under this spec prunes the ones outside the mirrored domains that aren't kept, as the spec's edge cases say. Rows whose tags were edited before migration 5 have `tagsEditedAt = NULL`. |

### Schema (migration 5)

```sql
ALTER TABLE Media ADD COLUMN tagsEditedAt INTEGER;          -- ms; set by PUT /media/:id when the tags change
ALTER TABLE HydrusFiles ADD COLUMN importedAt INTEGER;      -- ms; earliest time_imported across local file domains

CREATE TABLE HydrusFileDomains (
    mediaID INTEGER NOT NULL REFERENCES Media(id),
    serviceKey TEXT NOT NULL,                               -- a Hydrus local file domain (type 2)
    PRIMARY KEY (mediaID, serviceKey)
);
CREATE INDEX idx_hydrusfiledomains_service ON HydrusFileDomains(serviceKey, mediaID);
```

`CURRENT_VERSION` becomes 5. `purgeMediaRows` deletes `HydrusFileDomains` rows before `HydrusFiles` and `Media`.

### Files

| File | What |
| --- | --- |
| `repository/schema.ts` | Migration 5 |
| `repository/hydrusFiles.ts` | `recordHydrusFiles` (replaces `refreshHydrusFiles`), domain rows, `importedAt`, delete domains for media |
| `repository/hydrus.ts` | `mirrorDomains` on `HydrusConnection` |
| `repository/media.ts` | `getMedia` and `countMedia` on the file-source rule with the new filters, `newest`, `OFFSET`; paged `getUnmountedMedia`; `getMediaNeedingThumbnail` with loaned images; `setMediaType`; `tagsEditedAt` write; keep-check query |
| `service/hydrusClient.ts` | `importTimes` in metadata |
| `service/hydrusService.ts` | `mirrorDomains` in `PUT /hydrus` and the view |
| `service/hydrusSync.ts` | Listing, `createMirroredRows`, pruning, `checkServices` for mirror domains, `created`/`pruned` totals |
| `service/hydrusSyncJob.ts` | `thumbnails` and `onFinish` options; the thumbnail removals after a batch commits |
| `service/hydrusFilesService.ts` | Read-only `searchHydrusFiles` with `offset`; `refreshFromMetadata` uses `recordHydrusFiles`; `buyOne` sets `type` |
| `service/mediaService.ts` | `searchMediaNodes` paged and on the rule; paged `getUnmountedMediaNodes`; `hash` 404 rule |
| `service/savedSearchService.ts` | Paged `runSearch`; `count` clamp in `savedQueryToRaw` |
| `service/tagService.ts` | `setMediaTags` sets `tagsEditedAt` |
| `service/rankService.ts` | Doc comment only |
| `service/thumbnailJob.ts` | Loaned images, loader, decode skip set |
| `util/queryParams.ts` | `fileSource`, `domain`, `offset`, `newest`, the `count` cap |
| `entity/mediaSearch.ts` | `fileSource`, `domains` on `MediaSearch`; `newest` on `MediaSort`; `offset` with the includes |
| `routes/media.ts`, `routes/search.ts`, `routes/hydrus.ts` | Doc comments and response shapes |
| `app.ts`, `bin/www.ts` | Sync job options; thumbnail job factory |
| `api-types/media.ts`, `api-types/hydrus.ts` | As in Decisions |
| `test/helpers/fakeHydrus.ts` | `importTimes` per file and domain (`addFile` takes `importedAt`), so listing order and `importedAt` can be tested |
| `README.md` | `/media`: response shape, new parameters, loaned rows. `/hydrus`: `mirrorDomains`, mirroring, pruning, kept rows, read-only search. Roadmap row |

## Tasks

Each task ends with its tests passing and the whole suite green.

1. **Schema and repositories.** Migration 5, `recordHydrusFiles`, domain rows, `importedAt`, `tagsEditedAt` in
   `setMediaTags`, `setMediaType`, `purgeMediaRows` deleting domain rows, and the client's `importTimes` (with the
   fake). Tests:
   - Migrating from 4 to 5 keeps data, and `foreign_key_check` stays clean.
   - `recordHydrusFiles` makes rows for local and loaned rows Hydrus has, replaces domains, stores the earliest
     type-2 import time in ms (ignoring types 15 and 21), and sets `inHydrus = 0` and clears domains for a file Hydrus
     no longer has.
   - `PUT /media/:id` sets `tagsEditedAt` only when the tags change. `setMediaTagsInTransaction`, `PUT /tags/:name`
     and `DELETE /tags/:name` never set it.
   - Deleting a row removes its domain rows.
2. **Connection.** `mirrorDomains` in `PUT /hydrus` and `GET /hydrus`, and `checkServices`. Tests: default `null`;
   a list of type-2 keys saves; a tag service key or an unknown key is `400`; `[]` saves; `null` resets; a pinned
   key that has gone from the fake fails the sync at the start, changing nothing.
3. **Sync: listing, new rows, pruning.** Move the row-making code into `createMirroredRows`, add the listing and
   pruning, the totals and progress, and the sync job options. The existing `hydrusSync` and spec 18 sync tests must
   still pass. New tests:
   - A full sync makes one row per supported hash in the mirrored domains, in import order (ids ascending with
     `importedAt`), each with Hydrus's tags and the linked user's rating, and calls neither `addTags` nor `setRating`
     for them.
   - Blacklisted hashes and hashes outside the mirrored domains get no row. `null` mirrors every domain.
   - A `media`-list sync makes no rows.
   - A dry run changes nothing and reports `created` and `pruned`.
   - Pruning: an unkept loaned row whose file left the mirrored domains is removed, with its thumbnail, and isn't
     blacklisted; it comes back as a new row when the fake puts it back. Each kind of keep (a view only, a rating, a
     collection, app data, `tagsEditedAt`, `type = 'Local'`, a local file) stops it. A row only in an unmirrored
     domain stays if kept, still `fileSource: 'hydrus'`. A row made from a local file whose file is gone is never
     pruned.
   - Nothing is pruned with `mirrorDomains: []`, or when the fake fails the batch's metadata read.
   - A rating written while a batch is blocked (block the fake's `getMetadata`) keeps the row.
   - A bulk tag rename reaches Hydrus before the row is pruned in the same sync.
   - A hash that gains a row between listing and step 3 (a `POST /media` while the fake is blocked) isn't made twice.
   - A row trashed from Mimi mid-sync doesn't fail the sync.
   - `onFinish` runs after a real sync and not after a dry run or a failure.
4. **`GET /hydrus/files` read-only.** Tests: makes no rows and calls no sync; returns existing rows in Hydrus's
   order; `missing` counts hashes without a row; `offset` slices; the old `deleted`/`unsupported` fields are gone. Rewrite
   `hydrusSearch.test.ts` and the search parts of `hydrusDiscover.test.ts` and `loanedMedia.test.ts`, which relied on
   search making rows (they can make rows with a sync instead).
5. **Search on the file-source rule.** `getMedia`, `countMedia`, the filters, paging and response shapes for
   `GET /media`, saved search runs and `GET /media/unmounted`, the `hash` rule and the `count` clamp. Update every
   existing test that reads `GET /media`, saved search runs or `GET /media/unmounted` as an array (about 20 files,
   `mediaSearch.test.ts` the largest). New tests:
   - Local and loaned rows come back together. With no connection, loaned rows don't.
   - `name`, `extension` and `isVideo` match a loaned row's `HydrusFiles` values, and its `<hash>.<extension>` name.
   - `fileSource=local|hydrus`, a bad value (`400`).
   - `domain` with one key, two keys, a local row Hydrus also has, a malformed key (`400`), and no connection
     (nothing).
   - `sort=newest`. `offset` with each sort. `total` with filters. `count` default 100, 500 allowed, 501 `400`.
   - `offset` is rejected when saving a search, accepted when running one. A stored `count` of 1000 runs as 500.
   - `hash` of a loaned row works; with no connection it's `404`.
   - A matchup can pick a loaned image, and records a chance for it.
   - `include=user,rank` and `apps` on loaned rows.
6. **Thumbnail job.** Loaned images, the loader, the decode skip set, the trigger after a sync. Tests: the job makes a
   loaned image's thumbnail from the fake; it skips videos, GIFs and rows with no connection; a decode failure isn't
   retried in the next pass; a real sync triggers the job.
7. **Worked example.** An integration test that follows the spec's example with the fake: mirror `my files` and
   `repository` (with a file in `mimi-testing` that must not appear), dry run, sync, browse with paging, a Discover
   query by `domain` and `fileSource` sorted by `rank`, rate, tag, collect, buy, trash, then delete files in the fake
   and sync again: unkept rows are pruned and the rated one shows up in `GET /media/unmounted`.
8. **Live check against the real Hydrus.** Not committed. A script in the scratchpad, as in spec 18: `createApp` on a
   throwaway database with an empty media directory and the real client, using `local-hydrus.env`. With no local
   rows, every row the sync makes is new, so it only reads from Hydrus. Steps:
   - Save the connection with `mirrorDomains: [<mimi-testing>]`. Dry run, then sync. Check `created` against a
     direct `search_files` count, and that `importedAt` and domains are filled.
   - `GET /media` pages, `domain`, `fileSource=hydrus`, `sort=newest`, `GET /hydrus/files` with `missing`.
   - Switch to `null` (every domain) and dry run only, to see `created` for the whole library and how long listing
     takes.
   - Switch to `my files` and `repository` and run a real sync, timing it (about 3,700 rows expected). Let the
     thumbnail job run for a minute and record its rate.
   - Pruning: change `mirrorDomains` back to `mimi-testing` only and sync. The `my files` rows that aren't in
     `mimi-testing` are pruned; nothing is written to Hydrus.

   Nothing in Hydrus is changed by any step. Results go in `progress.md`.
9. **Docs.** README updates. Add "Implementation notes" to the spec for anything this plan settles or changes:
   `mirrorDomains: null`, a missing domain failing the sync, `offset` being request-only, the `count` clamp for old
   saved searches, sync-then-prune within a batch, and the thumbnail skip set. Add a line at the top of
   `specs/ideas/unified-media-search.md` saying spec 19 replaced it.

## Risks

- **The response shape change touches many tests.** It's mechanical (`res.body` → `res.body.items`), but it's the
  bulk of task 5. Doing it in one pass with the code change keeps the suite green at the end of the task.
- **Pruning removes rows.** The guards are the per-row metadata check, the in-transaction keep check, the
  `type = 'Hydrus'` and `isMounted = 0` conditions, and the refusal to sync with a missing mirrored domain. The live
  check exercises it on a throwaway database only.
- **The first real sync on the live database.** With the default, it would mirror all five domains. The user plans to
  set `mirrorDomains` first, and the dry run shows the count either way.

## Acceptance

The spec's acceptance list, plus:

- A mirrored row is never committed without the tags its first sync brought in.
- A sync with a pinned mirrored domain that Hydrus no longer has fails before changing anything.
- `GET /media` never calls Hydrus.
- Saved searches with a stored `count` above 500 still run.
- The live check (task 8) passes against the user's Hydrus.

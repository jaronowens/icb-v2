# Implementation Plan: Media deletion

Implements `specs/17-media-deletion/spec.md`. Migration 3 adds the blacklist (`DeletedMedia`). A new media-deletion
service owns deleting, the blacklist and restoring. Existing code changes in four places:

- Startup and `POST /media` skip blacklisted hashes.
- The collections repository gains cleanup by media.
- The thumbnail service can remove a hash's thumbnails and refuse to remake them.
- `routes/media.ts` replaces its `501` stub.

Most of the cleanup already exists, written for this spec and called by nothing: `deleteUserDataForMedia` and
`onMediaDeleted`.

## Decisions

| Topic | Decision |
| --- | --- |
| Shape of the code | New `service/mediaDeletionService.ts` with `deleteMedia(db, thumbnails, ids)`, `listDeleted(db)` and `restoreHash(db, thumbnails, hash)`, plus `purgeMediaRows(db, ids)`, the cleanup without the blacklist that merges will use. New `repository/deletedMedia.ts` for the table. `mediaService.ts` is already large and stays about reading and adding media. |
| One transaction | `deleteMedia` runs everything in one `withTransaction`. `purgeMediaRows` and `deleteUserDataForMedia` run inside the caller's transaction and never open their own, because `withTransaction` calls queue rather than nest. |
| Order inside the transaction | 1. Look up which IDs exist (`getExistingMediaIDs`). 2. Read the snapshots: tags (`TAGS_COLUMN`) and the representative file's `name` and `extension` (`LEFT JOIN Local ON Local.id = Media.sourceID`), with the hash. 3. `purgeMediaRows`: `Collections_Media`, covers, `Media_Tags`, `deleteUserDataForMedia` for each ID, then the Media rows. 4. Insert the `DeletedMedia` rows. The blacklist insert comes after the purge only for readability: it's all one transaction. |
| Rank staleness | `deleteUserDataForMedia` calls `onMediaDeleted` per ID, which looks up comparing users per ID. For a 500-item delete that's 500 small indexed queries, which is fine. No batching unless the tests show it's slow. |
| Comparisons | Kept, as spec 15 intended. `Media.id` is `AUTOINCREMENT`, so a deleted ID is never reused, and an old comparison can never point at a new item. The replay already skips comparisons with no Media row (`rankService.ts:74`). |
| Collections | New `deleteCollectionLinksForMedia(db, ids)` and `clearCoversForMedia(db, ids)` in `repository/collections.ts`. They use the existing `idx_collections_media_mediaID` index. Positions in an affected collection are left with gaps. Ordering only needs `ORDER BY position`, and the next `PUT` renumbers them. Affected collections get `updatedAt = now`, because their contents changed. |
| Tags | `Media_Tags` rows for the IDs are deleted. Tags themselves are kept, as the spec says. Ranking needs no tag hook because `onMediaDeleted` already marks the right users stale. |
| Thumbnails: removing | `ThumbnailService` gains `remove(hex)`. It waits for any in-flight generation of that hash, then deletes `<aa>/<hex>-<size>.webp` for every size in `THUMBNAIL_SIZES`. A missing file is fine. `deleteMedia` calls it for each hash after the commit, and logs failures without failing the request. |
| Thumbnails: the race | _Differs from the spec_, which said "the thumbnail job checks the blacklist before writing". The job reads its whole list at the start of a pass, so a delete during a long pass would still leave a thumbnail behind. Instead, the thumbnail service keeps an in-memory set of removed hashes. `remove(hex)` adds to it, `ensure()` refuses those hashes with a new `ThumbnailError` kind `'removed'`, and `restore` calls `allow(hex)`. The job treats `'removed'` as a skip. The fallback turns it into a `404`, which it already does for a hash with no Media row. The set only needs to last until the next startup: after that the job's list and the fallback both come from the database, which has no row. No database access is added to the thumbnail service. |
| Blacklist at startup | `populateMediaFromSource` gains `AND imageHash NOT IN (SELECT imageHash FROM DeletedMedia)`. Nothing else in the startup transaction makes Media rows. `syncUnlinkedLocalNodes` only links to rows that exist, so blacklisted files stay unlinked without changes. |
| Blacklist in `POST /media` | Inside `addLocalFile`'s transaction, after inserting the `Local` row, a blacklisted hash returns `{ blacklisted: true, imageHash }` instead of making a Media row. The route throws the `409` **after** the transaction commits, so the `Local` row is kept: throwing inside `withTransaction` would roll it back. A second `POST` of the same file hits the "already registered" path. That path checks the blacklist too (a registered `Local` row with `mediaID = NULL`), so it also answers `409` rather than `200` with `id: null`. |
| Restore | One transaction: delete the `DeletedMedia` row (`404` if there wasn't one). If any `Local` rows have the hash, `insertMedia(hash, MIN(Local.id))`, link every `Local` row with that hash, and mount. After the commit, call `thumbnails.allow(hex)`, and trigger the perceptual hash job when a row was made, as `POST /media` does for a new image. |
| Snapshot `name` | `Local.name`, which is the file name with its extension (`blurry.jpg`). `NULL` when the row has no `sourceID`. `tags` is the `TAGS_COLUMN` JSON as is: sorted names. |
| Hash parameter | `/media/deleted/:hash` takes 64 hex characters, case-insensitive, stored and compared in lowercase. Anything else is a `400`. Like the `hash` filter on `GET /media`, an optional `sha256:` prefix is accepted. |
| Bulk body | `DELETE /media` takes JSON `{ "media": number[] }`. `express.json` already parses bodies on every method. It needs 1–500 positive integers. Duplicates are de-duplicated, any other key is a `400`, and so is a missing or empty list. `notFound` keeps the order the IDs were given in. |
| Route order | `GET /media/deleted` and `DELETE /media/deleted/:hash` are registered before `/:id`. `DELETE /media/deleted` with no hash falls through to `/:id` and gets the usual `400` for a non-numeric ID. |
| `GET /media/deleted` | Newest first (`deletedAt DESC, imageHash`). `files` comes from one query for all listed hashes: `Local` rows with that hash, `imageURL` made absolute as elsewhere. No paging: the list is expected to stay small, and paging can be added later. |
| Restore and the sync record | Nothing to do. `deleteUserDataForMedia` already removed `HydrusMedia` and `HydrusTags`, so a restored row has no record and gets a first sync next time, which brings Hydrus's tags back if the file is linked. That matches the spec: the snapshot isn't applied, but Hydrus is a separate source. |

### Schema (migration 3)

```sql
CREATE TABLE DeletedMedia (
    imageHash TEXT PRIMARY KEY,           -- lowercase hex sha256, as Media.imageHash
    deletedAt INTEGER NOT NULL,
    name TEXT,                            -- the representative file's name at deletion
    extension TEXT,
    tags TEXT NOT NULL DEFAULT '[]'       -- JSON array of tag names: a snapshot, separate from Tags
);
CREATE INDEX idx_deletedmedia_deletedAt ON DeletedMedia(deletedAt);
```

`CURRENT_VERSION` becomes 3. No foreign keys: the table outlives the rows it describes.

## Files

| File | What |
| --- | --- |
| `repository/schema.ts` | Migration 3 |
| `repository/deletedMedia.ts` | Insert, list, get and delete entries; `isBlacklisted(db, hash)` |
| `repository/media.ts` | Blacklist filter in `populateMediaFromSource`; `deleteMediaRows(db, ids)`; snapshot query; `deleteMediaTagsForMedia(db, ids)` (or in `repository/tags.ts`, next to `unlinkTag`) |
| `repository/collections.ts` | `deleteCollectionLinksForMedia`, `clearCoversForMedia`, touching `updatedAt` |
| `repository/local.ts` | `getLocalNodesByHash(db, hashes)` for restore and the deleted list; `linkLocalNodesByHash(db, hash, mediaID)` |
| `service/mediaDeletionService.ts` | `deleteMedia`, `purgeMediaRows`, `listDeleted`, `restoreHash`, and body and hash parsing |
| `service/mediaService.ts` | `addLocalFile` checks the blacklist and returns the marker |
| `service/thumbnailService.ts` | `remove(hex)`, `allow(hex)`, the removed set, the `'removed'` error kind |
| `service/thumbnailJob.ts`, `routes/thumbnails.ts` | Treat `'removed'` as a skip or a `404` |
| `routes/media.ts` | `DELETE /:id`, `DELETE /`, `GET /deleted`, `DELETE /deleted/:hash`; `POST /` answers `409` |
| `service/userMediaService.ts` | Comment on `deleteUserDataForMedia` updated: it's called now |
| `README.md` | `/media` section: deleting, the blacklist, restoring. Endpoint table rows. Replace the "`DELETE /media` isn't implemented yet" note under `/collection`. Roadmap row |

## Tasks

Each task ends with its tests passing and the whole suite green.

1. **Schema and repository.** Migration 3 and `repository/deletedMedia.ts`. Tests: migrating from 2 to 3 keeps data,
   and `PRAGMA foreign_key_check` stays clean. Round trip of an entry. `isBlacklisted` is case-sensitive to the
   stored lowercase, and callers lowercase first.
2. **Purge and delete.** The repository cleanup functions, `purgeMediaRows` and `deleteMedia` (without thumbnails
   yet). Unit tests against a seeded database, using the existing fixtures:
   - Every dependent table is emptied for the IDs and left alone for other media: `Collections_Media`,
     `coverMediaID`, `Media_Tags`, `UserMedia`, `AppMediaData`, `HydrusMedia`, `HydrusTags`.
   - `Local.mediaID` becomes `NULL`. Comparisons stay. Users with comparisons involving the items are marked stale.
   - The snapshot holds the name, extension and sorted tags, and `NULL` name and extension for an unmounted row.
   - `purgeMediaRows` alone writes no blacklist entry.
   - Unknown IDs are reported. The whole delete rolls back if any step throws (inject a failure).
   - `foreign_key_check` is clean afterwards.
3. **Thumbnails.** `remove`, `allow`, the removed set and the `'removed'` kind. The job and the fallback handle it.
   Tests:
   - `remove` deletes the file and waits for an in-flight generation of that hash (block the fake rename, call
     `remove`, release, and check no file is left).
   - `ensure` refuses a removed hash until `allow`.
   - The job skips a removed hash without counting a failure.
   - The fallback answers `404`.
4. **Blacklist at startup and in `POST /media`.** Tests:
   - Startup with a blacklisted file on disk indexes it in `Local` with `mediaID = NULL`, makes no Media row, and
     leaves it out of `GET /media`.
   - `POST /media` for a blacklisted file answers `409` with the hash and keeps the `Local` row. A second `POST`
     answers `409` too.
   - A duplicate file of a blacklisted hash is hidden as well.
5. **Restore.** `restoreHash` and `listDeleted`. Tests:
   - Restoring with files on disk makes one row linked to every file with the hash: mounted, with no tags and no
     user data.
   - Restoring with no files makes no row, and a file added later gets one, at startup or through `POST /media`.
   - `404` for a hash that isn't listed, and `400` for a malformed hash.
   - The thumbnail is allowed again, and the perceptual hash job is triggered.
6. **Routes.** `routes/media.ts`. Integration tests:
   - `DELETE /media/:id` answers `204`, then `404` the second time.
   - `DELETE /media` answers `200 { deleted, notFound }` and gives `400` for each malformed body (missing, empty,
     over 500, non-integers, extra keys).
   - `GET /media/deleted` isn't matched by `/:id` and returns the snapshot and the `files` on disk, with absolute
     URLs.
   - After a delete, the item is gone from `GET /media`, `GET /media/:id`, collections and `GET /tags/:name` counts,
     and the tag itself remains.
   - The thumbnail file is gone and its URL answers `404`.
   - Files on disk are untouched.
   - A multi-user test: any user's token can delete, and another user's ratings for the item are gone too.
7. **Worked examples.** An integration test that follows the spec's local-file example from end to end:
   delete, then restart (run `startup` again on the same database and directories), then list, then restore. The
   Discover example needs spec 18, so it's left for that spec's tests. A Hydrus check instead: deleting a linked item
   leaves the fake Hydrus untouched, and the next sync skips it.
8. **Docs.** README updates. Add "Implementation notes" to the spec listing where this plan differs from it: the
   in-memory removed set instead of a blacklist check in the job, `409` on the repeated `POST`, collections'
   `updatedAt`, and the accepted `sha256:` prefix.

## Acceptance

The spec's acceptance list, plus:

- A delete during a thumbnail pass leaves no thumbnail behind for that hash.
- A second `POST /media` of a blacklisted file answers `409`, not `200`.
- Collections that lost an item have a new `updatedAt`.

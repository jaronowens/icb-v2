*Drafted by Claude from the discussion while writing [spec 18](../18-hydrus-loaned-media/spec.md) (loaned media),
which was paused so this gap could be closed first. [Spec 06](../06-media-route/spec.md) stubbed `DELETE /media` as
`501` and said deleting needs a blacklist of hashes. Specs 10, 12, 13, 15 and 16 each left cleanup work for this one.
The questions raised while drafting, and their answers, are collected at the end.*

Mimi can't delete media. Media rows are only ever created, so anything Mimi has shown once stays forever, along with
its tags, user data and thumbnails. Spec 18 makes this a real problem: browsing Hydrus creates rows, and files the user
rejects in Discover would leave rows behind that nothing will use again. This spec adds deleting media, and a
**blacklist** of deleted hashes so a deleted item doesn't come back while its file is still on disk.

## Core model

**Media is what Mimi shows. Local is what's on disk. The blacklist sits between them.**

Startup already works in two steps (`service/startupService.ts`). First, `syncDirectory` indexes the files in each
mounted directory into `Local`. Then `populateMediaFromSource` makes a Media row for each new hash, and
`syncUnlinkedLocalNodes` links files to their rows. A `Local` row with no Media row is possible already: `Local.mediaID`
is `NULL` until it's linked.

**Deleting media means removing its Media row, and everything that hangs off it, and adding its hash to the
blacklist.** Creating Media rows skips blacklisted hashes. A deleted file that's still on disk keeps its `Local` row
with `mediaID = NULL`, which the existing `ON DELETE SET NULL` sets. Mimi still knows the file is there, but never
shows it.

- **Files on disk are never touched.** Mimi doesn't own the folders in `directories.json`. To get rid of the file
  itself, the user deletes it outside Mimi.
- **Deleting is permanent for Mimi's data.** Tags, user data, collection memberships, app data and the Hydrus record
  go with the row. That's the point: rows nobody will use again shouldn't hold data.
- **Restoring** takes a hash off the blacklist. If files with that hash are on disk, a new Media row is made for them
  straight away, as `POST /media` would make one, with no tags or user data.

## Data and schema

Migration 3 adds the blacklist:

```
DeletedMedia (imageHash, deletedAt, name, extension, tags)    PRIMARY KEY (imageHash)
             imageHash: TEXT NOT NULL                 -- lowercase hex sha256, as Media.imageHash
             deletedAt: INTEGER NOT NULL
             name:      TEXT NULL                     -- the representative file's name at deletion
             extension: TEXT NULL
             tags:      TEXT NOT NULL DEFAULT '[]'    -- JSON array of the tag names it had at deletion
```

The blacklist holds hashes, not media IDs, because the Media row is gone. A new row made after a restore gets a new
ID.

`name`, `extension` and `tags` are a **snapshot for identification only**, so the user can tell what an entry was
when no file with its hash is left on disk (unmounted rows, and later loaned files trashed in Hydrus). `name` and
`extension` are `NULL` for a row that had no file (an unmounted row, for example). Spec 18 fills them for loaned rows
from `HydrusFiles`, as its media nodes do. The tags are plain text in one JSON
column, as `Collections.tags` are. They're separate from the `Tags` table: not searchable, with no affinities, and not
brought back by a restore. No thumbnail or icon is kept.

Spec 18's loaned media will need its own migration (`HydrusFiles`). Whichever spec is built second takes the next
number.

## Deleting

One function, `deleteMedia(db, mediaIDs)`, does the whole job in one transaction:

1. Remove the rows from every collection (`Collections_Media`) and clear any `Collections.coverMediaID` that points at
   them (spec 12).
2. Snapshot each row's tag names, and its representative file's name and extension, for its blacklist entry (step 5).
   Then remove their tags (`Media_Tags`). The tags themselves stay, even if no media uses them any more. `GET /tags/:name`
   reports a count of 0, and deleting unused tags is up to the user.
3. Call `deleteUserDataForMedia` (`service/userMediaService.ts`) for each row. It already removes `UserMedia`,
   `AppMediaData` and the Hydrus record (`HydrusMedia`, `HydrusTags`), and calls `onMediaDeleted`, which marks tag
   rankings stale for users with comparisons involving the row.
4. **Keep comparisons.** Spec 15 made them outlive deleted media on purpose (`Comparisons` has no foreign key on its
   media columns), and the ranking replay skips them.
5. Add each row's hash to `DeletedMedia`, with the snapshot from step 2.
6. Delete the Media rows. `Local.mediaID` becomes `NULL` through `ON DELETE SET NULL`.

After the transaction commits, the rows' **thumbnails** are deleted from the thumbnail cache. This matters for more
than disk space: `express.static` serves thumbnails that exist without checking the database, so a deleted item's
thumbnail would otherwise stay viewable. A failure to delete a thumbnail is logged and doesn't fail the request.

The README's note on what `DELETE /media` must clean up (under `/collection`) is replaced by a pointer to
`deleteMedia`.

### Merges are not deletes

Merging near-match duplicates ([near-match-duplicates](../near-match-duplicates/spec.md)) will also remove Media rows.
A merge must **not** blacklist the hash it removes: that file is a duplicate, not something the user rejected. So steps
1–4 and 6 are a separate function that a merge can call without step 5. The merge itself is that spec's job.

## Where the blacklist applies

Every place that creates a Media row checks the blacklist:

- **Startup:** `populateMediaFromSource` skips blacklisted hashes. Their `Local` rows are still indexed and kept up to
  date, but stay unlinked.
- **`POST /media`** (`addLocalFile`): a file whose hash is blacklisted is still added to `Local`, so startup sync sees it
  as known. It gets no Media row, and the route answers `409` with the hash, so the caller knows why.
- **Later sources** (spec 18's Hydrus search) must skip blacklisted hashes too. This spec only states the rule.

Background jobs (perceptual hashes, thumbnails) only work on Media rows, so they skip deleted items without changes. A
job that read a row before it was deleted can still finish its write: a perceptual-hash `UPDATE` on a missing row
changes nothing, and a thumbnail made after the delete is the one leftover case (see Edge cases).

Hydrus isn't touched. Spec 16's sync only reads Media rows, so a deleted item drops out of syncing. Its tags and ratings
stay in Hydrus.

## Routes

All use `authenticate`. Any user `authenticate` accepts can delete and restore media, the same as editing tags, which
are shared too (question 1).

- `DELETE /media/:id`: deletes one item. Answers `204`, or `404` if there's no such row.
- `DELETE /media` with `{ "media": number[] }` (1–500 IDs): deletes several in one transaction. IDs with no row are
  skipped and listed. Answers `200 { "deleted": number[], "notFound": number[] }`, and `400` for a malformed body.
- `GET /media/deleted`: the blacklist, newest first. Each entry is
  `{ imageHash, deletedAt, name, extension, tags, files: [{ imageURL }] }`. `name`, `extension` and `tags` are the
  snapshot from deletion, and `files` are the files with that hash still on disk. Together they let the user see what
  an entry was before restoring it. Registered before `/:id`, as `/unmounted` is.
- `DELETE /media/deleted/:hash`: restores a hash and removes its blacklist entry, snapshot included. Answers
  `200 { "imageHash", "mediaID" }`, where `mediaID` is the new row, or `null` if no file with that hash is on disk (a
  row is then made when one appears). The new row starts with no tags: the snapshot isn't applied. `404` if the hash
  isn't on the blacklist.

Unmounted rows can be deleted like any other. Their hash still goes on the blacklist, so a file that comes back later
stays hidden.

## Edge cases

- **Duplicate files.** One Media row can have several `Local` files with the same hash. The blacklist hides them all,
  and a restore links them all to the new row.
- **A file added to disk after its hash was deleted** gets a `Local` row and no Media row, at startup or through
  `POST /media`.
- **A thumbnail made during a delete.** If the thumbnail job or a request was making a thumbnail when the row was
  deleted, the file can appear after the cleanup. The `/thumbnails` fallback already answers `404` for a hash with no
  Media row, so only an already-written file can leak. The thumbnail job checks the blacklist before writing, which
  closes most of the window. A periodic sweep of orphaned thumbnails (spec 10's "Out of scope") would close the rest.
- **Saved searches** store queries, not IDs, so they need no cleanup. A `hash=` search for a deleted item answers
  `404`, as for any hash with no mounted row.
- **App documents** (`AppDocuments`) are JSON the server doesn't read, so IDs inside them can go stale. That's the
  apps' concern, as before.
- **Deleting during a Hydrus sync.** The sync's batch is one transaction, so a delete waits for it or runs before it.
  A batch that read an ID that's gone by its next step finds no row and skips it.

## Worked example: Discover's "ignore" (with spec 18)

1. Discover shows a loaned file the user doesn't want, and the user ignores it.
2. Discover sends it to Hydrus's trash (spec 18's `POST /hydrus/files/trash`) and deletes it in Mimi
   (`DELETE /media/:id`). Spec 18 may combine the two into one call.
3. The Media row, its Hydrus tags and any views or chances Discover recorded are gone, and its hash is on the
   blacklist.
4. A later Hydrus search that finds the hash again (if the user restores it from Hydrus's trash) skips it, because it's
   blacklisted. No file with that hash is on disk, so `GET /media/deleted` identifies it by its snapshot: its name
   (`<hash>.<extension>` for a loaned row) and the tags it had from Hydrus. The user can restore it from there.

## Worked example: a local file

1. The user deletes item 42, `cats/blurry.jpg`, with `DELETE /media/42`. It leaves its collections and loses its tags
   and ratings. Its thumbnail is deleted.
2. The file is still in `cats`. On the next startup, sync indexes it and doesn't make a Media row, because its hash is
   blacklisted. It doesn't appear in `GET /media`.
3. `GET /media/deleted` lists its hash with `name: "blurry.jpg"`, its old tags (say `["cat", "blurry"]`) and
   `files: [{ imageURL: ".../cats/blurry.jpg" }]`.
4. The user changes their mind: `DELETE /media/deleted/<hash>` makes a new row, say 913, for the file, with no tags or
   ratings. The old tags were only a snapshot, so the user adds back any they want.

## Out of scope

- **Deleting files from disk.**
- **Deleting unused tags** automatically.
- **Merging near-match duplicates** (its own spec), except that this spec gives it a delete without blacklisting.
- **A sweep for orphaned thumbnails** (spec 10).
- **Adding a hash to the blacklist without a Media row**, for example to block a file before it's ever imported.
- **Keeping a thumbnail or icon of deleted items.** It would need a second thumbnail size, storage outside the
  publicly served thumbnail folder and its own route, and often there's no file left to make one from. The name and
  tag snapshot identifies entries instead.
- **Restoring the snapshot's tags** onto a restored row.

## Acceptance

- `DELETE /media/:id` and `DELETE /media` remove the rows and every row that depends on them (`Collections_Media`,
  covers, `Media_Tags`, `UserMedia`, `AppMediaData`, `HydrusMedia`, `HydrusTags`) in one transaction, keep
  comparisons, and blacklist the hashes. `PRAGMA foreign_key_check` stays clean.
- Users with comparisons involving a deleted item have their rankings rebuilt before the next read.
- A deleted item's thumbnails are removed from disk.
- A blacklisted file on disk gets a `Local` row and no Media row at startup, and `POST /media` answers `409` for it.
- Restoring a hash with files on disk makes one new Media row linked to all of them. Restoring one without files makes
  no row until a file appears.
- Deleting doesn't touch files on disk or anything in Hydrus.
- The delete-without-blacklist function used for merges has its own test.
- `GET /media/deleted` is reachable and not matched by `/:id`, and each entry has the name, extension and tags the
  item had when it was deleted.
- A restored row has no tags, whatever the snapshot held.

## Questions and answers

1. ~~**Who can delete media?**~~ **Answered:** any user `authenticate` accepts, the same as renaming or deleting a
   tag, which also changes shared data. Deleting removes **every** user's ratings, collection memberships and app data
   for the item. In single-user mode, the only mode in use today, the question doesn't come up. The bigger issue this
   raised, that media is shared between users at all, is noted in
   [users-and-domains.md](../ideas/users-and-domains.md) for a later rethink, not solved here.
2. ~~**Partial bulk deletes.**~~ **Answered:** as drafted. Unknown IDs are skipped and listed rather than failing the
   whole request, so retrying a request that partly ran before is harmless.
3. ~~**Should deleting keep the data for a while** (a trash in Mimi, like Hydrus's)?~~ **Answered:** no. The blacklist
   already makes hiding reversible, and keeping the data would bring back the leftover rows this spec exists to remove.
4. ~~**`POST /media` for a blacklisted file.**~~ **Answered:** `409`, as drafted, rather than quietly answering `200`
   with no ID. The caller asked to add a file, and should learn that it's hidden and why.

## Implementation notes

Built from [implementation.md](implementation.md). Where the build differs from this spec, or settles something it
left open:

- **The thumbnail race is closed in memory, not by a blacklist check in the job.** The thumbnail job reads its whole
  list at the start of a pass, so checking the blacklist "before writing" would still miss a delete during a long pass.
  Instead the thumbnail service keeps a set of removed hashes: deleting adds the hash, waits for any thumbnail of it
  being made, then deletes the files; `ensure` refuses a removed hash (a new `ThumbnailError` kind, `'removed'`), and a
  restore takes it off the set. The job counts a refused hash as skipped, not failed, and the `/thumbnails` fallback
  answers `404`. The set only has to last until the next restart, when the job and the fallback read the database,
  which has no row for the hash. So a delete during a thumbnail pass leaves nothing behind, and the edge case above is
  closed rather than narrowed.
- **A repeated `POST /media` of a blacklisted file answers `409` too**, not `200` with no ID. The first `POST` records
  the file in `Local`, so the second one takes the "already registered" path, which also checks the blacklist. The
  `409` body is `{ error, imageHash }`. It's sent after the transaction commits, so the `Local` row is kept.
- **Collections that lose an item get a new `updatedAt`**, because their contents changed. That includes those whose
  cover it was. Positions in them are left with gaps; ordering only needs `ORDER BY position`, and the next `PUT`
  renumbers them.
- **`DELETE /media/deleted/:hash` accepts a `sha256:` prefix and any case**, as the `hash` filter on `GET /media`
  does. Hashes are stored and compared in lowercase.
- **Order inside the transaction:** the snapshot is read first, then the purge (collections, covers, tags, user data,
  the Media rows), then the blacklist insert. It's all one transaction, so the order only matters for readability.
  `purgeMediaRows(db, ids)` in `service/mediaDeletionService.ts` is the delete without the blacklist, for merges.
- **Bulk bodies:** duplicate IDs in `DELETE /media` are dropped, and `deleted` and `notFound` keep the order the IDs
  were given in.
- **`DELETE /media/deleted`** with no hash falls through to `DELETE /media/:id` and gets its `400` for a non-numeric
  ID.
- **Restoring triggers the perceptual hash job** when it makes a row, as `POST /media` does for a new image.

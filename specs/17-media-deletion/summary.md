# Summary: Media deletion

Implements [spec.md](spec.md) following [implementation.md](implementation.md). Progress, times and token estimates are
in [progress.md](progress.md). All eight tasks are done by Claude Opus 5.5 in the main session, in about 19 minutes.
Tests went from 1,068 to 1,108 passing, with none failing, and `npm run build` is clean.

## What was built

- **Schema (migration 3):** `DeletedMedia`, the blacklist of deleted hashes, with a snapshot of each item's name,
  extension and tags.
- **Deleting** (`service/mediaDeletionService.ts`): `deleteMedia` runs in one transaction. It removes collection links
  and covers, tag links, every user's data, app data and the Hydrus record, keeps comparisons and marks their users
  stale, deletes the Media rows and blacklists their hashes. Thumbnails are deleted after the commit.
  `purgeMediaRows` is the same cleanup without the blacklist, ready for merging duplicates.
- **The blacklist applies** at startup (`populateMediaFromSource` skips blacklisted hashes) and in `POST /media`,
  which records the file in `Local` and answers `409 { error, imageHash }`, the second time too.
- **Thumbnails:** the thumbnail service can remove a hash's thumbnails and refuses to make them again until the hash is
  restored. The background job treats that as a skip, and the `/thumbnails` fallback as a `404`.
- **Restoring:** `DELETE /media/deleted/:hash` makes a new row for every file on disk with the hash, with no tags or
  user data, or `mediaID: null` if there are none.
- **Routes:** `DELETE /media/:id`, `DELETE /media` (1–500 IDs), `GET /media/deleted` and `DELETE /media/deleted/:hash`
  replace the `501` stub.
- **Docs:** README "Deleting media" section, endpoint rows, the collection note and a roadmap row. The spec now has
  "Implementation notes".

## Bugs found and fixed

No bugs were found in the code. Three tests failed on their first run, all because of mistakes in the tests' setup:

1. The `deleteMedia` unit tests expected every `Local` row to be linked to its Media row. The helper
   `insertMountedTestMedia` sets `Media.sourceID` but leaves `Local.mediaID` NULL, so the setup now links them as
   startup sync would.
2. A restore test assumed `scene-a.png` is the representative of the two identical scene files. `scene-a-copy.png` was
   indexed first, so it was the representative. The test now reads the representative from the database. The
   README already warns that this order can vary between machines.
3. A later test in the same suite counted restores, and failed only because the test in item 2 stopped before its
   restore ran.

## Where the build differs from the plan

- Migration 3 declares `imageHash TEXT NOT NULL PRIMARY KEY`. The plan's `TEXT PRIMARY KEY` would allow NULL, a
  long-standing SQLite quirk.
- A thumbnail that is queued, and not yet started, when its hash is removed is also refused when its turn comes, so it
  isn't decoded for nothing. The plan only asked `remove` to wait for it.
- Restore mounts an existing row for the hash, if one somehow exists, rather than failing. Nothing should make one.
- Adding to the blacklist replaces an existing entry for the same hash (`INSERT OR REPLACE`). This can't happen through
  the routes, because a blacklisted hash has no Media row to delete.

## Left as it was

- `npx tsc -p test/tsconfig.json` reports one type error in `test/integration/rank.test.ts` (line 162, `'patch'`).
  It was there before this work, and Mocha runs the tests without type-checking, so the suite isn't affected.
- Nothing is committed. Two unrelated changes that were already in the working tree (`util/fileTypes.ts` and
  `specs/ideas/hydrus-integration.md`) weren't touched.

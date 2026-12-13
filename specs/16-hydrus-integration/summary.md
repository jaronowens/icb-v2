# Summary: Linking to Hydrus

Implements [spec.md](spec.md) following [implementation.md](implementation.md). Progress, times and token estimates are
in [progress.md](progress.md). All ten tasks are done by Claude Opus 5.5 in the main session, in about 30 minutes.
Tests went from 994 to 1,068 passing, with none failing, and `npm run build` is clean.

## What was built

- **Schema (migration 2):** `HydrusMedia` and `HydrusTags`, the record of what Hydrus looked like for each linked item
  at its last sync. The connection is stored in `Settings` under `hydrus`.
- **Hydrus client** (`service/hydrusClient.ts`): `verifyAccessKey`, `getServices`, `getMetadata`, `addTags` and
  `setRating`, using Node's `fetch`, with timeouts and three error types (unreachable, refused key, other).
- **Planner** (`service/hydrusPlanner.ts`): the spec's tag table and rating rules as a pure function, including
  first-sync rules for each service and rating, skipped tags, and conflicts where Mimi wins.
- **Sync** (`service/hydrusSync.ts`, `service/hydrusSyncJob.ts`): batches of 100, each one transaction that
  covers the Hydrus calls too, so edits made during a sync wait rather than get lost. A failed Hydrus write rolls the
  batch back and stops the sync. The job reports progress in `/status` and keeps the last report.
- **Routes** (`/hydrus`): connection, services, sync and report, with the linked-user rule (`403` for anyone else).
  `GET /media/:id` gains `hydrus: { syncedAt } | null`.
- **Tag ranking fix:** changing a media item's tags (through `PUT /media/:id` or a sync) now marks affinities stale
  for the users with comparisons involving it. That gap existed before this spec, and the first sync would have hit it
  thousands of times.
- **Docs:** README `/hydrus` section with setup steps, endpoint table and roadmap row. The spec now has
  "Implementation notes".

## Bugs found and fixed

1. **Service keys from Hydrus 693 were read wrong** (`service/hydrusClient.ts`). This Hydrus sends `services_v2` as
   an *array* of services, each with its own `service_key`. The parser treated it as an object keyed by service key,
   so every service got the key `"0"`, `"1"` and so on, and no file domain ever matched. The tests didn't catch it
   because the fake Hydrus skips the parser. A dry run against the user's real Hydrus did: 0 of 670 media linked.
   After the fix, with a test that uses the real response shape, 670 of 670 link.
2. **Test bugs only, no code bugs:** one sync test's setup never caused the Hydrus rating write it meant to fail, and
   one route-test helper returned the whole `GET /hydrus/sync` body instead of its report. Both were fixed in the
   tests.

## What the first real sync will do

The dry run against the user's Hydrus used the read-only key and a copy of `db/media.sqlite3`, so neither the real
database nor Hydrus was changed. It reported:

- 670 media checked, 670 linked, in 271 ms.
- 8,341 tags to add to Mimi, 1 tag to add to Hydrus, nothing removed on either side.
- 770 rating and reaction values for Mimi to take from Hydrus, none to send to Hydrus, no conflicts.
- 1,739 display-only tags (from Hydrus parents), which this spec doesn't sync.

To run it for real, make a Hydrus access key with *search for and fetch files*, *edit file tags* and *edit file
ratings*, then follow the README's setup steps.

## Where the build differs from the plan

- `onMediaTagsChanged` runs for each changed item, not once per batch. It's simpler, and the effect is the same.
- Clearing the link when a user is deleted lives in `repository/hydrus.ts` (`unlinkHydrusUser`), not in the Hydrus
  service, to avoid an import cycle between the user-data and sync services.
- `PUT` and `DELETE /hydrus` answer `409` while a sync is running, so the settings can't change under a running sync.

## Left for later

- **Loaned media** (the next spec): browsing Hydrus file domains, passing files and thumbnails through Mimi, buying
  files, and moving files between domains. Then **Discover**.
- **Display tags** and how parent/child tags should affect tag affinity. The record and the report are ready for
  this (see the spec's "Paving the way for display tags").
- `came`, Hydrus view counts, one-way syncs and automatic syncs.
- An existing type error, unrelated to this work: `test/integration/rank.test.ts(162,24)` passes `"patch"` where the
  test's helper type allows only get, put, post and delete. It shows up with `tsc -p test/tsconfig.json`; the tests
  still run.

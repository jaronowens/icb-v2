# Summary: Hydrus mirror

Implements [spec.md](spec.md) following [implementation.md](implementation.md). All 9 tasks are done. A full sync now
makes loaned rows for the files in chosen Hydrus file domains and prunes the ones that leave. `GET /media` returns
local and loaned items together as one paged list, without calling Hydrus. `GET /hydrus/files` is now a read-only search
in Hydrus's own terms.

Built by Claude Opus 5.5 (`claude-opus-5-5`) in one session, with no subagents, in about 52 minutes of wall-clock time
(21:59–22:51 on 2026-12-16). The time per task is in [progress.md](progress.md). This session can't measure tokens, so
none are reported. Nothing is committed.

## Results

- **Tests:** 1,226 passing, none failing, up from 1,177. About 50 tests are new:
  - `test/unit/hydrusMirror.test.ts` (25): making rows, pruning, keeping rows, races, job hooks.
  - `test/integration/mediaMirrorSearch.test.ts` (12): paging, filters, `hash`, saved searches, matchups.
  - `test/integration/hydrusMirrorExample.test.ts` (1): the spec's worked example, end to end.
  - 3 thumbnail-job tests, plus tests for migration 5, `tagsEditedAt`, `mirrorDomains`, `fileSighting` and
    `recordHydrusFiles`.

  About 20 existing test files moved to the `{ total, items }` shape. Spec 18's search tests were rewritten for the
  read-only search, and tests that used to make rows with a search now make them with a sync (a new `syncHydrus`
  helper).
- **Type checks:** the app and the tests are both clean.
- **Live check against your Hydrus** (task 8): it used a throwaway database in the scratchpad, never the real `db/`.
  Every Hydrus write method was replaced with one that throws, and none were called.

## What changed

| Area | Files |
| --- | --- |
| Schema | Migration 5: `Media.tagsEditedAt`, `HydrusFiles.importedAt`, new `HydrusFileDomains` table and index (`repository/schema.ts`) |
| File records | `recordHydrusFiles` replaces `refreshHydrusFiles`; `getHydrusFileDomains`; purge removes domains (`repository/hydrusFiles.ts`); `importTimes` and `fileSighting` (`service/hydrusClient.ts`) |
| Connection | `mirrorDomains` in `PUT /hydrus` and `GET /hydrus`; `null` follows Hydrus; a missing pinned domain fails the sync (`service/hydrusService.ts`, `service/hydrusSync.ts`) |
| Sync | Lists the mirrored domains, makes rows with a pull-only first sync, records every row's domains and import time, prunes rows that aren't kept; totals gain `created` and `pruned`; `pruned` hook clears thumbnails; `onFinish` triggers the thumbnail job (`service/hydrusSync.ts`, `service/hydrusSyncJob.ts`, `app.ts`) |
| Kept rows | `getPrunableMediaIDs`, `markTagsEdited` (set by `PUT /media/:id` only), `setMediaTypeLocal` on buy (`repository/media.ts`, `service/tagService.ts`, `service/hydrusFilesService.ts`) |
| Search | `getMedia` and the new `countMedia` share one query on the file-source rule; `fileSource`, `domain`, `offset`, `sort=newest`; `count` capped at 500, default 100; `{ total, items }` for `GET /media`, `GET /search/:id/media`, `GET /media/unmounted`; `MediaPage` wire type (`repository/media.ts`, `util/queryParams.ts`, `service/mediaService.ts`, `service/savedSearchService.ts`, `api-types/media.ts`) |
| Matchups | The pool includes loaned images while there's a connection (`service/rankService.ts`) |
| Hydrus search | `GET /hydrus/files` makes no rows: `offset`, and `{ total, missing, items }` (`service/hydrusFilesService.ts`, `api-types/hydrus.ts`) |
| Thumbnails | The background job covers loaned images, skipping undecodable ones until restart (`service/thumbnailJob.ts`, `repository/media.ts`, `bin/www.ts`) |
| Docs | README (`/media`, `/search`, `/hydrus`, Mirroring, roadmap); spec "Implementation notes"; a pointer at the top of `specs/ideas/unified-media-search.md` |

## Live check results

| Check | Result |
| --- | --- |
| Dry run with `mirrorDomains: null` (every local file domain) | would make 3,765 rows |
| Mirroring `my files` and `repository` | 2,789 rows (`repository` is empty), first sync 6.8 s, second sync 3.5 s with nothing to change |
| `GET /media`, a page of 100 to 500 | 5–17 ms |
| `sort=rank&include=user,rank` over 2,789 rows | 31–37 ms |
| `GET /hydrus/files?count=50` | 26 ms; 32 of the page are `missing` (outside the mirror) |
| Thumbnails | about 75 KB each; all 2,523 loaned images would take about 2 minutes and 184 MB |
| Pruning (mirror switched to `mimi-testing`) | 3.4 s; 75 pruned, 0 blacklisted, foreign keys clean, rows kept by a view, a collection and a tag edit all still there |

## Bugs found and fixed

1. **A row deleted mid-sync failed the sync** (task 3). If a Media row was deleted (for example, trashed from Mimi)
   after the sync listed it but before its batch ran, the batch hit a 404 in `setMediaTagsInTransaction`, or a
   foreign-key error in the new `recordHydrusFiles`. Each batch now drops rows that no longer exist, inside its
   transaction. This bug was already in spec 16's sync; the mirror made it easier to hit.
2. **Saving a search with `count` over 500 was quietly accepted** (task 5). The clamp for counts saved before the cap
   was first put in `savedQueryToRaw`, which saving also uses, so `count: 501` was stored as 500 instead of refused.
   The clamp now lives in a new `storedQueryToRaw`, used only when a stored search runs.

## Decisions made during implementation

- **Ratings copied from Hydrus keep a row** (user's call after the live check). 2,714 of the 2,789 mirrored files are
  rated in Hydrus, so almost none of them can be pruned. If you delete one of them in Hydrus, it stays in Mimi as lost
  and shows up in `GET /media/unmounted`.
- **`offset` is per request**, `null` mirrors domains Hydrus adds later, and a pinned domain that's gone fails the sync.
  These were agreed while planning.
- **`domain` on `GET /media`** isn't checked against Hydrus: an unknown key matches nothing.

## Before you use it on the live database

- **Breaking change:** `GET /media`, `GET /search/:id/media` and `GET /media/unmounted` now answer `{ total, items }`,
  and `GET /hydrus/files` answers `{ total, missing, items }`. Front-end fixtures can be generated now.
- **Set `mirrorDomains` before the first sync**, with `PUT /hydrus`: your `my files` and `repository` keys. Left at
  `null`, the sync would also mirror `mimi-testing`, `model sets` and `success` (3,765 files in all). A dry run shows
  the counts first.
- **Loaned rows that spec 18's search already made** are pruned at the first sync if they're outside the mirror and
  nothing keeps them. The dry run's `pruned` shows how many.
- **For Discover's "passed over, so keep it" rule to work**, the front end has to record a view (`PATCH /user/media`
  with `inc: { views: 1 }`) for each item it shows.

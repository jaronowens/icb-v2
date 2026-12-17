# Progress: Hydrus mirror

Implements [implementation.md](implementation.md). Built by Claude Opus 5.5 (`claude-opus-5-5`) in one session, with no
subagents. This session can't read its own token usage, so tokens aren't reported per task. Times are wall-clock.

Started 2026-12-16 21:59 (EST). Baseline: 1,177 tests passing, type check clean.

| # | Task | Model | Status | Time | Tokens |
| --- | --- | --- | --- | --- | --- |
| 1 | Schema, repositories, import times | Opus 5.5 | done | 9 min (21:59–22:08) | n/a |
| 2 | `mirrorDomains` connection setting | Opus 5.5 | done | 9 min with task 3 (22:08–22:17, not timed apart) | n/a |
| 3 | Sync: listing, new rows, pruning | Opus 5.5 | done | (with task 2) | n/a |
| 4 | `GET /hydrus/files` read-only | Opus 5.5 | done | 3 min (22:17–22:20) | n/a |
| 5 | Search on the file-source rule, paging | Opus 5.5 | done | 12 min (22:20–22:32) | n/a |
| 6 | Thumbnail job | Opus 5.5 | done | 5 min (22:32–22:37) | n/a |
| 7 | Worked example test | Opus 5.5 | done | 9 min with task 8 (22:37–22:46, not timed apart) | n/a |
| 8 | Live check | Opus 5.5 | done | (with task 7) | n/a |
| 9 | Docs | Opus 5.5 | done | 5 min (22:46–22:51) | n/a |

**Total:** 52 minutes of wall-clock time (21:59–22:51), all on Opus 5.5. Tokens: not available to this session. The
pause while the user answered the live-check question is included. Final state: 1,226 tests passing, app and test
type checks clean, nothing committed.

## Notes

- Task 1: `refreshHydrusFiles` became `recordHydrusFiles`, which takes a "sighting" per row built by the new
  `fileSighting` in `service/hydrusClient.ts` (facts, in Hydrus, local domains, earliest import time). The sync's
  existing test "refreshes the rows that exist and makes none" was rewritten: the sync now records every row Hydrus has,
  local rows included, as the spec says. 1,185 passing at the end of the task.
- Task 2: `mirrorDomains` is `null` by default ("every local file domain", worked out at each sync). A pinned domain
  that's gone fails the sync in `checkServices`, before anything is listed. 1,187 passing.
- Task 3: **bug found and fixed.** A Media row deleted (for example trashed from Mimi) after the sync listed it, but
  before its batch ran, would have failed the sync: the old code would hit `setMediaTagsInTransaction`'s 404, and the new
  `recordHydrusFiles` would hit a foreign key. Each batch now drops rows that no longer exist, inside its transaction.
  New `test/unit/hydrusMirror.test.ts` (25 tests). Two spec 16 tests updated: the totals gain `created` and `pruned`,
  and a full sync's calls now include the listing searches. 1,212 passing; app and tests type-check.
- Task 4: `searchHydrusFiles` lost its row making, metadata read and transaction; it looks the page's hashes up and
  builds nodes. `createMirroredRows` reuses `syncNewRowsInTransaction` for the first sync. `hydrusSearch.test.ts` was
  rewritten (12 tests became 9: the ones about row making, concurrent row making and blacklisting mid-search no longer
  apply, and their cases are covered by `hydrusMirror.test.ts`). The buy, file, action and spec 18 Discover tests now make
  rows with a sync, through a new `syncHydrus` test helper. 1,209 passing.
- Task 5: `getMedia` and the new `countMedia` share one FROM/WHERE builder on the file-source rule. `fileSource`,
  `domain`, `sort=newest` and request-only `offset` were added; `count` is capped at 500 and defaults to 100 in the
  service. `GET /media`, `GET /search/:id/media` and `GET /media/unmounted` answer `{ total, items }` (`MediaPage` in
  api-types). `total` skips the count query when the page shows the whole result. About 20 test files moved to
  `.body.items`, mostly by a script; `test/integration/mediaMirrorSearch.test.ts` adds 12 tests. 1,222 passing.
  - Bug found and fixed: the clamp for saved counts over 500 was first put in `savedQueryToRaw`, which saving also
    uses, so saving `count: 501` was quietly stored as 500 instead of refused. The clamp moved to a new
    `storedQueryToRaw`, used only when a stored search runs.
  - Domain keys in the `domain` filter are checked for length (at most 256), not for hex: GET /media never asks
    Hydrus, and an unknown key just matches nothing.
- Task 6: `getMediaNeedingThumbnail` takes `includeLoaned`; the job reads the connection once per pass, makes one client,
  and loads loaned images with `hydrusFileLoader` (pulled out of `hydrusThumbnailLoader`, which the /thumbnails
  fallback still uses). Decode failures of loaned images go into an in-memory set and are skipped until restart; read
  failures (Hydrus down) are left for the next pass. bin/www.ts passes the real client factory. 3 new tests, 1,225
  passing.
- Task 7: `test/integration/hydrusMirrorExample.test.ts` runs the worked example: dry run, sync of `my files` and an
  empty `repository` (a `mimi-testing` file left out), thumbnails after the sync, browse with paging, Discover over
  `repository` once subscriptions fill it, keeps through a view, a tag edit and a collection, and pruning after Hydrus
  deletes files. 1,226 passing.
- Task 8: live check against the real Hydrus (scratchpad `live-check.ts`, throwaway database, no media directories,
  every Hydrus write method replaced by one that throws). **No writes were attempted.**
  - Domains: `my files`, `repository` (empty), `mimi-testing`, `model sets`, `success`. A dry run on the default
    (`null`, every local file domain) would make 3,765 rows; mirroring `my files` and `repository` makes 2,789.
  - First sync of 2,789 new rows: 6.8 s. A second sync with nothing to change: 3.5 s, all zeros. 28,012 tag links.
  - `GET /media`: 5–17 ms for a page of 100–500, `sort=rank&include=user,rank` over 2,789 rows 31–37 ms.
    `GET /hydrus/files?count=50`: 26 ms (3,765 matches, 32 of the page with no row: outside the mirror).
  - Thumbnails: 40 loaned images in 2.2 s at concurrency 4, about 75 KB each. All 2,523 loaned images: about 2 min
    and 184 MB.
  - Pruning (mirror switched to `mimi-testing`): 3.4 s, 75 pruned, 11 new rows made for `mimi-testing`, 0 blacklisted,
    foreign keys clean, the three rows kept by a view, a collection and `tagsEditedAt` still there.
  - **Finding:** 2,714 of the 2,789 mirrored rows were kept only because the first sync pulled their Hydrus ratings
    into `UserMedia` (ratings 0–5, all real). Under the kept-row rule as specified, a rating pulled from Hydrus keeps
    a row, so almost no row in this library could be pruned. Asked the user whether pulled ratings should count: **keep
    as specified.** Any rating or reaction keeps a row, wherever it came from; a rated file deleted in Hydrus stays in
    Mimi as lost, in `GET /media/unmounted`.

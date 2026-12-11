# Progress: User Data

Plan: `specs/13-user-data/implementation.md`. Times are local.

| Task | Model / effort | Status | Started | Finished | Duration | Tokens |
| --- | --- | --- | --- | --- | --- | --- |
| Step 1: foundation | Sonnet / high | done | 2026-12-11 16:30 | 2026-12-11 16:35 | 5m 13s | 115,543 |
| Step 2: core user data and /media | Sonnet / high | done | 2026-12-11 16:37 | 2026-12-11 16:42 | 4m 40s | 109,996 |
| Step 3: apps | Sonnet / medium | done | 2026-12-11 16:37 | 2026-12-11 16:40 | 3m 44s | 100,365 |
| Step 4: saved searches and /tags | Sonnet / high | done | 2026-12-11 16:37 | 2026-12-11 16:41 | 4m 32s | 100,788 |
| Step 5: tests | Sonnet / high | done | 2026-12-11 16:43 | 2026-12-11 17:03 | 20m 27s | 229,264 |
| Step 6: docs | Haiku / low | done (rechecked in Step 7) | 2026-12-11 16:30 | 2026-12-11 16:31 | 1m 10s | 69,333 |
| Step 7: verification and review | Main session (Opus 5.5) | done | 2026-12-11 16:35 | 2026-12-11 17:06 | ~31m (alongside the other steps) | not reported separately: part of the main session |

**Total, Steps 1–6 (subagents):** 39m 46s of agent time, 725,289 tokens. Wall-clock time from 16:30 to 17:06 was
about 36 minutes, including the main session's reviews and Step 7.

## Log
- 16:30: Step 1 started. Step 6 started alongside it, since it only needs the plan.
- 16:31: Step 6 done.
  - `README.md`: rows in the endpoints table, new sections for `/user/media`, `/user/apps`, `/apps/:appID` and
    `/search`, the new `GET /media` parameters and token rules, a token note on `/tags`, the media-deletion note,
    and User Data ✅ in the roadmap.
  - `spec.md`: an "Implementation notes" section listing the five differences from the spec.
  - It documented four details the plan doesn't state outright. Steps 3 and 4 are told to follow them, so the docs and
    the code agree: both `PATCH` batch routes return `200`; `PUT /apps/:appID/documents/*key` takes the raw JSON value
    as its body; top-level `$` keys only; `POST /search` returns `201` with `Location`.
  - **Gap found from this:** `express.json()` is strict by default and rejects a body that's a bare string or number,
    but a document can be any JSON value. The JSON parser needs `strict: false`. The main session makes that change in
    `app.ts` after Step 1, since Step 1 is editing that file now.
- 16:35: Step 1 done.
  - Migration 8, `entity/userData.ts`, the new `MediaSearch` fields, the parsers and serializer in
    `util/queryParams.ts`, `getMedia` with the user join, filters and sorts, `repository/userMedia.ts`,
    `repository/apps.ts`, `repository/savedSearches.ts`, `express.json({ limit: '2mb' })`, and four stub routers
    mounted with `/user/media` and `/user/apps` before `/user`.
  - `tsc` is clean. Tests: 453 passing, 2 failing, both the expected `schema.test.ts` failures (hard-coded table list
    and version).
  - **Deviations:**
    - One `upsertUserMedia` handles both setting fields and incrementing counters (in SQL, through `ON CONFLICT`).
    - `getMedia` takes a fourth `withUserColumns` flag.
    - Empty list items (`a,,b`) give 400.
    - Repository functions take the `userID` wherever they serve a user.
    - `test/unit/queryParams.test.ts` got a small wrapper for the new `parseMediaSearch` signature, for Step 5 to
      replace.
  - Known gap until Step 2: user filters and sorts on `GET /media` throw (500) because the caller isn't passed in yet.
- 16:36: Main session review of Step 1.
  - Checked the search SQL: every value is bound; `ORDER BY` comes from a fixed map; the join's parameter is placed
    before the `WHERE` parameters; media without a `UserMedia` row count as unrated, no reaction, 0 picks and 0 views.
  - **Changed:** `express.json` now also has `strict: false`, so an app document can be a bare string or number
    (found from Step 6). Routes that need an object still check for one. Tests unchanged (453 passing, the same 2
    expected failures).
- 16:37: Steps 2, 3 and 4 started in parallel.
- 16:40: Step 3 done.
  - `service/appService.ts`, `routes/userApps.ts` and `routes/apps.ts`, every route behind `authenticate`. `tsc` is
    clean.
  - Its smoke test passed, including 20 concurrent `inc`s all counting, `413` with nothing written, purging an app
    that isn't installed, and a bare-string document body.
  - **Deviations:**
    - `app.ts` only sends `err.message`, so the list of bad entries goes into the message text (capped at 20).
    - `__proto__` is refused as a top-level key, alongside `$` keys, to block prototype assignment during the merge.
    - `?ids=` together with `limit` or `after` gives 400.
    - `PUT /user/apps/:appID` also sends a `Location` header when it creates.
    - Reuses `getExistingMediaIDs` from `repository/collections.ts`.
  - Tests at the time: 4 failing, all expected or temporary: the 2 `schema.test.ts` ones, the multi-user collection
    tests calling `/media` without a token (Step 5), and a throwaway smoke test left by Step 4 while it was running.
- 16:41: Main session review of Step 3: every query is scoped by the caller's user ID, and every write (including
  read-merge-write) is inside `withTransaction`.
- 16:41: Step 4 done.
  - `service/savedSearchService.ts` and `routes/search.ts`. `renameOrMergeTag` now rewrites saved searches inside its
    transaction. `authenticate` is on all 5 `/tags` routes. `tsc` is clean.
  - Smoke test passed: `jpeg` → `jpg` normalization, `409` on a duplicate name ignoring case, merging `b` into `a`
    turning `['a', ['b','-c','b'], '-a', ['b','-c']]` into `['a', ['a','-c'], '-a']` without bumping `updatedAt`, a
    rename rewriting a second user's search, and `GET /search/:id/media` matching `GET /media`.
  - **Deviations:**
    - Added `getExistingTagNames` to `repository/tags.ts` for `unknownTags`.
    - `service/collectionService.ts` now exports `parseName`, `parseDescription` and `parseID` for reuse.
    - Creating a search doesn't de-duplicate terms within an OR group; only a rename does.
  - **Noted for review:** `tagService` and `queryParams` now import each other in a loop, through
    `savedSearchService`. It works because nothing is called while the modules load.
  - The Step 3 and 4 agents briefly overwrote each other's throwaway smoke-test files. Both were deleted; none are
    left in `test/`.
- 16:42: Step 2 done.
  - `service/userMediaService.ts`, `routes/userMedia.ts`; `searchMediaNodes` and `getMediaDetail` take the caller
    and attach `user` and `apps` with one bulk query each; `authenticate` on every `/media` route (the 501 `DELETE`
    included); `MediaNode` gains optional `user` and `apps`. `tsc` is clean.
  - Smoke test passed in multi-user mode: `401`s without a token, a 7-problem batch rejected with nothing written,
    5 concurrent `picks` increments giving 5, a second user still seeing 0, `apps=*` versus a listed set, and
    `GET /media/:id` refusing search parameters.
  - **Deviations:**
    - The list of bad entries goes into the error message, as in Step 3.
    - The media existence check runs just before the write transaction rather than inside it. That's safe while
      deleting media is a 501.
    - `updateMediaTags` calls `getMediaDetail` with no user, so `PUT /media/:id` returns the plain detail.
- 16:42: Main session review of Steps 2 and 4.
  - **Fixed:** `deleteUserDataForMedia` and `deleteUserDataForUser` opened their own transaction. Since
    `withTransaction` doesn't nest, the future media or user delete couldn't have called them inside its own
    transaction without deadlocking, so the Media row and its user data couldn't be removed together. They now run
    inside the caller's transaction, like `renameTagInSavedSearches`.
  - **Fixed:** `service/mediaService.ts` had its own copy of `['include', 'apps']`. It now imports `INCLUDE_PARAMS`
    from `util/queryParams.ts`.
  - The import loop through `savedSearchService` is left as it is: everything is only called after loading.
  - `tsc` clean; tests 394 passing, 3 failing (the 2 `schema.test.ts` ones and the multi-user collection tests
    calling `/media` without a token, both Step 5's job).
- 16:43: Step 5 started.
- 16:43: Main session, Step 7 item 3: ran migration 8 on a copy of `db/media.sqlite3` in the scratchpad (the real
  database wasn't touched).
  - The schema went from 7 to 8. Row counts were unchanged: Media 701, Local 672, Users 1, Tags 7, Media_Tags 7,
    Collections 0.
  - Against the copy: a batch `applyUserMediaChanges` (rating, reaction, `inc` on picks and views); `sort=picks&count=2`
    with `include=user` returned the two rated media in the right order with their data; `reaction=like` returned
    only the liked one; a saved search `{ reaction: 'like', sort: 'rating' }` was created and ran with the same result.
- 17:03: Step 5 done.
  - New: `test/unit/userMediaService.test.ts`, `test/unit/appService.test.ts`, `test/unit/savedSearchService.test.ts`,
    `test/integration/userMedia.test.ts`, `test/integration/apps.test.ts`, `test/integration/search.test.ts`.
  - Extended: `queryParams.test.ts`, `mediaSearch.test.ts`, `tags.test.ts`, `schema.test.ts` (migration 8, constraints,
    and a 7 → 8 test keeping users, media, tags, collections and settings), and `test/helpers/index.ts`
    (`insertTestMedia`, `insertTestUser`, `createMultiUserApp`).
  - Fixed existing tests: the multi-user collection tests now send a token to `GET /media`.
  - Tests: 880 passing, 0 failing (from 394 passing, 3 failing). **No source bugs found.** The only corrections were
    to its own tests: a 5,001-ID URL exceeds Node's header limit (that case stays covered in unit tests), a reused
    test user left stale data between blocks, and bare JSON bodies need an explicit `Content-Type` in supertest.
- 17:03: Main session, Step 7.
  - Re-ran `npx tsc --noEmit` (clean) and `npm test` (880 passing, 33s).
  - Every route in `routes/userMedia.ts`, `userApps.ts`, `apps.ts`, `search.ts`, `tags.ts` and `media.ts` has
    `authenticate`. `/user/media` and `/user/apps` are mounted before `/user`.
  - Spot-checked the concurrency test: 25 truly concurrent requests, and it asserts that each response saw a
    different running total, not just the final sum.
  - **Fixed in `README.md`** so the docs match the build: the bad-entry list is at the end of the `error` message, not
    a separate field; `__proto__` is refused as a key, and the key rules apply to settings too; `PUT /user/apps/:appID`
    sends a `Location` header when it creates; `?ids=` can't be combined with `limit` or `after`.
  - Wrote `summary.md`.

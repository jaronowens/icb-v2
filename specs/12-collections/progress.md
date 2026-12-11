# Progress: Collections

Plan: `specs/12-collections/implementation.md`. Times are local.

| Task | Model / effort | Status | Started | Finished | Duration | Tokens |
| --- | --- | --- | --- | --- | --- | --- |
| Step 1: schema, repository, service | Sonnet / high | done | 2026-12-08 23:34 | 2026-12-08 23:39 | 4m 30s | 100,993 |
| Step 2: routes, wiring | Sonnet / medium | done | 2026-12-08 23:34 | 2026-12-08 23:35 | 40s | 41,241 |
| Step 3: tests and fixtures | Sonnet / high | done | 2026-12-08 23:40 | 2026-12-08 23:45 | 4m 50s | 118,701 |
| Step 4: docs | Haiku / low | done | 2026-12-08 23:36 | 2026-12-08 23:36 | 37s | 58,442 |
| Step 5: verification and review | Main session (Opus 5.5) | done | 2026-12-08 23:35 | 2026-12-08 23:46 | ~11m (alongside the other steps) | not reported separately: part of the main session |

**Total, Steps 1–4 (subagents):** 10m 37s of agent time, 319,377 tokens. Wall-clock time from 23:34 to 23:46 was about 12 minutes, including the main session's reviews and Step 5.

## Log
- 23:34: Steps 1 and 2 started in parallel.
- 23:35: Step 2 done.
  - `routes/collection.ts` replaced the stubs with six routes, each behind a per-route `authenticate`. `PUT /order` is registered before `/:id`, and `POST /` answers 201 with `Location: /collection/<id>`.
  - `app.ts` now mounts `/collection` behind `requireDatabase`.
  - **Deviation:** the `/:id` routes cast `req.params.id as string`, because adding route middleware widens the param's type to `string | string[]`.
  - Main session reviewed it and needed no changes.
- 23:36: Step 4 started early, alongside Step 1. It only needs the plan, not the code.
- 23:36: Step 4 done.
  - `README.md`: filled in the `/collection` section, added six rows to the endpoints table, and marked Collections ✅ in the roadmap.
  - `test/fixtures/README.md`: fixed the owner (`hopeless-degen` → `hopeless_degen`) and the route path.
  - `spec.md`: added an "Implementation notes" section.
  - Main session reworded the endpoints-table row for `PUT /collection/:id`, which read awkwardly.
- 23:39: Step 1 done.
  - Added migration 7, `entity/collection.ts`, `repository/collections.ts`, `service/collectionService.ts` and `util/body.ts` (`parseBody` moved unchanged).
  - Added `getMediaRowsByIds` and `getMediaPreviewRowsByIds` to `repository/media.ts`, and `getMediaNodesByIds` to `service/mediaService.ts`.
  - `tsc` is clean. Tests: 364 passing, 1 failing, the expected `schema.test.ts` failure (its hard-coded table list).
  - **Deviations:**
    - New `util/chunk.ts`, shared by both repositories for chunked `IN (...)` lookups.
    - An extra, lighter preview query for covers and thumbnails in the list.
    - A missing body on `POST` counts as `{}`.
    - `updatedAt` always moves forward, even for two edits in the same millisecond.
  - **Bug the agent found and fixed during its own smoke test:** the list's preview query gave unmounted media a thumbnail when their `Local` row still existed.
- 23:39: Main session review of Step 1.
  - Checked: the ownership checks (`404`/`403`) run inside every write transaction; every value is bound in SQL; the list has no N+1 queries; lookups are chunked.
  - **Fixed:** `parseMediaIDs` found duplicates with `indexOf`, which is quadratic (about 50M comparisons for 10,000 IDs). It now uses a `Set`. `tsc` is clean.
- 23:40: Step 3 started.
- 23:42: Main session, Step 5 item 3: ran migration 7 on a copy of `db/media.sqlite3` in the scratchpad (the real DB wasn't touched).
  - The schema went from 6 to 7. Row counts were unchanged: Media 699, Users 1, Media_Tags 7, Local 670.
  - A create, update, list and delete pass worked against the copy:
    - The default name was `Collection 1`, and the cover came back as a thumbnail URL.
    - Tags with commas were kept, and duplicates differing only in case were removed.
    - Dropping the cover's media cleared the cover.
    - `?thumbnails=true` returned 2 URLs for a 2-item collection.
    - Delete left no link rows.
- 23:45: Step 3 done.
  - Added `test/fixtures/collections.ts`, `createFixtureCollections` in `test/helpers/index.ts`, `test/unit/collectionService.test.ts` and `test/integration/collection.test.ts`.
  - Updated `test/unit/schema.test.ts` for migration 7, and added a 6 → 7 test that checks Users rows are kept.
  - Tests: 455 passing, 0 failing. No feature bugs were found.
- 23:46: Main session, Step 5.
  - Re-ran `npx tsc --noEmit` (clean) and `npm test` (455 passing, 23s).
  - Spot-checked two tests: the visibility-before-body PUT and the randomness check. Both are sound; the randomness check has a negligible chance of flaking.
  - Wrote `summary.md`.

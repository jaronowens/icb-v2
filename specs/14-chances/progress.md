# Progress: Chances

Plan: `specs/14-chances/implementation.md`. Times are local, 2026-12-11.

Every step ran in the main session (Opus 5.5); no subagents, per the plan. The main session can't read its own token
usage, so tokens aren't broken down per step.

| Task | Model | Status | Started | Finished | Duration | Tokens |
| --- | --- | --- | --- | --- | --- | --- |
| Step 1: schema | Main session (Opus 5.5) | done | 22:16:57 | 22:17:10 | ~15s | not reported separately |
| Step 2: entities, repository and service | Main session (Opus 5.5) | done | 22:17:10 | 22:17:30 | ~20s | not reported separately |
| Step 3: `GET /media` and saved searches | Main session (Opus 5.5) | done | 22:17:30 | 22:17:52 | ~20s | not reported separately |
| Step 4: tests | Main session (Opus 5.5) | done | 22:17:52 | 22:24:45 | ~7m | not reported separately |
| Step 5: docs | Main session (Opus 5.5) | done | 22:24:45 | 22:25:35 | ~1m | not reported separately |
| Step 6: verification | Main session (Opus 5.5) | done | 22:25:35 | 22:27:00 | ~1.5m | not reported separately |

**Total:** about 10 minutes of wall-clock time, 22:16:57 to about 22:27. Tokens: not measurable from the main
session.

## Log

- 22:17: Step 1. Migration 9 adds `UserMedia.chances`, backfills it from `views`, and adds
  `idx_usermedia_user_chances`. The bundled SQLite is 3.52.0, so the plan's SQLite-version risk doesn't apply.
- 22:17: Steps 2 and 3. `chances` added everywhere `views` was handled: entities, `repository/userMedia.ts`,
  `service/userMediaService.ts` (`INC_KEYS`, defaults, mapping, messages), `util/queryParams.ts` (parameter, sort,
  serializer), `repository/media.ts` (sort, join check, column, filter), `service/mediaService.ts` and route comments.
  `tsc --noEmit` passed on the first try.
- 22:18: the first test run had 21 failures, all from tests that compare whole user-data objects or lists of keys.
  This was expected. Fixed by adding `chances` to the expected objects, then updating the schema test for version 9.
- 22:19–22:24: new tests.
  - Unit: chances increments (alone and with the other counters), the inc limits, rejecting a directly set
    `chances`, the unknown-key message, and concurrency (75 chances from 25 batches).
  - Unit: query parsing and round-trips, the `sort=chances` value, the CHECK constraint, and the 8 → 9 backfill.
  - Integration: the PATCH and every read route, the filters and sort (with chances values chosen to differ from
    views, so a filter on the wrong column would fail), a user with no data, invalid values, and saved searches.
- 22:23: **Test bug, fixed:** the new PATCH integration test first wrote data for `hopeless_degen` on `ids[1]`. A later
  test expects that user to have no data for `ids[1]`. Moved the test to `lenny_face` on `ids[5]`, which no other
  test reads.
- 22:25: Step 5.
  - `README.md`: the `chances` parameter, sorts, include shape, examples, the inc rules, a paragraph on what the three
    counters mean, and a Chances row in the roadmap.
  - `specs/13-user-data/spec.md`: `chances` throughout; Session step 6; the merge rules (summed, plus trueskill
    decision F); the `apps=session,trueskill` examples became `session,quiz` (decision G).
  - `specs/trueskill/claude-spec.md`: the chances section now points here.
- 22:26: Step 6. `npm run build` passed, and all 912 tests pass (881 before; 31 new). A copy of `db/media.sqlite3`
  migrated from 8 to 9 with nothing else changed, and `sort=chances` and `chances=1-` queries ran against it. The copy
  has no `UserMedia` rows, so the backfill on real rows is covered by the unit test only.

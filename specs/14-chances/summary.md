# Summary: Chances

Adds `chances`, a third core counter in User Data, which ships ahead of the tag ranking work (trueskill decision H).
`views` still counts every time an app shows a media item. `chances` counts only the showings where the user could
pick it, so `picks / chances` is a pick rate that display-only apps don't dilute.

## What changed

- **Schema:** migration 9 adds `UserMedia.chances` (`INTEGER NOT NULL DEFAULT 0 CHECK (chances >= 0)`), sets it to
  `views` on existing rows, and indexes `(userID, chances)`. `CURRENT_VERSION` is 9.
- **`PATCH /user/media`** accepts `inc: { chances }`, with the same rules as the other counters: a whole number from 1
  to 10,000; it can't be set or decreased.
- **Reads:** `GET /user/media`, `GET /user/media/:mediaID`, the PATCH response, and `include=user` on `GET /media`
  and `GET /media/:id` return `chances`. The order is `{ rating, reaction, views, chances, picks }`.
- **`GET /media`:** a `chances=` filter (same forms as `picks=`) and `sort=chances`. Saved searches store and apply
  both, through the existing `parseMediaSearch` and `serializeMediaSearch`.
- **Docs:**
  - `README.md` documents the parameter, the shapes, the inc rules, what the three counters mean, and adds a
    roadmap row.
  - `specs/13-user-data/spec.md` now describes `chances`. It also has trueskill decisions F (comparisons follow a
    media merge) and G (`apps=` examples no longer suggest ranking is app data; `quiz` is a placeholder app name).
  - `specs/trueskill/claude-spec.md` points to this spec.

Files: `repository/schema.ts`, `entity/userData.ts`, `entity/mediaNode.ts`, `entity/mediaSearch.ts`,
`repository/userMedia.ts`, `repository/media.ts`, `service/userMediaService.ts`, `service/mediaService.ts`,
`util/queryParams.ts`, `routes/media.ts`, `routes/userMedia.ts`, six test files, and the docs above.

## Tests

912 passing, up from 881. 31 tests are new, and 21 existing ones changed only to include `chances` in the user-data
objects or key lists they compare. The new filter tests give `chances` values that differ from `views`, so a filter
reading the wrong column would fail.

## Bugs found and fixed

- **In the new tests, not the code:** the first version of the PATCH integration test wrote data for a user and media
  pair that a later test expects to be untouched, which broke that test. It now uses a pair no other test reads.

No bugs were found in the feature code. It compiled and passed the updated tests on the first run.

## Notes

- `db/media.sqlite3` has no `UserMedia` rows yet. A copy of it migrated cleanly, but the backfill on real rows is
  covered only by the 8 → 9 unit test.
- There's no stored pick rate or `sort=pickRate` (Out of Spec). Clients compute `picks / chances`.
- Session isn't built yet. Its spec now says to send `inc: { views, chances, picks }`.

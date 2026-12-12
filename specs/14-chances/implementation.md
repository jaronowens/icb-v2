# Implementation Plan: Chances

Implements `specs/14-chances/spec.md`. Migration 9 adds `UserMedia.chances`, and every place that handles `views`
handles `chances` the same way. No new routes, tables or services.

The change is small and touches the same few files in sequence, so the main session does all of it. No subagents
(per CLAUDE.md: they're only for large, independent, parallel work). Progress goes in
`specs/14-chances/progress.md` and the wrap-up in `summary.md`.

## Decisions

| Topic | Decision |
| --- | --- |
| Name | `chances` (trueskill decision H). |
| Backfill | `UPDATE UserMedia SET chances = views` in migration 9. Safe: no real database has used the counters yet. |
| Invariants | No check that `picks ≤ chances ≤ views`. Apps may send the increments in separate requests. |
| Field order | `chances` goes between `views` and `picks` everywhere: `{ rating, reaction, views, chances, picks }`. It reads in the order of the pick rate's funnel (shown → could pick → picked). Clients read by name, so the order is only for readability. |
| Pick rate | Not stored or sorted on (Out of Spec). |
| Migration style | `ALTER TABLE ... ADD COLUMN`, not a table rebuild. SQLite allows `NOT NULL DEFAULT 0` with a `CHECK` on an added column. |

## Steps

### Step 1: schema (main session)

`repository/schema.ts`:
- `CURRENT_VERSION = 9`.
- Migration 9, with a comment in the style of migration 8:
  ```sql
  ALTER TABLE UserMedia ADD COLUMN chances INTEGER NOT NULL DEFAULT 0 CHECK (chances >= 0);
  UPDATE UserMedia SET chances = views;
  CREATE INDEX idx_usermedia_user_chances ON UserMedia(userID, chances);
  ```
- Update migration 8's "0 views and 0 picks" comment only if it now reads wrong. Migration comments describe their
  own version, so it's probably fine as is.

### Step 2: entities, repository and service (main session)

- `entity/userData.ts`: `chances: number` on `UserMediaData`; `chances?: number` in `UserMediaChange.inc`.
- `entity/mediaNode.ts`: add `'chances'` to the `UserMediaValues` pick.
- `repository/userMedia.ts`:
  - `chances` on `UserMediaRow`, and `incChances` on `UserMediaFields`.
  - Add it to the `SELECT` in `getUserMediaRows`.
  - In `upsertUserMedia`, add it to the insert column list and values, and add
    `chances = UserMedia.chances + excluded.chances` to the conflict update.
  - Update the header comment.
- `service/userMediaService.ts`:
  - Add `'chances'` to `INC_KEYS`.
  - Add it to `defaultData` and `toData`.
  - Map `inc.chances` to `fields.incChances`.
  - Update the "inc must be an object with views and/or picks" message and the doc comments.

### Step 3: `GET /media` and saved searches (main session)

- `entity/mediaSearch.ts`: `chances?: RangeItem[]`, and `'chances'` in `MediaSort`.
- `util/queryParams.ts`:
  - Add `'chances'` to `SEARCH_PARAMS` and `SORTS`.
  - Parse `query.chances` with `parseRangeList(..., 'chances', false)`, like `views`.
  - Add `'chances'` to the serializer's `['rating', 'picks', 'views']` loop, so saved searches store it.
  - Update the `parseRangeList` comment.
- `repository/media.ts`:
  - A `chances` entry in the sort map: `COALESCE(um.chances, 0) DESC, Media.id`.
  - `search.chances` in the "needs the join" check.
  - `COALESCE(um.chances, 0) AS userChances` in the user columns.
  - The `chances` range filter.
  - Comments.
- `service/mediaService.ts`: add `chances: row.userChances` (search) and `chances: data.chances` (detail) to the
  `user` object.
- `routes/media.ts`, `routes/userMedia.ts`: the parameter and shape comments.

Saved-search validation goes through `parseMediaSearch`, so it needs no change of its own. Confirm that while
testing.

### Step 4: tests (main session)

Update existing tests that compare whole user-data objects to include `chances: 0` (or the expected value). These
are in `test/unit/userMediaService.test.ts`, `test/integration/userMedia.test.ts`,
`test/integration/mediaSearch.test.ts` and `test/integration/search.test.ts`. Then add:

- `test/unit/schema.test.ts`: migrating a version-8 database with `UserMedia` rows to 9 adds `chances`, equal to
  each row's `views`, with every other value unchanged; the new index exists; a fresh database reaches version 9.
- `test/unit/userMediaService.test.ts`:
  - `inc.chances` adds, including on a new row.
  - 0, -1, 1.5 and 10,001 are rejected.
  - Setting `chances` outside `inc` is rejected.
  - The unknown-key message lists `chances`.
- `test/integration/userMedia.test.ts`: `PATCH` with `inc: { chances }` and the reads return it; untouched media
  reads `chances: 0`; two concurrent increments both count.
- `test/unit/queryParams.test.ts`: `chances` parses with each range form, rejects bad input, and round-trips through
  `serializeMediaSearch`; `sort=chances` is accepted.
- `test/integration/mediaSearch.test.ts`: `chances=` filters (with untouched media as 0), `sort=chances` orders
  descending with ties by id, and `include=user` returns `chances`.
- `test/integration/search.test.ts`: a saved search with `chances` and `"sort": "chances"` matches the equivalent
  `GET /media`.

Use the users and tags in `test/fixtures/README.md`.

### Step 5: docs (main session)

- `README.md`:
  - The `chances` row in the `GET /media` parameter table.
  - `chances` in the `sort` and `include` descriptions, the response examples, the `/user/media` section, the list of
    allowed `inc` keys, and the saved-search filter list.
  - One sentence on what `chances` counts and that pick rate is `picks / chances`.
- `specs/13-user-data/spec.md`: bring it in line with what's built, plus the two edits the trueskill spec asked for:
  - `chances` in the core values list, the default row, the counter rules, the schema block, the routes, the filters
    and sorts, and the acceptance list.
  - Session step 6 sends `inc: { views, chances, picks }`.
  - Merge rules: `views`, `chances`, `picks` summed. Add a line that tag-ranking comparisons are repointed at the
    surviving item, and any that end up comparing an item with itself are deleted (trueskill decision F).
  - Replace the `apps=session,trueskill` examples with an app that really stores app data, e.g. `apps=session,quiz`,
    since ranking isn't app data (trueskill decision G). Make the same change in `README.md`'s `apps` examples.
- `specs/trueskill/claude-spec.md`: point the "Change to User Data: `chances`" section at `specs/14-chances`, and
  shorten it to a summary now that the detail lives there.
- `README.md` roadmap: add a Chances row if the roadmap lists User Data's follow-ups. Otherwise leave it.

### Step 6: verification (main session)

- `npm run build` and the full test suite pass.
- Read through every `views` reference left in code (`grep -n views` across `entity`, `repository`, `routes`,
  `service`, `util`). Each one should either have a `chances` counterpart or be one where only `views` belongs.
- Run the app against a copy of the development database. Confirm it migrates to 9, that `chances = views` on
  existing rows, and that `GET /media?include=user&sort=chances` works.
- Write `progress.md` (model, duration and tokens per step, with totals) and `summary.md` (what changed, any bugs
  found and fixed).

## Risks

- **Tests that compare whole objects.** Adding a field will fail every `deepEqual` on user data. That's expected and
  mechanical, but it's the bulk of Step 4.
- **SQLite version.** `ADD COLUMN` with a `CHECK` needs SQLite 3.37 or later for the check to be enforced on existing
  rows. Default 0 already satisfies it, so an older SQLite would still work. Step 1 confirms the bundled version.

# Progress: Tag ranking (OpenSkill)

Plan: `specs/trueskill/implementation.md`. Times are local, 2026-12-11.

Every step ran in the main session (Opus 5.5); no subagents, per the plan. The main session can't read its own token
usage, so tokens aren't broken down per step.

| Task | Model | Status | Started | Finished | Duration | Tokens |
| --- | --- | --- | --- | --- | --- | --- |
| Research: `openskill` package and prior | Main session (Opus 5.5) | done | ~22:30 | ~22:35 | ~5m | not reported separately |
| Plan (`implementation.md`) | Main session (Opus 5.5) | done | ~22:35 | 22:40 | ~5m | not reported separately |
| Step 1: model | Main session (Opus 5.5) | done | 22:40 | 22:41 | ~1.5m | not reported separately |
| Step 2: schema and repository | Main session (Opus 5.5) | done | 22:41 | 22:42 | ~1m | not reported separately |
| Step 3: service | Main session (Opus 5.5) | done | 22:42 | 22:44 | ~2m | not reported separately |
| Step 4: wiring | Main session (Opus 5.5) | done | 22:44 | 22:46 | ~2.5m | not reported separately |
| Step 5: tests | Main session (Opus 5.5) | done | 22:46 | 22:55 | ~9m | not reported separately |
| Step 6: docs | Main session (Opus 5.5) | done | 22:55 | 22:56 | ~1.5m | not reported separately |
| Step 7: verification | Main session (Opus 5.5) | done | 22:56 | 22:57 | ~1m | not reported separately |

**Total:** about 27 minutes of wall-clock time, about 22:30 to 22:57, research and planning included. Tokens: not
measurable from the main session.

## Log

- ~22:30: Research.
  - `openskill` 5.0.1 is MIT and ships CommonJS. Its default model is Plackett–Luce, and draws are equal ranks.
  - Tried it in the scratchpad. **Found that μ₀ = 25 makes item strength grow with tag count:** a draw between two
    items whose tags are all unknown moved the 2-tag side up and the 3-tag side down. μ₀ = 0 removes that, and gives
    the same results when the tag counts are equal. Asked; decided as μ₀ = 0 (spec decision J).
- 22:40: Step 1. Installed `openskill`. `npm audit` lists 4 issues, all in `glob`, `minimatch` and `tar`, which were
  already there; none in `openskill`. Wrote `entity/rank.ts` and `service/rankModel.ts`.
- 22:42: Step 2. Migration 10, and `repository/rank.ts` with the single rank-score SQL expression and the exclusion
  predicate.
- 22:44: Step 3. `service/rankService.ts`. Factored `mergedSearchQuery` out of `runSearch` so matchups reuse it.
- 22:46: Step 4.
  - The tag hooks run in `renameOrMergeTag` and `removeTag`, before the links change.
  - The media and user hooks run in `deleteUserDataForMedia` and `deleteUserDataForUser`.
  - `include` is a comma list; `sort=rank` and `include=rank` are on `GET /media` and `GET /media/:id`; `/rank` is
    mounted.
  - Some existing tests then failed, all on expected shape changes: the includes object gained `rank`, and the
    schema is at version 10. Updated those tests.
- 22:47–22:55: Step 5. The new tests: `rankModel` (13), `rankService` (32), integration `rank.test.ts` (15), and new
  schema and query tests.
  - **Bug found and fixed (matchmaking):** the last-chance pass ran once and could take the random-exploration branch,
    or settle on the single most uncertain anchor even when that anchor had no uncompared opponent left. So it could
    answer `409` with a valid pair still in the pool. It now never explores, and tries every sampled anchor against
    the whole pool.
  - **Test bias found and fixed:** the convergence test's deciding tag was `tag0`. Tags on the winning side tie on
    lower bound, ties are broken by name, and `tag0` sorts first, which flattered matchmaking (2.6 against 11
    comparisons). It's now named to sort last. The honest result: matchmaking learns the deciding tag in 5
    comparisons on average, random pairs in 11.6.
  - Two test assumptions were wrong and were corrected: an escaped quote, and `elf`, which is only shared in one of
    the two integration comparisons.
- 22:55: Step 6.
  - `README.md`: the endpoint rows, a `/rank` section, `sort=rank` and `include` in `GET /media`, and the roadmap row
    set to ✅.
  - `claude-spec.md`: an "Implementation notes" section.
- 22:56: Step 7. `npm run build` passed, and all 977 tests pass (912 before).
  - Migrated a copy of `db/media.sqlite3` from 8 to 10. Its 701 media and 7 tag links were unchanged.
  - Ran matchups and comparisons on it through the service. Only 2 images in that library have 3 or more tags, so
    it made the one possible comparison, then answered `409` as designed. `sort=rank` returned scores.

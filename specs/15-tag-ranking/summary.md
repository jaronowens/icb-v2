# Summary: Tag ranking (OpenSkill)

ICB can now learn which tags each user likes from which of two images they prefer. Each image is a team whose
players are its tags. The OpenSkill model (Plackett–Luce, `openskill` 5.0.1) updates a per-user, per-tag
**affinity** after every answer. Affinities give every media item a **rank score**, which `GET /media` can sort by.

## What changed

- **Schema:** migration 10 adds `Comparisons`, `TagAffinities`, `RankExclusions` and `RankState`. `CURRENT_VERSION`
  is 10.
- **Model** (`service/rankModel.ts`): constants (μ₀ = 0, σ₀ = 25/3, β = σ₀/2, τ = σ₀/100, `MODEL_VERSION` 1) and
  pure functions for applying a comparison and predicting a win. Incremental updates and rebuilds share them.
- **Service** (`service/rankService.ts`):
  - Recording comparisons, undo, rebuilds, and stale handling by flag and model version.
  - Tag lists, exclusions, matchmaking and agreement.
  - Hooks for tag renames, merges and deletes, media deletes and merges, and user deletes.
- **Routes** (`routes/rank.ts`): `GET /rank/matchup`, `POST|GET /rank/comparisons`,
  `DELETE /rank/comparisons/latest`, `GET /rank/tags`, `GET|PUT /rank/exclusions`, `POST /rank/rebuild` and
  `GET /rank/agreement`.
- **`GET /media`:** `sort=rank`, and `include` is now a comma list (`user,rank`). `include=rank` adds `rankScore` there,
  on `GET /media/:id`, and on matchup nodes. Saved searches can store `"sort": "rank"`.
- **Consistency:** tag renames and merges rewrite exclusion patterns. Merges and deletes mark affected users stale,
  and the next read rebuilds. Media deletes keep comparisons, which the replay skips. `mergeRankDataForMedia` is
  ready for the near-match work. User deletes remove all rank data.
- **Docs:** a `/rank` section in `README.md` and the roadmap row set to ✅. The spec gained decision J and an
  "Implementation notes" section.

## Decisions made during the build

- **μ₀ = 0 instead of 25 (decision J, asked and confirmed).** With 25, every tag adds 25 to its item's strength, so
  the model favoured items with more tags, and a draw between two unknown items moved them apart. TagRank had the
  same bias. With 0, affinity is μ itself, with no centring.
- **The recent-matchups rule is soft.** A last pass allows recent items again rather than answering `409` in a small
  pool. The already-compared rule is never relaxed.
- **Broader stale marking.** A tag merge or delete marks every user with a comparison touching that tag, including a
  tag that was always shared and so never had an affinity.

## Tests

977 passing, up from 912.

- New: 13 model tests, 32 service tests and 15 integration tests, plus schema and query-parsing tests. Existing tests
  changed only for the new include shape and schema version.
- **Covered:** the spec's acceptance list. That includes rebuild = incremental, exact undo, stale marking on merges
  and deletes matching a full rebuild, and exclusions.
- **Matchmaking guarantees:** no repeated pairs, no recent items while others exist, no videos, and filters and saved
  searches respected.
- **Convergence acceptance:**
  - Setup: 60 synthetic items and a hidden deciding tag, averaged over 5 fixed seeds.
  - Result: matchmaking learns the deciding tag in **5** comparisons on average; random pairs take **11.6**.

## Bugs found and fixed

- **Matchmaking fallback (feature code).** The last-chance pass ran once and could take the random-exploration branch,
  or pick the single most uncertain anchor even when it had nothing left to compare with. So it answered `409` while
  a valid pair existed. It now never explores, and tries every sampled anchor against the whole pool.
- **Convergence test bias (test code).** The deciding tag sorted first by name, and ties on lower bound go by name,
  which flattered matchmaking. It's now named to sort last.

## Notes and follow-ups

- **Pool cost.** Each matchup loads every matching row and its tags. That's fine for the local library; a
  Hydrus-sized one will want a cached pool or sampling in SQL.
- **The real library can barely rank yet.** In `db/media.sqlite3`, only 2 of 701 media have 3 or more tags, so
  matchups will mostly answer `409` until more media is tagged (or the 3-tag minimum, `MIN_POOL_TAGS`, is lowered).
- **Audit warnings.** `npm audit` reports 4 issues, in `glob`, `minimatch` and `tar`. They were already there; none
  are in `openskill`.
- The comparison app itself, video comparisons, ratings as evidence, a discovery sort and the "heat" idea stay Out of
  Spec.

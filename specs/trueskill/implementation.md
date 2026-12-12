# Implementation Plan: Tag ranking (OpenSkill)

Implements `specs/trueskill/claude-spec.md`. Migration 10 adds `Comparisons`, `TagAffinities`, `RankExclusions` and
`RankState`. The model wraps the `openskill` package. A new `/rank` router serves matchups, comparisons, affinities,
exclusions, rebuilds and agreement. `GET /media` gains `sort=rank` and `include=rank`.

The main session does all of it. The steps share types and build on each other, so there's no independent parallel
work to hand to subagents. Progress goes in `specs/trueskill/progress.md` and the wrap-up in `summary.md`.

## Decisions

| Topic | Decision |
| --- | --- |
| Package | `openskill` 5.0.1, MIT, ships CommonJS (`require` export), so it works with the project's `"module": "commonjs"`. Default model, Plackett–Luce. Ties are equal ranks. |
| Prior | μ₀ = 0 (decision J), σ₀ = 25/3, β = 25/6, τ = 25/300. Passed explicitly on every call, so a package default change can't move them. `MODEL_VERSION = 1`. |
| Where the model lives | `service/rankModel.ts`: constants and pure functions (apply one comparison to an in-memory map, predict a win). No database, so it's unit-tested directly, and rebuild and incremental updates share one code path. |
| Rank score | One SQL expression (`rankScoreSQL` in `repository/rank.ts`), used by `GET /media`, `GET /media/:id`, matchups and agreement, so there's one definition. `SUM(COALESCE(mu, 0)) / COUNT(*)` over the media's eligible tags, `NULL` when none of them has an affinity. |
| Exclusion matching | The same rule in SQL and in TypeScript: the pattern equals the tag name, or the pattern ends in `:` and the name starts with it. In SQL the prefix test is `substr(name, 1, length(pattern)) = pattern`, not `LIKE`, because tag names contain `_` and `%`. |
| Exclusion patterns | Normalized with `normalizeTag`. A leading `-` is rejected, as for tag names. At most 200 patterns, de-duplicated. |
| `include` | Becomes a comma list, `include=user,rank`, in either order. The 400 message names both values. |
| Includes on `GET /media/:id` | `include=rank` works there too, for consistency with `include=user`. |
| Matchup pool | The `GET /media` filters plus `search=<id>`, laid over the saved query the same way as `runSearch`. `sort` and `count` are dropped, and `is_video=false` is forced; `is_video=true` gives an empty pool, so `409`. `include` and `apps` shape the two returned nodes. |
| Recent matchups | Kept in memory per database connection and user (a `WeakMap` keyed by the db), so tests with separate databases can't see each other's. 20 matchups, 40 media IDs. |
| "While other choices exist" | The spec's step 4 answers `409` after 5 failed tries, but its acceptance only bans recent items "while other choices exist". So after the 5 tries, one last pass relaxes the recent-matchups rule (never the already-compared rule) before answering `409`. Otherwise a small pool would `409` all the time. Recent items are also avoided as anchors when the sample has others. |
| Randomness | `getMatchup` takes an optional `{ random, epsilon }`. Routes use `Math.random` and ε = 0.1. Tests pass a seeded generator. |
| Rebuild | Loads every comparison and the eligible tags of every media item involved in two bulk queries, replays them in memory, then replaces the user's `TagAffinities` rows and resets `RankState`. Comparisons whose media no longer exists are skipped. All in one transaction. |
| Freshness | `ensureFresh(db, user)` rebuilds when `RankState.stale = 1` or `modelVersion ≠ MODEL_VERSION`. It's called by every `/rank` route that reads or writes affinities, and by `GET /media` and `GET /media/:id` when `sort=rank` or `include=rank`. |
| Stale marking on tag changes | Before a merge or delete changes any links, mark stale every user with a comparison whose left or right media has the old or surviving tag. That's broader than "users with affinities for it": it also catches a tag that was always on both sides (so it never got an affinity) and might stop being shared after a merge. Affinity rows for a deleted or merged-away tag are deleted. |
| Renames that rewrite exclusions | A plain rename changes no affinities: the tag ID is the same, and the rewritten pattern still names it. A merge rewrites the old name to the surviving one. That can newly exclude the surviving tag, so users whose patterns change are marked stale too. |
| Media merge | No media merge exists yet. `mergeRankDataForMedia(db, fromID, toID)` implements decision F and is tested, ready for the near-match work, like the other cleanup functions. |
| Counters | `/rank` never touches `views`, `chances` or `picks` (decision A). |
| Limits | `count` on `/rank/comparisons` and `/rank/tags`: default 50, at most 1,000. On `/rank/agreement`: default 10, at most 100. |

### Schema (migration 10)

```sql
CREATE TABLE Comparisons (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    userID INTEGER NOT NULL REFERENCES Users(id),
    leftMediaID INTEGER NOT NULL REFERENCES Media(id),
    rightMediaID INTEGER NOT NULL REFERENCES Media(id),
    result TEXT NOT NULL CHECK (result IN ('left', 'right', 'draw')),
    createdAt INTEGER NOT NULL,
    CHECK (leftMediaID <> rightMediaID));
CREATE INDEX idx_comparisons_user ON Comparisons(userID, id);
CREATE INDEX idx_comparisons_pair ON Comparisons(userID, leftMediaID, rightMediaID);
CREATE INDEX idx_comparisons_left ON Comparisons(leftMediaID);
CREATE INDEX idx_comparisons_right ON Comparisons(rightMediaID);
CREATE TABLE TagAffinities (
    userID INTEGER NOT NULL REFERENCES Users(id),
    tagID INTEGER NOT NULL REFERENCES Tags(id),
    mu REAL NOT NULL, sigma REAL NOT NULL,
    comparisons INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (userID, tagID));
CREATE INDEX idx_tagaffinities_tag ON TagAffinities(tagID);
CREATE TABLE RankExclusions (userID INTEGER NOT NULL REFERENCES Users(id), pattern TEXT NOT NULL,
    PRIMARY KEY (userID, pattern));
CREATE TABLE RankState (userID INTEGER PRIMARY KEY REFERENCES Users(id), modelVersion INTEGER NOT NULL,
    stale INTEGER NOT NULL DEFAULT 0);
```

These add three indexes to the spec's schema: `left` and `right` serve the stale-marking and media cleanup queries,
and `tag` serves tag deletion.

### Response shapes

```jsonc
// GET /rank/matchup
{ "left": { /* MediaNode, plus user / rankScore if included */ }, "right": { ... }, "winProbability": 0.62 }
// POST /rank/comparisons (201), each item of GET /rank/comparisons, DELETE /rank/comparisons/latest (200)
{ "id": 12, "left": 7, "right": 9, "result": "left", "createdAt": 1765400000000 }
// each item of GET /rank/tags
{ "name": "elf", "affinity": 3.1, "sigma": 4.2, "lowerBound": -9.5, "comparisons": 14 }
// GET /rank/agreement
{ "items": 42, "correlation": 0.61,
  "aboveModel": [{ "mediaID": 7, "rating": 5, "rankScore": -1.2, "residual": 0.71 }], "belowModel": [ ... ] }
// GET /rank/exclusions
{ "patterns": ["meta:", "tagme"] }
```

## Steps

### Step 1: model (`service/rankModel.ts`, `entity/rank.ts`)

- `npm install openskill@5.0.1`.
- Constants: `MU0`, `SIGMA0`, `BETA`, `TAU`, `MODEL_VERSION`, `EPSILON`, `ANCHOR_SAMPLE` (200), `OPPONENT_SAMPLE` (50),
  `RECENT_MATCHUPS` (20), `MATCHUP_TRIES` (5), `MIN_POOL_TAGS` (3), `LOWER_BOUND_Z` (3).
- `applyComparison(affinities: Map<number, Affinity>, leftTagIDs, rightTagIDs, result)`:
  1. Remove shared tags.
  2. If either side is then empty, return.
  3. Otherwise rate with ranks `[0, 1]`, `[1, 0]` or `[0, 0]`, write the new (μ, σ) back, and add 1 to each
     tag's `comparisons`.
  
  It mutates the map, so a rebuild is a loop over it.
- `winProbability(affinities, leftTagIDs, rightTagIDs)`: `predictWin` on the non-shared tags, unknown tags at
  (μ₀, σ₀).
- `meanSigmaSq(...)`, `isExcluded(name, patterns)` and `normalizePattern(raw)`.
- `entity/rank.ts`: `Affinity`, `ComparisonResult`, `Comparison`, `TagAffinityView`, `Agreement`.

### Step 2: schema and repository (`repository/schema.ts`, `repository/rank.ts`)

- Migration 10, `CURRENT_VERSION = 10`.
- `repository/rank.ts`, with plain SQL and bound values, chunked `IN` lists via `util/chunk.ts`. Nothing here opens a
  transaction.
  - Comparisons: insert, list newest first, latest, delete by id, all for a user in id order, the media a user has
    compared with a given media item, and repoint or delete for a media merge.
  - Affinities: read for tag IDs, read all for a user, upsert many, replace all for a user, delete for a tag, and
    list for `/rank/tags` with the exclusion predicate and fixed `ORDER BY` text per order.
  - Exclusions: get, replace, rename pattern (handles a user who already has the new pattern), and the user IDs whose
    patterns name a tag.
  - State: get, upsert, mark stale for user IDs, and the users with comparisons touching any of these tags (or these
    media).
  - Eligible tags: `getEligibleTagsForMedia(db, userID, mediaIDs) → Map<mediaID, { id, name }[]>`.
  - Rank scores: `rankScoreSQL(mediaIDExpr)` returns `{ sql, params(userID) }`, and `getRankScores(db, userID, mediaIDs)`
    returns a `Map`.
  - `deleteRankDataForUser`.

### Step 3: service (`service/rankService.ts`)

- `ensureFresh` and `rebuild`.
- `recordComparison`: validates the body, then in one transaction runs `ensureFresh`, inserts the comparison, and
  applies it incrementally.
- `listComparisons` and `undoLatest` (delete, then rebuild, in one transaction).
- `listTagAffinities`, and `getExclusions` / `putExclusions` (replace, then rebuild).
- `getMatchup` (pool, anchor, opponent, retries, relaxed pass, recent list).
- `getAgreement`: Spearman with average ranks for ties, percentile residuals, and lists of at most `count` with
  residual > 0 and < 0.
- Hooks for other services, each running inside the caller's transaction:
  - `onTagRenamed(old, new)`
  - `beforeTagMerged(oldID, oldName, survivorID, survivorName)`
  - `beforeTagDeleted(tagID)`
  - `onMediaDeleted(mediaID)`
  - `mergeRankDataForMedia(from, to)`
  - `deleteRankDataForUser(userID)`

### Step 4: wiring

- `service/tagService.ts`: call the tag hooks in `renameOrMergeTag` (before `moveTagLinks`) and `removeTag` (before
  `deleteTag`).
- `service/userMediaService.ts`: `deleteUserDataForMedia` calls `onMediaDeleted`, and `deleteUserDataForUser` calls
  `deleteRankDataForUser`.
- `entity/mediaSearch.ts`, `util/queryParams.ts`: add `'rank'` to sorts, and parse `include` as a comma list into
  `MediaIncludes.rank`.
- `repository/media.ts`: `getMedia` gains a `withRank` flag. The rank-score column and its parameters go first,
  because the select list comes before the join in the SQL text. `ORDER BY rankScore IS NULL, rankScore DESC, Media.id`.
- `service/mediaService.ts`: run `ensureFresh` before rank sorts and includes; add `rankScore` to nodes in
  `searchMediaNodes`, `getMediaDetail` and a new `getMatchupNodes` helper.
- `routes/rank.ts` and its mount in `app.ts` (`/rank`, behind `requireDatabase`; `authenticate` on every route).
- `routes/media.ts`: update the parameter comments.

### Step 5: tests

- **Unit: `rankModel`.**
  - Shared tags don't move.
  - A draw between equal unknowns changes no μ.
  - A draw pulls a stronger and a weaker side together.
  - A win raises the winner's tags and lowers the loser's.
  - A side left with no tags changes nothing.
  - `winProbability` is 0.5 for unknowns and favours the higher Σμ.
  - Exclusion matching handles names, prefixes, and names containing `_` and `%`.
- **Unit: `schema`.** Version 10: the four tables, the indexes, and the CHECKs (including left ≠ right). Migrating a
  version-9 database to 10 keeps every existing row.
- **Unit: `rankService`** (`insertTestMedia`, `insertTagLink`, `insertTestUser`).
  - Incremental updates match a rebuild.
  - Undo restores the exact affinities.
  - Exclusions change updates and rank scores.
  - Stale marking on merges and deletes, and the next read matches a full rebuild.
  - A `modelVersion` mismatch rebuilds.
  - Media delete: comparisons are kept and skipped. Media merge: comparisons are repointed and self-pairs dropped.
  - User delete removes all rank data.
  - Rank score is the mean over eligible tags with unknown tags at 0, and `null` when no tag has an affinity.
  - Agreement: correlation, `null` below 10 items, and the residual lists.
  - **Convergence acceptance:**
    - Setup: a synthetic library of 60 items, each with 4–6 tags out of 20, and a hidden "decider" tag that wins
      every comparison it's in.
    - Method: with a seeded generator, count comparisons until the decider tops `/rank/tags`, with ε = 0.1 and with
      ε = 1.
    - Pass condition: matchmaking takes fewer comparisons, averaged over several seeds.
  - Matchmaking: never a compared pair; never a recent item while others exist; a relaxed fallback in a tiny pool;
    `409` for a pool under 2; never videos.
- **Integration: `rank.test.ts`** (fixture app, fixture users and tags).
  - Every route works and returns the right shapes and status codes: `400` for bad bodies, `404` for unknown media or
    another user's `search`, `409` when no pair can be made.
  - Users can't see each other's data.
  - No route changes `views`, `chances` or `picks`.
  - Tag rename and merge through `/tags` rewrite exclusions.
  - `GET /media?sort=rank` and `include=rank`, alone and with `include=user`, and through a saved search.
  - `GET /media/:id?include=rank`.
- **Existing tests:** update the include error message and the schema version if any test checks them.

### Step 6: docs

- `README.md`:
  - A `/rank` section with the routes, body shapes and error codes.
  - `sort=rank` and `include=rank` on `GET /media`.
  - The roadmap row set to ✅ and linked to the spec.
- Spec: an "Implementation notes" section listing where the build differs (the relaxed recent rule, `include` as a
  comma list, `include=rank` on `GET /media/:id`, the extra indexes, and the broader stale marking).

### Step 7: verification

- `npm run build` and the full suite pass.
- Migrate a copy of `db/media.sqlite3` to 10.
- Run the app against that copy, make a few comparisons through `/rank`, and check that `GET /media?sort=rank`
  orders by the result.
- Write `progress.md` and `summary.md`.

## Risks

- **Pool size.** The pool loads every matching row with its tags on each matchup request. That's fine for the local
  library; a Hydrus-sized library will want a cached pool or sampling in SQL. This is noted in the summary, not
  built now.
- **Rebuild cost.** It's O(comparisons × tags) and inline. If it gets slow, the spec already says to move it to a
  background job.
- **Stochastic test.** The convergence test averages over fixed seeds, so it's deterministic. If its margin is thin,
  increase the seeds rather than loosening the assertion.

*Proposed by Claude, based on the TagRank analysis in [research.md](research.md), revised after User Data
([specs/13-user-data](../13-user-data/spec.md)) was built, and revised again after the discussion in
[tracking-user-preference.md](../ideas/tracking-user-preference.md). All open questions have been decided; the
decisions are recorded at the end. Built: see [implementation.md](implementation.md), [summary.md](summary.md) and the
Implementation notes below.*

Now that user data is in place, ICB should be able to learn which tags each user likes by showing them two media
items and asking which one they prefer. This is the idea behind TagRank (a Hydrus script): each media item is treated
as a team whose players are its tags, and a skill-rating system (TrueSkill or one of its relatives) updates a rating
for every tag after each choice. ICB calls that per-tag value the user's **affinity** for the tag. Tag affinities can
then rank media the user has never compared.

TagRank shows the idea works, but it has several problems that this design should fix rather than copy:

- Tags on both images are always scored as wins, which pushes very common tags to the top.
- Matchups are uniformly random, so evidence is spread thin and most tags stay uncertain.
- Draws are thrown away.
- The comparison log is never replayed, so the per-tag values can't be rebuilt when tags change.
- The file ranking sums tag values, so it mostly follows how many tags a file has.

In User Data's terms this is a **feature of its own** (tier 3): it needs logic on the server, so it gets its own
tables and routes rather than being stored as app data.

## Prerequisites

- **User data** (specs/13-user-data) is in place. Everything here belongs to a user, and every route is protected by
  `authenticate`. `/media` and `/tags` already require a token in multi-user mode.
- **The `chances` counter** (decision H), built in [specs/14-chances](../14-chances/spec.md), before the rest of this
  spec.
- No change to tags or media is needed; affinities are keyed by `Tags.id` and comparisons by `Media.id`.

## Naming

- **rating** stays reserved for the user's 0–5 star rating (User Data's Q1). This feature never says "rating".
- **affinity** is a user's learned preference for a tag. It replaces "skill", TrueSkill's own term, which this spec
  uses only when talking about the rating library itself.
- **rank score** is a media item's derived score. Plain "score" isn't used, so it can't be confused with a tag's
  lower bound or with a star rating.

## Concepts

- **Comparison:** one answer from a user: two media items and a result (`left`, `right`, or `draw`). Comparisons are
  the **source of truth**. They are never edited, only added, or removed by undo.
- **Tag affinity:** the model's (μ, σ) pair per user per tag, plus how many comparisons have changed it. Affinities
  are a **cache** derived from comparisons and can be rebuilt by replaying them in order at any time.
    - `affinity` is μ, and every tag **starts at 0** (decision J). So 0 is neutral, positive means the user tends to
      pick media with this tag, and negative means they tend to pass on it. A typical tag sits near 0.
    - `sigma` (σ) is how uncertain the model still is. It starts at σ₀ and shrinks with every comparison the tag
      takes part in.
- **Lower bound:** `affinity − 3σ`, the conservative estimate. It is used **only to order lists of tags**, so a tag
  with one lucky win can't top the list. It is never used to score media: for media, an unknown tag should count as
  neutral, not as disliked (see Media scoring). A tag that has never been compared has a lower bound of −3σ₀ = −25.
- **Excluded tags:** a per-user list of tag names and namespace prefixes (e.g. `source:`) that take no part in
  ranking. Excluded tags are ignored by updates, matchmaking, and scoring.
- **Eligible tags** of a media item: its current tags minus the user's excluded tags.
- **Stale affinities:** a user's affinities are marked stale when something they depend on changes outside a
  comparison (see Rebuilds). Stale affinities are rebuilt before they're next read.

## Affinity rules

The model is **OpenSkill** (the Weng–Lin model, `openskill` package; decision 1), not TrueSkill, with its default
**Plackett–Luce** model. A draw is a tie in rank (`[0, 0]`); there is no draw-probability parameter. Model parameters
are stored as constants in one module so they're easy to tune: **μ₀ = 0** (decision J), and the package's defaults
σ₀ = 25/3, β = σ₀/2, τ = σ₀/100. Changing any of them bumps `modelVersion`.

Why μ₀ = 0: a team's strength is the sum of its tags' μ. With TagRank's μ₀ = 25, every tag adds 25, so the model
favours whichever item has more non-shared tags before it has any evidence, and even a draw between two items whose
tags are all unknown moves them apart. With μ₀ = 0 an unknown tag adds nothing: unknown items predict 50/50, and a
draw between them changes no μ. When both items have the same number of tags, the two choices give identical
results.

To apply a comparison between items L and R:

1. Take the eligible tags of each item **as they are now** (see decision 2).
2. **Remove tags that are on both items.** They cancel out of the comparison and carry no information about the
   result.
3. If either side is left with no tags, store the comparison but change no affinities.
4. Otherwise rate the two teams: ranks `[0, 1]` for a win, `[0, 0]` for a draw. Tags without an affinity start at
   (μ₀, σ₀).
5. Write the new affinities and increment each changed tag's comparison count.

Comparisons are only evidence about tags. A user's star ratings and reactions don't feed tag affinities (decision C).
Keeping them out also means star ratings can be used to **check** the model (see Agreement with ratings).

### Rebuilds

New comparisons are applied incrementally. A **full rebuild** deletes the user's affinities and replays all of their
comparisons, oldest first. A rebuild is O(comparisons × tags per item), milliseconds for thousands of comparisons.

Rebuilds happen in two ways:

- **Inline**, for changes the user makes to their own ranking data: undoing a comparison, changing their excluded
  tags, or calling `POST /rank/rebuild`. The route answers once the rebuild is done.
- **Marked stale**, for changes made elsewhere that can touch many users (decision E):
    - a tag is renamed into another (merged) or deleted: every user with affinities for it is marked stale, in the
      same transaction as the tag change;
    - the model parameters change: the stored `modelVersion` no longer matches the constant in code.

  Any route that reads or updates affinities (`/rank/*`, and `GET /media` with `sort=rank` or `include=rank`) first
  rebuilds the caller's affinities if they're stale or their `modelVersion` doesn't match. Tag routes never wait on a
  rebuild.

If inline rebuilds stop being fast, move them to a background job like the thumbnail warm-up.

Adding a tag to a media item or removing one does **not** mark affinities stale. Affinities drift slightly from a true
replay until the next rebuild, and `POST /rank/rebuild` lets a client force one.

### Counters

A comparison is a choice in the sense User Data uses for `picks` (its examples include "picking it in a comparison
game"), so both items had a chance to be picked. **The client updates the core counters**, through
`PATCH /user/media`, like every other app (decision A). `/rank` never touches them. The comparison app should send:

- `left` or `right`: `views` +1 and `chances` +1 for both items, `picks` +1 for the winner.
- `draw`: `views` +1 and `chances` +1 for both items, no picks.
- skip (decision 5): `views` +1 and `chances` +1 for both items, no picks. Nothing goes to `/rank`.

Counters only go up, so if the client sends counts per comparison, an undone comparison stays counted. A client that
batches its counts, as Session does at the end of a session, can leave undone comparisons out instead.

## Change to User Data: `chances`

Specified and built separately, in [specs/14-chances](../14-chances/spec.md) (decision H). In short: `views` counts
every time any app shows a media item, so it stays the cumulative exposure count, and the new `chances` counter
counts only the showings where the user could pick the item. The pick rate is `picks / chances`. `GET /media` can
filter and sort by `chances`, and saved searches can store it.

## Matchmaking

The goal is to pick pairs whose answer teaches the most: pairs that involve uncertain tags and whose predicted result
is close to a coin flip.

**Candidate pool** (decision B): mounted images (never videos) with at least 3 eligible tags, narrowed by any of the
`GET /media` filters (`tags`, `name`, `extension`, `reaction`, `rating`, `picks`, `views`, `chances`, …) or by a
saved search, `search=<id>`. Parameters given alongside `search` override the saved ones, as in
`GET /search/:id/media`. `sort` and `count` are ignored, and `is_video=true` gives an empty pool. If the pool has fewer
than 2 items, answer `409`.

A typical pool is `reaction=like,none`, which keeps disliked media out of matchups.

**Picking a pair:**

1. **Exploration:** with probability ε = 0.1, pick a uniformly random pair from the pool, then go to step 4. This
   keeps the affinities from narrowing in on one part of the library.
2. **Anchor:** sample up to 200 items from the pool and pick the one whose eligible tags have the highest mean σ².
   Tags without an affinity count as σ₀². Break ties randomly.
3. **Opponent:** sample up to 50 other items. Drop any that:
   - the user has already compared with the anchor (in either order, in any session),
   - were shown in the last 20 matchups for this user (kept in memory, per user),
   - would leave either side with no tags once shared tags are removed.

   For each remaining item, compute the predicted win probability `p` on the non-shared tags, with the model's own
   win prediction (the package's `predictWin`, which for two teams is Φ((Σμ_L − Σμ_R) / √(2β² + Σσ²))). Pick the one
   that maximizes `(1 − |2p − 1|) × (mean σ² of the non-shared tags of both items)`:
   close matches between uncertain teams.
4. Put the two items in random left/right order. If no valid opponent was found, retry from step 1 up to 5 times,
   then answer `409`.

Sample sizes and ε are constants alongside the model parameters.

## Media scoring

A media item's **rank score** is the **mean affinity of its eligible tags**, where a tag with no affinity yet counts
as **0 (neutral)**. An item none of whose eligible tags has an affinity has no score (`null`).

Why this form:

- **Unknown is neutral, not disliked.** An earlier draft averaged μ − 3σ over the item's tags. That made an item with
  mostly unfamiliar tags rank low because the model knew little about it, not because the user disliked it, which
  defeats the main use of the rank score: a guess about media the user hasn't rated yet. The lower bound stays where
  caution belongs, in tag lists.
- **No extra weighting by certainty.** Each μ is already the model's best estimate, pulled toward μ₀ when evidence is
  thin. Weighting tags by 1/σ² on top of that would let well-measured neutral tags drown out a strong preference that
  has less evidence behind it.
- **A mean, not a sum,** so the score does not grow with the number of tags. Counting unknown tags as 0 means an item
  that's mostly unexplored stays close to neutral.

Sorting by the summed-μ win probability, as TagRank does, is the same as sorting by Σμ (see research.md), so there's
no reason to do a pairwise sort.

Ranking goes through `GET /media` (decision 3), next to the existing user-data sorts:

- `sort=rank` orders by rank score, highest first, with `null` scores last (like `sort=rating`), then by ID.
- `include=rank` adds `rankScore` (a number or `null`) to each media node. It can be combined with `include=user`.

Both work with every other `GET /media` parameter, and saved searches can store `"sort": "rank"`, with no extra work.
`include` is still not stored in saved searches. There is no separate `GET /rank/media`.

### Agreement with ratings

Star ratings don't feed affinities, so they are an independent check on whether the affinities have learned anything
(decision I). `GET /rank/agreement` compares the two over the caller's media that have both a star rating and a
non-null rank score:

- **`correlation`**: the Spearman rank correlation between rating and rank score. Near 1 means the tags predict the
  user's ratings well; near 0 means they don't (yet). `null` when fewer than 10 items qualify.
- **Where they disagree.** Each item gets a **residual**: its rating's percentile rank minus its rank score's
  percentile rank, both within the qualifying items, with ties given their average rank.
    - `aboveModel`: the largest positive residuals, media the user rates **higher than its tags predict**. Something
      about these items isn't captured by their tags (a "this file in particular" effect), or they're missing tags.
    - `belowModel`: the most negative residuals, media that is **the user's type on paper** but rated lower.

Reactions are not used here. They are a different signal from ratings (see the idea doc) and stay out of this feature.

## Schema

One migration adds the four tables below. The `chances` column (decision H) was added separately, by migration 9.

```sql
CREATE TABLE Comparisons (
    id INTEGER PRIMARY KEY AUTOINCREMENT,      -- also the replay order
    userID INTEGER NOT NULL REFERENCES Users(id),
    leftMediaID INTEGER NOT NULL REFERENCES Media(id),
    rightMediaID INTEGER NOT NULL REFERENCES Media(id),
    result TEXT NOT NULL CHECK (result IN ('left', 'right', 'draw')),
    createdAt INTEGER NOT NULL);
CREATE INDEX idx_comparisons_user ON Comparisons(userID, id);
CREATE INDEX idx_comparisons_pair ON Comparisons(userID, leftMediaID, rightMediaID);

CREATE TABLE TagAffinities (
    userID INTEGER NOT NULL REFERENCES Users(id),
    tagID INTEGER NOT NULL REFERENCES Tags(id),
    mu REAL NOT NULL, sigma REAL NOT NULL,     -- mu is the affinity; every tag starts at (0, 25/3)
    comparisons INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (userID, tagID));

CREATE TABLE RankExclusions (
    userID INTEGER NOT NULL REFERENCES Users(id),
    pattern TEXT NOT NULL,                     -- a normalized tag name, or a prefix ending in ':'
    PRIMARY KEY (userID, pattern));

CREATE TABLE RankState (
    userID INTEGER PRIMARY KEY REFERENCES Users(id),
    modelVersion INTEGER NOT NULL,             -- the model constants the affinities were built with
    stale INTEGER NOT NULL DEFAULT 0);         -- 1 when the affinities must be rebuilt before use
```

A user with no `RankState` row has no affinities yet; the first comparison or rebuild creates it.

## Keeping data consistent

`PRAGMA foreign_keys` is off, so services clean up after themselves, as the tag and user data services already do.

**Tags.** In the same transaction as the tag change, in `tagService`:

- **Renamed** (to a new name): affinities are keyed by tag ID and don't change. Exclusion patterns that name the tag
  are rewritten to the new name, the same way `renameTagInSavedSearches` rewrites saved searches (decision D).
- **Merged** into another tag: exclusion patterns are rewritten to the surviving name (and de-duplicated), and every
  user with affinities for either tag is marked stale.
- **Deleted**: its `TagAffinities` rows are deleted, and the affected users are marked stale. Exclusion patterns
  naming it are kept. They match nothing, like a deleted tag in a saved search.

Namespace prefixes (`source:`) are never rewritten.

**Media** (decision F). Nothing deletes or merges media yet; these rules are for when something does.

- **Deleted:** comparisons that point at it are **kept** and skipped during replay, so the user's history isn't
  rewritten. `deleteUserDataForMedia` marks the affected users stale.
- **Merged** (the near-match duplicates work): comparisons are pointed at the surviving item. A comparison that would
  then have the same item on both sides is deleted. Affected users are marked stale.

**Users.** `deleteUserDataForUser` also deletes the user's comparisons, affinities, exclusions and `RankState`.

## Routes

A new router, `/rank`, behind `requireDatabase` and `authenticate`. All data is the caller's own.

- `GET /rank/matchup` returns `{ left: MediaNode, right: MediaNode, winProbability: number }`. `winProbability` is the
  predicted chance that `left` wins; the client may hide it. The pool parameters are described under Matchmaking.
  `include=user` and `include=rank` work as on `GET /media`. Responds `409` if no pair can be made, and `404` for a
  `search` ID that isn't the caller's.
- `POST /rank/comparisons` takes `{ "left": <mediaID>, "right": <mediaID>, "result": "left" | "right" | "draw" }`,
  stores it, updates affinities, and answers `201` with the stored comparison. It doesn't change counters. Responds `400` for a bad
  body or `left === right`, and `404` for unknown media. Any pair may be submitted, not only one `/rank/matchup`
  returned.
- `GET /rank/comparisons?count=<n>` returns the caller's comparisons, newest first (default 50).
- `DELETE /rank/comparisons/latest` undoes the caller's most recent comparison, rebuilds their affinities, and answers
  `200` with the removed comparison so the client can show that pair again. Responds `404`
  if there's nothing to undo. Unlike TagRank, undo works across sessions.
- `GET /rank/tags?count=<n>&order=confident|affinity|uncertain` returns
  `{ name, affinity, sigma, lowerBound, comparisons }` for eligible tags that have an affinity. `confident` (the
  default) orders by lower bound, highest first; `affinity` by affinity, highest first; `uncertain` by σ, highest
  first. Any order can be reversed with `&reverse=true`, which with `affinity` lists the tags the user likes least.
- `GET /rank/agreement?count=<n>` returns
  `{ items, correlation, aboveModel: [{ mediaID, rating, rankScore, residual }], belowModel: [...] }`, with up to `n`
  entries in each list (default 10). See Agreement with ratings.
- `GET /rank/exclusions` and `PUT /rank/exclusions` read and replace the caller's exclusion list
  (`{ "patterns": ["source:", "meta:", "tagme"] }`). Patterns are normalized like tag names. `PUT` rebuilds affinities
  and answers `204`.
- `POST /rank/rebuild` forces a rebuild and answers `204`.

`GET /media` gains `sort=rank` and `include=rank` (see Media scoring).

New users start with an empty exclusion list (see decision 4).

## The comparison app

The comparison UI will be a front-end app (decision G), for example with app ID `rank`. Like any app it can keep its
settings in `UserApps` (say, a default pool as a saved search ID) and its own records in app data. Comparisons and
affinities are **not** app data: they live in this feature's tables and are reached only through `/rank`. The app
updates the core counters itself (see Counters).

## Out of Spec

- The comparison app itself. These routes are what it would call.
- Video comparisons.
- **Star ratings and reactions as evidence** (decision C). A 5-star item against a 1-star item is effectively a
  comparison the user has already made, and could give new users a head start. For now comparisons stay the only
  source of truth, which also keeps ratings usable as a check on the model; this can be its own spec.
- **A discovery sort** that uses uncertainty on purpose (for example affinity + kσ), to bring forward media the model
  knows little about. Worth adding once rank scores are known to agree with ratings.
- **Combining rank score with rating or reaction** into one preference estimate (the "heat" idea in
  tracking-user-preference.md), and any use of reactions by this feature.
- Writing scores back to Hydrus or anywhere outside ICB.
- Importing TagRank's `comparisons.json`. That would need Hydrus file IDs mapped to ICB media through their hashes,
  which belongs with the Hydrus integration.
- Affinities for individual media, apart from their tags (a "this file in particular" term). Worth looking at once
  there is enough data to tell whether tag affinities alone rank well; `aboveModel` from `/rank/agreement` is the
  first place that effect would show up.

## Acceptance

- The migration adds the four tables, and existing data is untouched.
- A comparison where both items share tags leaves the shared tags' affinities unchanged.
- A draw changes affinities, and the two sides move toward each other.
- After any series of comparisons, a rebuild gives the same affinities as applying them one by one (to floating-point
  tolerance), as long as no tags were changed in between.
- Undo restores exactly the affinities from before the last comparison, including after a restart.
- No `/rank` route changes `views`, `chances` or `picks`.
- `/rank/tags` reports `affinity` as μ, starting from 0: a tag that has only won is above 0, one that has only lost is below 0,
  and `lowerBound` equals `affinity − 3 × sigma`.
- An item's rank score is the mean affinity of its eligible tags with unknown tags counted as 0: an item whose eligible
  tags are all unknown except one with affinity *a*, out of *n*, scores *a* / *n*. An item with no eligible tag that
  has an affinity scores `null`. Unknown tags never make a rank score negative on their own.
- Excluded tags and namespaces never appear in `/rank/tags`, take no part in updates, and are ignored by rank scores.
- `/rank/matchup` never returns a pair the user has already compared, or an item from the last 20 matchups, while
  other choices exist. It never returns a video, and respects `GET /media` filters and `search=<id>`.
- `GET /media?sort=rank` orders by rank score with unscored media last, and `include=rank` returns each item's score.
  A saved search with `"sort": "rank"` returns the same order.
- `/rank/agreement` returns a correlation near 1 in a seeded library where star ratings follow the same tag that
  decides every comparison, `null` with fewer than 10 qualifying items, and lists an item rated 5 stars whose tags
  all have negative affinity first in `aboveModel`. It ignores unrated and unscored media.
- Merging or deleting a tag marks the affected users stale without rebuilding during the tag request. Their next
  `/rank` or `sort=rank` request returns the same affinities a full rebuild would.
- Renaming or merging a tag rewrites exclusion patterns that name it.
- Changing `modelVersion` causes a rebuild on next use.
- In a seeded test library where one tag decides every answer, that tag reaches the top of `/rank/tags` in fewer
  comparisons with matchmaking than with ε = 1 (purely random pairs).
- Users can't see or change each other's comparisons, affinities, exclusions or saved-search pools.
- Tests use the users and tags in test/fixtures/README.md.

## Implementation notes

The build is planned in [implementation.md](implementation.md). Where it differs from, or adds to, the spec above:

- **The recent-matchups rule is soft.** When the five normal tries fail, a last pass allows items from the last 20
  matchups again and tries every sampled anchor against the whole pool. Without it, a small pool would answer `409`
  on every other request. The already-compared rule is never relaxed. The last pass never explores at random.
- **`include` is a comma list** on `GET /media` and `GET /media/:id`: `include=user,rank`, in either order.
  `include=rank` also works on `GET /media/:id` and on the nodes `GET /rank/matchup` returns.
- **Stale marking is broader.** A tag merge or delete marks every user with a comparison whose media has that tag (or
  the surviving tag), not only users with an affinity for it. A tag that was always on both sides never got an
  affinity, but a merge can stop it being shared. A merge also marks stale the users whose exclusions now name the
  surviving tag.
- **More indexes:** `Comparisons(leftMediaID)`, `Comparisons(rightMediaID)` and `TagAffinities(tagID)`, for the
  cleanup and stale-marking queries. Comparisons also have `CHECK (leftMediaID <> rightMediaID)`.
- **Limits:** `count` on `/rank/comparisons` and `/rank/tags` is at most 1,000; on `/rank/agreement`, at most 100.
  At most 200 exclusion patterns.

## Decisions

Each question raised while drafting this spec, and how it was decided. The spec above follows these.

### From the first draft

1. **OpenSkill, not TrueSkill.** OpenSkill (the Weng–Lin model) does the same job (teams, draws, win prediction)
   without TrueSkill's patents and trademark. Numbers won't match TagRank's exactly, which doesn't matter.
2. **Replay with current tags.** Fixing a tag improves affinities retroactively, the same choice saved searches made.
   Tags aren't snapshotted per comparison.
3. **`sort=rank` and `include=rank` on `GET /media`**, and no `GET /rank/media`. `/media` already depends on the
   caller through User Data's filters and `include=user`, and this lets saved searches sort by rank.
4. **No default exclusions.** New users start with an empty list. Revisit with the Hydrus integration, when tags in
   `source:` and `meta:` start arriving.
5. **Skips count as views and chances, and nothing else.** A skip ("no clear winner") isn't a draw and isn't sent to
   `/rank`. The client adds one view and one chance to both items through `PATCH /user/media`, since the user was
   offered both and picked neither. No skips table.

### Raised by User Data

- **A. The client updates the core counters**, through `PATCH /user/media`; `/rank` never touches them. A win or a
  draw counts a view and a chance for both items, and only a win counts a pick. A client that batches its counts can
  leave undone comparisons out.
- **B. The matchup pool** is any `GET /media` filter plus `search=<id>`, with `is_video=false` always applied.
- **C. Star ratings and reactions don't feed affinities** in this spec. Comparisons stay the only evidence, so
  ratings stay free to check the model (I).
- **D. Tag renames and merges rewrite exclusion patterns** in the same transaction, like saved searches. Deleted tags
  stay in the list.
- **E. Tag merges and deletes mark affected users stale**, and affinities are rebuilt on next use, not inside the tag
  transaction.
- **F. Comparisons are kept when media is deleted** (skipped in replay), and **repointed when media is merged**,
  deleting any that end up with the same item on both sides. User Data's merge rules (specs/13-user-data, Cleanup)
  need the matching edit.
- **G. The comparison UI is a front-end app**, with settings in `UserApps`. Comparisons and affinities stay in this
  feature's tables. User Data's `apps=session,trueskill` example should change so it doesn't suggest ranking is app
  data.

### Raised by tracking-user-preference.md

- **H. A `chances` counter in User Data.** Views that offered no choice don't count toward the pick rate, and `views`
  stays the cumulative count. The migration backfills `chances = views`, which is safe because no real database has
  used the counters yet. It ships first, as its own small User Data change.
- **I. `GET /rank/agreement` is included.** It's read-only, cheap, and the only way to tell whether rank scores are
  worth sorting by.

### Raised while planning

- **J. Every tag starts at μ₀ = 0, not 25.** Testing `openskill` showed that a non-zero μ₀ makes item strength grow
  with tag count (see Affinity rules). Affinity is μ itself, with no centring.

# TagRank research

An analysis of [TagRank](../../../../tagrank/), a Hydrus Client API script that learns which tags a user prefers
by asking them to pick the better of two images, over and over. This was written to decide what to carry over into
ICB once per-user data exists. The proposed design is in [claude-spec.md](claude-spec.md).

Everything lives in one file, `main.py` (about 750 lines). Most of it is Hydrus setup and help text; the parts that
matter are the `RatingSystem` class, the Qt `Window`, and the two run modes.

## Overview

TagRank is a pairwise-preference trainer that learns a rating for each **tag**, not each file. A second mode uses
those tag ratings to rank every file in the library.

1. **Startup** (`run_for_rank_tags`, `main.py:512`): runs the query in the `SEARCH_QUERY` file (one Hydrus predicate
   per line) with random sort. The default query asks for images with more than 5 tags, limited to 5,000. The file
   IDs it returns are the pool every matchup is drawn from.
2. **Compare loop** (Qt window):

   | Key | Action |
   |---|---|
   | Left / A | left image wins |
   | Right / D | right image wins |
   | Down / S | skip ("no clear winner"); nothing is recorded |
   | Backspace / R | undo the last comparison (this session only) |
   | O | open both files in the default external program |
   | Esc | save and quit |

3. **On exit:** writes `ratings.json` (`[tag, [mu, sigma]]`) and `comparisons.json` (`[winner_id, loser_id]`),
   prints the top 100 tags, and plots the normal distributions of the top 20.
4. **`--create_image_ranking`:** scores every file that has at least one rated tag, sorts them, and writes a
   `TagRankSort:<n>` tag to each file in Hydrus so the client can sort by that namespace.

## The rating system: TrueSkill, with tags as players

`process_result` (`main.py:178`):

- **A file is a team, and each of its tags is a player on that team.** A comparison is a two-team match: every tag on
  the winning file beats every tag on the losing file.
- It calls `trueskill.rate([winner_ratings, loser_ratings], ranks=[0, 1])` with the library's default environment:
  μ₀ = 25, σ₀ = 25/3 ≈ 8.33, β = σ₀/2, τ = σ₀/100, draw probability 10%.
- In TrueSkill a team's performance is the sum of its players' performances. One result is spread over every tag on
  the file, and a tag with a higher σ (less certain) moves further. Each tag on a 30-tag file moves less than each
  tag on a 6-tag file.
- A tag seen for the first time gets the default `Rating()` (μ = 25, σ ≈ 8.33).
- **Displayed score** = μ − 3σ (`trueskill_number_from_rating`, `main.py:463`): the usual conservative TrueSkill
  leaderboard number. Tags that have been seen less are held down until their σ shrinks.

### Tags on both files are always scored as wins

A tag on both images is entered as a player on both teams. The code applies the loser's update first, then
overwrites it with the winner's update (`main.py:188-200`), so a shared tag always ends up with a win.

- **This biases common tags upward.** A tag on nearly every file appears on both sides of most matchups and gains μ
  almost every time. The local data shows it: `source:collection` sits at **μ = 73.4**, far above every other tag
  (the next highest is about 54; the default is 25). That is almost certainly this artifact rather than a real
  preference.
- The author knew about this and left a comment about trying to exclude shared tags. Their worry was that very common
  tags (`1girl`) would then almost never be rated.
- The mathematically sound fix is to drop shared tags before calling `rate`. They cancel out of the difference between
  the two team sums anyway, so the comparison carries no information about them. A tag that is on almost every file
  *should* stay uncertain: it doesn't tell files apart.

### Draws are thrown away

Down/S is ignored completely. It isn't passed to TrueSkill and isn't written to `comparisons.json`, even though
TrueSkill supports draws (`ranks=[0, 0]`). There's a TODO about this.

### Undo

Undo works only within a session. Each comparison pushes the previous ratings of the tags it touched onto a stack;
undo pops that entry and the last row of the comparison list.

## How matchups are chosen

Pairing is uniformly random, and it's the weakest part of the design. `get_file_pair` (`main.py:137`):

```python
ids = random.sample(self.file_ids, k=2)
while tuple(ids) in self.used_file_pairs:   # retry up to 20 times
    ids = random.sample(self.file_ids, k=2)
```

- Two files are drawn uniformly from the pool (at most 5,000, already randomly chosen by Hydrus).
- `used_file_pairs` prevents repeats, but it lives only in memory: it isn't loaded from `comparisons.json`, so pairs
  repeat across sessions. It also stores ordered tuples, so `(a, b)` and `(b, a)` count as different pairs.
- If 20 retries in a row hit used pairs, the app quits. With 5,000 files this never happens in practice.
- There is no active matchmaking: nothing targets uncertain (high-σ) tags or close matchups. The TODO at
  `main.py:576` names the obvious next step: pick pairs whose predicted win probability is about 50%, so each answer
  carries the most information.

The local data shows the cost. 470 comparisons covered 781 different files (none appeared more than 3 times), and
402 of 891 tags still have σ > 8.2, meaning they've barely been touched. Random pairing over a large pool spreads the
evidence thin.

## The file ranking (`--create_image_ranking`)

`main.py:664` takes every file with at least one rated tag, makes it a team of its tags' ratings, and sorts with
`cmp_to_key(compare_two_teams)`. The comparator is the TrueSkill two-team win probability minus 0.5:

```
P(left wins) = Φ( (Σμ_left − Σμ_right) / sqrt(n·β² + Σσ²) )
```

1. **It's the same as sorting by the sum of μ.** The denominator is always positive, so P > 0.5 exactly when
   Σμ(left) > Σμ(right); σ never changes the order. The costly pairwise sort could be a plain
   `sorted(key=sum_of_mu)`.
2. **It favors files with many tags.** Every tag adds its μ, unrated tags count at the default 25, and almost every μ
   is positive, so the order mostly follows tag count rather than preference. A mean of μ (or of μ − 3σ) over rated
   tags only would mean much more.

It also writes tags one file per API call, after first deleting any old `TagRankSort:` tags, so it's slow on large
libraries.

## Other observations

- **Comparisons are write-only.** `comparisons.json` is never replayed, so ratings can't be rebuilt if tags are
  corrected, renamed, or merged, or if the rating rules change.
- **Meta tags are rated alongside content tags.** Namespaces such as `source:`, `success:`, `meta:`, and `collection:`
  absorb a lot of the signal; four of the top eight tags locally are from these namespaces.
- **Single user, local files.** Everything is in JSON files in the working directory; nothing is per-user.

## What to carry over

**Keep:**

- Files as teams of tag-players. It learns tag preferences from cheap binary choices, and the result applies to files
  that were never compared.
- TrueSkill-style (μ, σ) per tag, with μ − 3σ for display.
- A raw comparison log kept alongside the derived ratings.

**Change:**

- Make the comparison log the source of truth, per user, and treat ratings as a cache rebuilt by replaying it.
- Exclude shared tags from each update.
- Record draws.
- Choose matchups actively, and exclude pairs already in the stored log.
- Score files by a mean, not a sum.
- Let users exclude namespaces or tags from ranking.

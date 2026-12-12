# Chances

A third core counter for User Data ([specs/13-user-data](../13-user-data/spec.md)), split out of the tag ranking
spec ([specs/trueskill](../trueskill/claude-spec.md), decision H) so it can ship first. The reasoning is in
[tracking-user-preference.md](../ideas/tracking-user-preference.md).

## Why

`views` counts every time any app shows a media item, whether or not the user could pick it. That makes it the right
**cumulative exposure** count, but the wrong denominator for a pick rate: a slideshow that only displays an image adds
views without any chance of a pick, so `picks / views` understates how often the user chooses an item when they can.

## The counter

- `chances`: how many times an app has shown this media **in a way that let the user pick it**. A whole number,
  default `0`. Like `views` and `picks`, it only goes up, by atomic increments, and can't be rebuilt.

| Counter   | Counts                                            | Used for                         |
|-----------|---------------------------------------------------|----------------------------------|
| `views`   | every time any app shows the media                 | cumulative exposure, "most seen" |
| `chances` | every time it was shown and could have been picked | the denominator of the pick rate |
| `picks`   | every time the user picked it                      | the numerator of the pick rate   |

**Pick rate** is `picks / chances`, computed by clients; it isn't stored. An app that offers a choice increments
`views` and `chances` together. An app that only displays media increments `views` alone. ICB doesn't enforce
`picks ≤ chances` or `chances ≤ views`, since apps may send increments in separate requests.

## Changes

Each follows the existing pattern for `views` and `picks`:

- **Schema:** `chances INTEGER NOT NULL DEFAULT 0 CHECK (chances >= 0)` on `UserMedia`, with an index on
  `(userID, chances)`. Media with no `UserMedia` row reads as `chances: 0`.
- **Backfill:** existing rows get `chances = views`. No real database has used the counters yet, so this only touches
  development data.
- **`PATCH /user/media`** accepts `inc: { chances }`, with the same rules as `views` and `picks`: a whole number from
  1 to 10,000, never set directly or decreased.
- **Reads:** `GET /user/media`, `GET /user/media/:mediaID`, the `PATCH /user/media` response, and `include=user` on
  `GET /media` and `GET /media/:id` all return `chances`.
- **`GET /media`** gains a `chances=` filter (the same forms as `picks=`: `3`, `3-10`, `3-`, comma lists ORed) and
  `sort=chances` (descending, ties by id).
- **Saved searches** can store `chances` and `"sort": "chances"`, and `GET /search/:id/media` applies them.
- **Merges** (for when media can be merged): `chances` is summed, like `views` and `picks`.

## Session

Session (User Data's worked example, step 6) sends `inc: { views, chances, picks }`: one view and one chance for
every slide shown, since any shown slide could be liked, plus one pick for each liked slide.

## Out of Spec

- A stored pick rate, or a `sort=pickRate`. Clients compute it. A server-side sort can come later if an app needs one.
- Any change to the tag ranking feature. Its comparison app will send `chances` too, as its spec describes.

## Acceptance

- Migration 9 adds the column and index, sets `chances = views` on existing rows, and leaves every other value as it
  was. A fresh database migrates straight to version 9.
- `PATCH /user/media` with `inc: { chances: n }` adds `n`. Two concurrent increments both count. `chances` can't be
  set directly, decreased, or incremented by a non-positive, fractional or too-large amount (`400`). An unknown `inc`
  key still lists the allowed keys, now including `chances`.
- Every read listed above includes `chances`, `0` for media the user has never touched.
- `GET /media?chances=…` filters and `GET /media?sort=chances` orders correctly, with untouched media counting as 0.
- A saved search with `chances` and `"sort": "chances"` returns the same results as the equivalent `GET /media`.
- Existing tests still pass, updated only where they check the exact shape of user data.

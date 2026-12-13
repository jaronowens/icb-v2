*Drafted by Claude from [hydrus-integration.md](../ideas/hydrus-integration.md) and the follow-up discussion. This is
the first of two Hydrus specs: it covers linking to Hydrus and syncing tags and ratings for media both sides have.
Loaned media (browsing Hydrus files Mimi doesn't have, and "buying" them) is the next spec. The questions raised
while drafting, and their answers, are collected at the end.*

ICB (Mimi) has its own organization: media, tags, collections, users and user data. Hydrus is better at organizing a
large collection, and the user already keeps their files there. This spec lets the two share that organization
without Mimi depending on Hydrus: Mimi works the same with no Hydrus connection, and a sync only ever touches media
**both sides have**.

## Core model

**Matching is by hash.** A Media row's `imageHash` is the lowercase hex sha256 of the file, which is also Hydrus's
file hash. A Media row is **linked** when Hydrus has a file with the same hash in one of its local file domains (not
the trash). Linking needs no user action and adds no column to `Media`.

**Mimi keeps a record of what Hydrus looked like at the last sync.** For each linked media item, the record holds
its tags in each synced Hydrus tag service, and its Hydrus rating values. The record does two jobs:

1. **It shows which side changed.** A sync compares three things for each linked item: Mimi now, Hydrus now and the
   record. Whatever changed on one side since the last sync is copied to the other.
2. **It remembers where each tag came from.** Mimi keeps one merged set of tags per media item (`Media_Tags`, as
   now), while Hydrus keeps tags per service. The record knows which services had each tag, so removing a tag in
   Mimi removes it from the right Hydrus services.

**Rule for conflicts: Mimi wins.** Mimi owns its data. When both sides changed the same value since the last sync,
Mimi's value goes to Hydrus. Tags rarely conflict (see the sync rules), so in practice this decides ratings.

**Syncing is an explicit action.** Nothing syncs in the background on its own. The user starts a sync, can preview
it first, and gets a report of what changed.

## Connection

The connection is one setting for the whole server, stored as JSON under the `hydrus` key in `Settings`:

- `url`: the Hydrus Client API address, default `http://localhost:45869`
- `accessKey`: the Hydrus access key. Stored as is, like `jwtSecret`, and never returned by any route.
- `userID`: the **linked user**. Only this Mimi user's `rating` and `reaction` sync with Hydrus. Tags are shared by
  every user in Mimi, so tag sync doesn't depend on it.
- `tagServices`: the service keys of the Hydrus tag services to sync. Default: every local tag service (for the
  user's setup, `my tags` and `downloader tags`).
- `pushTagService`: the tag service that tags added in Mimi go to. Default `my tags`. It must be one of
  `tagServices`.
- `ratingService`: the numerical rating service that maps to `rating`, or `null` to not sync ratings. It must allow
  0 stars and have a maximum of 5, so values map one to one (the user's `score` service does).
- `reactionService`: the like/dislike service that maps to `reaction`, or `null`. `"like"` is `true`, `"dislike"` is
  `false`, and no reaction is `null` (the user's `favorites` service).

The access key needs these Hydrus permissions: search for and fetch files (3), edit file tags (2) and edit file
ratings (9). Saving the connection checks the key with `/verify_access_key` and reports any that are missing.

Tags sync in their **stored** form, not the display form with Hydrus siblings and parents applied. Stored tags make
the round trip exact: a tag Mimi removes is the same string Hydrus stores. The cost is that tags Hydrus adds through
parents don't appear in Mimi yet. A later spec will bring them in (see "Paving the way for display tags").

## Sync

A sync runs as a background job, like the thumbnail job, and reports progress in `GET /status` as `hydrusSync`.
Only one runs at a time. It covers every Media row, or the list of media IDs it's given.

For each batch of media:

1. Ask Hydrus for the metadata of their hashes (`/get_files/file_metadata`). A hash Hydrus doesn't have in a local
   file domain isn't linked and is skipped. Mimi media that Hydrus doesn't have is never sent to Hydrus here.
2. For each linked item, compare Mimi, Hydrus and the record, and work out the changes for both sides (rules below).
3. Send Hydrus its changes (`/add_tags/add_tags`, `/edit_ratings/set_rating`).
4. Apply Mimi's changes and update the record, in one transaction per batch. Tags go through the same code as
   `PUT /media/:id`, and ratings through the same function as `PATCH /user/media`, so everything else that reacts
   to those changes (tag ranking, for example) still does.

### Tag rules

For one linked item, let **M** be its tags in Mimi, **Hₛ** its current tags in Hydrus service *s*, and **Rₛ** the
record for service *s*. After every sync, Mimi's tags equal the union of the synced services' tags, so the record's
union **R** is also what Mimi had after the last sync. Tags are compared after Mimi's normalization (`normalizeTag`).

| Change since the last sync | Detected by | Result |
| --- | --- | --- |
| Added in Mimi | in M, not in R | Add to `pushTagService`, unless a synced service already has it |
| Removed in Mimi | in R, not in M | Delete from every synced service that has it now |
| Added in Hydrus | in some Hₛ, not in Rₛ | Add to Mimi |
| Removed in Hydrus | in Rₛ, not in Hₛ | Remove from Mimi if no synced service has it any more |

The only real conflict is a tag removed in Mimi and added to another Hydrus service since the last sync. Mimi wins,
so it's deleted from that service too. When both sides made the same change, nothing needs to be done.

### Rating rules

`rating` and `reaction` follow the same rule, each on its own, for the linked user only. With **M** the value in
Mimi, **H** the value in Hydrus and **R** the recorded value:

- Only Hydrus changed (M = R, H ≠ R): Mimi takes H.
- Only Mimi changed (H = R, M ≠ R): Hydrus takes M.
- Both changed to different values: **Mimi wins**, and Hydrus takes M.

### First sync

An item with no record yet has nothing to compare against, so both sides keep everything:

- Tags: Mimi gets every tag from the synced services, and tags only Mimi has go to `pushTagService`.
- Ratings: a value only one side has is copied to the other. If both sides have different values, Mimi wins.

The same applies to one part of the record after a setting changes: a newly synced tag service, a new
`ratingService` or `reactionService`, or a new linked user.

### Preview

A sync can run as a **dry run**: it does steps 1 and 2 and stops, changing nothing. Both kinds of run leave a
**report**: totals (media checked, linked, tags added and removed on each side, ratings changed on each side,
conflicts, items skipped) and the list of changes per media item. Only the last report is kept, in memory.

The report also counts **display-only tags**: tags in a linked item's display tags but not its stored tags, which
this spec doesn't sync. Hydrus returns both forms in the same metadata request, so this costs nothing, and it shows
how much a later display-tag spec would add.

### Paving the way for display tags

A later spec will bring Hydrus's display tags into Mimi, so tags implied by parents can be searched and can get tag
affinities. Tag ranking reads `Media_Tags` directly, so any tag placed there gets an affinity without changes to
ranking. How affinity should treat a parent and its child (one signal counted twice, or two related ones) is a
question for that spec or a ranking spec.

This spec keeps that path open in three ways:

1. **Where a tag came from lives in the record, never in `Media_Tags`.** `Media_Tags` stays one plain set. A later
   spec can add a record of display-only tags next to `HydrusTags` without changing `Media_Tags` or anything that
   reads it.
2. **The tag rules work from the record alone.** They're written against "the tags Hydrus had for this item at the
   last sync", not against `HydrusTags` itself, so the code that builds that set is the one place a later spec
   changes. Display-only tags will need different rules there: added to Mimi and removed with Hydrus as usual, but
   never sent to Hydrus, because they come from parents rather than from a service.
3. **The report counts display-only tags** (see Preview), so their size is known before that spec is written.

## Data and schema

Migration 2 adds the record:

```
HydrusMedia (mediaID, rating, reaction, syncedAt)       PRIMARY KEY (mediaID)
            mediaID:  INTEGER NOT NULL REFERENCES Media(id)
            rating:   INTEGER NULL CHECK (rating BETWEEN 0 AND 5)    -- Hydrus's value at the last sync
            reaction: TEXT NULL CHECK (reaction IN ('like', 'dislike'))
            syncedAt: INTEGER NOT NULL

HydrusTags  (mediaID, serviceKey, tag)                  PRIMARY KEY (mediaID, serviceKey, tag)
            mediaID: INTEGER NOT NULL REFERENCES Media(id)
            tag:     TEXT NOT NULL   -- exactly as Hydrus stores it
```

A `HydrusMedia` row means the item was linked at its last sync. The record's ratings are always the linked user's.

## Routes (`/hydrus`)

Every route uses `authenticate`. Once a connection exists, only the linked user can change it, delete it, list
services or sync. Anyone else gets `403`. Any logged-in user can read `GET /hydrus`.

- `GET /hydrus`: the connection settings without `accessKey` (with `hasAccessKey: true` instead), and its state:
  `connected`, `unreachable` or `unauthorized`, the Hydrus version, and any missing permissions. `404` when there's
  no connection.
- `PUT /hydrus`: saves the connection settings. Any user can make the first save, which makes the caller the linked
  user unless `userID` is given. After that, the linked user can hand the link to another user by setting `userID`. It checks the settings against Hydrus (`/verify_access_key`, `/get_services`) and answers `400` for a
  service that doesn't exist or has the wrong type. Settings left out keep their values, or get the defaults on the
  first save.
- `DELETE /hydrus`: removes the connection and the record. Mimi's tags and user data stay. Hydrus is not touched.
  A later connection starts again with a first sync.
- `GET /hydrus/services`: Hydrus's tag and rating services (key, name, type, and the star range for numerical
  services), for choosing settings. `502` if Hydrus can't be reached.
- `POST /hydrus/sync`: starts a sync. Body: `{ "dryRun"?: boolean, "media"?: number[] }`. Answers `202`, or `409` if a
  sync is already running, `404` with no connection, and `502` if Hydrus can't be reached when it starts.
- `GET /hydrus/sync`: the job's status and the last report.
- `GET /media/:id` gains `hydrus`: `{ syncedAt }` for a linked item, otherwise `null`.

## Edge cases

- **Mimi edits during a sync.** An item edited in Mimi after the sync read it is left alone and keeps its old
  record. The next sync picks up the change. No edit made during a sync is lost.
- **A failed Hydrus write.** The items in a failed write keep their old record, so the next sync tries again. This is
  safe because the rules do nothing when both sides already agree. A failed write must never update the record,
  or the next sync would read the missing change as a removal on the Hydrus side.
- **Hydrus changes a tag.** Hydrus cleans tags when it stores them. After writing, the record stores what Hydrus
  actually stored.
- **Tags Mimi can't hold.** A Hydrus tag that `normalizeTag` rejects, or that starts with `-`, is skipped and listed
  in the report.
- **Renaming, merging or deleting a tag in Mimi** changes every media item that has it. The next sync sends those as
  removals and additions for each item, not as a Hydrus sibling.
- **Deleting a Media row** deletes its record rows first, like the other tables (see `repository/schema.ts`). Hydrus
  isn't touched.
- **A file leaves Hydrus** (deleted or trashed). Its record stays, and the sync skips it and lists it in the report.
  If the file comes back, syncing carries on from the record.
- **Unmounted media** (no local file) still has a hash, tags and user data, so it syncs like any other item.
- **Changing settings.** Removing a tag service from `tagServices` deletes its record rows. Mimi keeps the tags.
  Changing the linked user, `ratingService` or `reactionService` clears the recorded ratings, so the next sync
  treats them as a first sync.

## Worked example: the user's setup

The user's Hydrus has about 3,700 files, mostly in `my files`, with tags in `my tags` and `downloader tags`, and
ratings in `score` (0–5), `favorites` (like/dislike) and `came` (inc/dec). Mimi's `hydrus` directory is an export
from Hydrus, so most of its files share hashes with Hydrus.

1. In Hydrus, the user makes a new access key with search, edit tags and edit ratings permissions.
2. Logged in as `default`, they call `PUT /hydrus { "accessKey": "…" }`. Mimi finds Hydrus at the default URL and
   picks the defaults: both tag services, push to `my tags`, `score` for ratings and `favorites` for reactions.
   `default` becomes the linked user. `came` isn't mapped.
3. `POST /hydrus/sync { "dryRun": true }`, then `GET /hydrus/sync`. The report shows how many items are linked, the
   tags each side would gain, and the ratings Mimi would take from Hydrus. This is a first sync, so nothing is
   removed anywhere.
4. `POST /hydrus/sync`. Mimi's linked media now have their Hydrus tags, and `default` has Hydrus's scores and
   favorites. Tags added only in Mimi are now in `my tags`.
5. Later, in Mimi, the user rates an item 4 and removes its tag `legs`. In Hydrus, the downloader adds
   `creator:owler` to another item.
6. The next sync sets the first item's `score` to 4 and deletes `legs` from `my tags`. The second item gains
   `creator:owler` in Mimi.
7. The user then changes an item's rating to 2 in Mimi and its `score` to 5 in Hydrus. The next sync reports a
   conflict, and Mimi wins: Hydrus's `score` becomes 2.

## Out of scope

- **Loaned media** (next spec): browsing Hydrus file domains from Mimi, passing Hydrus files and thumbnails through
  Mimi, creating Media rows for Hydrus files on first use, buying files, adding files to Hydrus and moving files
  between file domains.
- **Discover** builds on both specs.
- **`came` and Hydrus view counts.** `came` has no Mimi field yet. Hydrus view counts (`file_viewing_statistics`)
  don't fit Mimi's `views`, which only goes up and adds up across apps.
- **Display tags** (Hydrus siblings and parents applied) and how parent/child tags affect tag affinity: a later
  spec, prepared for as described under "Paving the way for display tags".
- **Hydrus's own duplicate handling.**
- **One-way syncs and automatic syncs** (questions 2 and 5).
- **Filtering `GET /media` by linked status.**

## Acceptance

- With no connection, every existing route behaves as before, and the `/hydrus` routes other than `PUT` answer `404`.
- `PUT /hydrus` saves valid settings, rejects unknown or wrong-type services with `400`, and reports missing
  permissions. `accessKey` never appears in a response.
- Once a connection exists, every `/hydrus` route except `GET /hydrus` answers `403` to users other than the linked
  user.
- No tag source is stored in `Media_Tags`, and the report counts display-only tags.
- A dry run changes nothing in Mimi or Hydrus and reports the changes a real sync would make.
- A first sync leaves both sides with the union of their tags, and copies ratings that only one side has.
- After any sync, a linked item's tags in Mimi equal the union of its tags across the synced services.
- Each row of the tag rules table and each rating rule has a test, including both-changed conflicts, where Mimi wins.
- Only the linked user's `rating` and `reaction` are read or written by a sync.
- An edit made in Mimi during a sync is not lost, and a failed Hydrus write doesn't lead to a removal on either side
  in the next sync.
- Media Hydrus doesn't have is never sent to Hydrus, and nothing in Hydrus is deleted except tags removed in Mimi.
- `GET /status` reports the sync job's progress, and `GET /hydrus/sync` returns the last report.
- Tests use a fake Hydrus API. No test needs a running Hydrus.

## Implementation notes

`implementation.md` in this directory records the decisions made while planning. Where the build differs from this
spec:

- **One transaction per batch.** Each batch of up to 100 media runs in one transaction, including the calls to Hydrus.
  An edit made in Mimi during a sync waits for the batch and is applied after it, so the "edited after the sync read
  it" case under Edge cases can't happen.
- **More columns in `HydrusMedia`:** `userID`, `tagServices`, `ratingService` and `reactionService`. They tell "no
  record" apart from "recorded as unrated", and let a recorded value count only while the linked user and its
  service are unchanged. Changing the linked user or a rating service therefore needs no update to the record.
- **`PUT /hydrus` needs Hydrus.** It answers `502` and saves nothing when Hydrus can't be reached, and `400` when
  Hydrus refuses the key. `PUT` and `DELETE /hydrus` answer `409` while a sync is running.
- **Permissions are checked at sync time.** `POST /hydrus/sync` answers `400` if the key lacks a permission;
  `PUT /hydrus` saves anyway and reports what's missing.
- **Tag ranking.** Changing a media item's tags, through `PUT /media/:id` or a sync, now marks affinities stale for
  the users with comparisons involving it. Before this, `PUT /media/:id` didn't, so affinities could lag behind tag
  edits. _Decided while planning._

## Questions and answers

1. ~~**Who can change the connection and run a sync?**~~ **Answered:** Mimi has no admin role, so the linked user
   acts as one. Any user can create the connection. After that, only the linked user can change it, delete it, list
   services or sync, and anyone logged in can read `GET /hydrus`.
2. ~~**Sync in one direction only?**~~ **Answered:** no, one two-way sync with a preview. A push-only sync can't
   update the record for changes it didn't copy, and if it did, the next sync would treat Hydrus's new tags as
   removed in Mimi and delete them. One-way modes can be added later with care.
3. ~~**Stored tags vs. display tags.**~~ **Answered:** sync stored tags now, and keep the way open for display tags
   to be searchable and get affinities in Mimi later (see "Paving the way for display tags"). How parent/child tags
   should affect tag ranking is a question for that later spec.
4. ~~**Rating scales.**~~ **Answered:** require a 0–5 numerical service that allows zero, rather than scaling other
   ranges. It fits the user's `score` service and avoids rounding that would make values bounce between sides.
5. ~~**Automatic syncs.**~~ **Answered:** manual only in this spec. A sync on startup, or on a timer, is a small
   later addition once manual syncs have proven safe.
6. ~~**Removing a file from Hydrus.**~~ **Answered:** keep the record and skip the item, as in Edge cases. Dropping
   the record instead would make a returning file go through a first sync and bring back tags removed in the
   meantime.

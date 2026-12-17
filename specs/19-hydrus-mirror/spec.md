*Drafted by Claude from [spec-18-denouement.md](../ideas/spec-18-denouement.md) and the follow-up discussion. It
changes when loaned Media rows are made ([spec 18](../18-hydrus-loaned-media/spec.md)) and where they're searched, and
replaces the `GET /media?hydrus=true` plan in [unified-media-search.md](../ideas/unified-media-search.md). The
questions raised while drafting, and their answers, are collected at the end.*

Spec 18 got the data model right: a loaned item is an ordinary Media row, and the file-source rule decides where its
file comes from. What it got wrong is **when those rows come into existence**. They're made as a side effect of a
Hydrus-language search (`GET /hydrus/files`), which is also the one exception to spec 16's rule that syncing is
explicit. So Mimi only knows the parts of Hydrus someone happened to search for, and `GET /media` can't show Hydrus files
without searching Hydrus on every request. Every hard problem in `unified-media-search.md` (translating queries, merging
sorted pages, counting duplicates, making rows per page) comes from that.

This spec moves row creation into the sync. **On sync, Hydrus gives Mimi its library and organization. Mimi searches
all of it with its own rules, and keeps permanently only what it chooses to.** Everything else from spec 18 stays: the
file-source rule, `HydrusFiles`, file streaming, thumbnails, buying, and the domain and trash actions.

## Core model

**The sync mirrors chosen Hydrus file domains.** The connection names the local file domains to mirror. A full sync
makes a loaned Media row for every supported file in them that Mimi doesn't have a row for yet, and gives it a first
sync (its Hydrus tags and the linked user's ratings), as spec 18's search did. Nothing else makes loaned rows.

**Mimi search covers every row that has a file.** `GET /media` returns every row the file-source rule gives a file:
local rows, and loaned rows while a connection exists. It runs Mimi's query on Mimi's data, so a Hydrus file is found by
the tags it has in Mimi, which the sync brought in. Saved searches and rank matchups use the same search, so they cover
loaned rows too.

**Mimi keeps what it uses, and lets the rest follow Hydrus.** A loaned row is **kept** once Mimi holds something of its
own for it (see "Kept rows"). A row that isn't kept is only a mirror of Hydrus: when its file leaves the mirrored domains,
the next sync removes the row. A kept row whose file leaves Hydrus stays, as spec 18 describes: it keeps its data and
shows up in `GET /media/unmounted`.

**`GET /hydrus/files` stops making rows.** It stays as a way to search in Hydrus's own language (`system:` terms, file
domains), but returns only rows Mimi already has.

## Connection

The connection (spec 16) gains one setting:

- `mirrorDomains`: the service keys of the Hydrus local file domains to mirror. Default: every local file domain. `PUT
  /hydrus` answers `400` for a key that isn't a local file domain. `[]` mirrors nothing and turns pruning off, so the
  sync works as it did before this spec.

A connection saved before this spec reads as the default, so its next full sync starts mirroring every local file
domain. To mirror fewer, set `mirrorDomains` with `PUT /hydrus` before that sync. A dry run shows how many rows would be
made first.

## Sync

A full sync (`POST /hydrus/sync` with no `media` list) now has three steps. Spec 16's per-batch rules, transactions and
`409` for a running sync are unchanged.

1. **List the mirror.** For each mirrored domain, Mimi calls `/get_files/search_files` with `system:everything` and the
   `system:filetype` term spec 18 uses, and takes the union of the hashes. Blacklisted hashes (`DeletedMedia`, spec 17)
   are dropped.
2. **Sync the rows Mimi already has**, as spec 16 does: every Media row, in batches of 100. Each batch reads its
   metadata once and also:
   - makes or updates the `HydrusFiles` and `HydrusFileDomains` rows of every row Hydrus has, local rows included
     (spec 18 only updated rows that already had one), and sets `inHydrus = 0` for rows it no longer has;
   - **prunes** the rows that aren't kept, have no local file, and whose file is no longer in any mirrored domain (see
     "Pruning").
3. **Make the new rows.** Hashes from step 1 with no Media row get a loaned row, in Hydrus's import order (oldest
   first, so `id` follows import order), in batches of 100. For each batch: read the metadata, then in one transaction
   check the blacklist again, insert the `Media`, `HydrusFiles` and `HydrusFileDomains` rows, and run the first sync in
   pull-only mode. This is the code spec 18's search runs today (`searchHydrusFiles`, steps 2 to 4), moved here.

A sync over a `media` list does step 2 for those rows only: no listing, no new rows. Pruning still applies to them.

**Dry run.** Step 1 runs, step 2 plans without writing, and step 3 only counts. The report says how many rows would be
made and pruned.

**Report.** Totals gain `created` and `pruned`. Neither is listed per item, since a first sync of a large library
would make thousands of entries. `GET /status`'s `hydrusSync` progress counts the rows of steps 2 and 3 together.

### Kept rows

A row is **kept** if any of these is true:

- it has a local file (`isMounted = 1`), or `type = 'Local'`;
- any user has a `UserMedia` row for it (a rating, reaction, view, pick or chance);
- it's in a collection;
- an app has data for it (`AppMediaData`);
- its tags were edited in Mimi (`Media.tagsEditedAt` is set; see "Data and schema").

A view on its own is enough: anything Discover showed and the user passed over stays, so Discover remembers it.
Comparisons don't keep a row, because spec 15 keeps them when a row is removed. Tags a sync brings in from Hydrus don't
either: only an edit made in Mimi does.

**Buying sets `type = 'Local'`.** A bought file is the clearest sign Mimi wants it, so the row stays kept even if the
file later goes missing from disk. `type` still isn't used to decide where a file comes from.

### Pruning

Pruning removes a row with spec 17's `purgeMediaRows`, the same cleanup as a delete **without the blacklist**, and
removes its thumbnails. It's not a rejection: if the file comes back into a mirrored domain, the next sync makes a new
row for it, which gets its Hydrus tags back through a first sync.

A row is pruned only when **the metadata read in its own batch** shows the file outside every mirrored domain. A missing
hash in step 1's listing is never enough on its own, so a search that fails or comes back short can't prune anything.

With `mirrorDomains: []` nothing is pruned.

Only rows that aren't kept, have no local file and were found through Hydrus (`type = 'Hydrus'`) are ever pruned. Rows
made from local files are never pruned.

## Data and schema

Migration 5:

```
Media             gains tagsEditedAt: INTEGER NULL -- when this item's tags were last edited in Mimi, by itself
HydrusFiles       gains importedAt: INTEGER NULL   -- earliest time_imported across Hydrus's local file domains

HydrusFileDomains (mediaID, serviceKey)            PRIMARY KEY (mediaID, serviceKey)
                  mediaID:    INTEGER NOT NULL REFERENCES Media(id)
                  serviceKey: TEXT NOT NULL      -- a Hydrus local file domain the file was in when last read
```

- `tagsEditedAt` is set when `PUT /media/:id` changes an item's tags (`setMediaTags` in `service/tagService.ts`, not
  `setMediaTagsInTransaction`, which the sync also uses). A sync's tag changes never set it. Renaming, merging or
  deleting a tag through `/tags` doesn't set it either (open question 10). Rows that exist before migration 5 start
  with `NULL`.
- `HydrusFileDomains` and `importedAt` are written wherever `HydrusFiles` is: the sync and spec 18's domain actions. Hydrus returns
  `file_services.current` with import times in the metadata Mimi already reads, so this costs no extra calls.
- `purgeMediaRows` deletes `HydrusFileDomains` rows with the other dependent rows.
- `importedAt` isn't exposed or sorted on in this spec. It's stored because it's free now, and a later import-time sort
  would otherwise need a full re-read.

## Search: `GET /media`

`GET /media` applies the file-source rule in its query instead of `Media.isMounted = 1` and `JOIN Local`
(`repository/media.ts`):

- It joins `Local` and `HydrusFiles` (left joins, as `getMediaRow` does), and matches rows that are mounted, or that
  have `HydrusFiles.inHydrus = 1` while a connection exists. With no connection it returns local rows only, as now.
- `name`, `extension` and `isVideo` filter on the local file's values for a local row and on `HydrusFiles` for a loaned
  one. A loaned row's name is `<hash>.<extension>`, as on its node.
- `hash` answers `404` when no row with a file has it.

New parameters:

| Parameter | Meaning |
| --- | --- |
| `fileSource` | `local` or `hydrus`: only rows whose file comes from there |
| `domain` | a comma list of Hydrus local file domain keys, ORed: only rows whose file is in one of them (`HydrusFileDomains`). Local rows Hydrus also has match too. Without a connection, nothing matches |
| `offset` | skip this many items from the start of the sort order. Default `0` |
| `sort=newest` | `id` descending: the newest rows first. New loaned rows are made in Hydrus import order, so this is close to "newest import" for them |

**Paging.** `count` now defaults to 100 and is capped at 500, and the answer becomes `{ total, items }`, where `total`
counts every match. Offset paging is stable between syncs, because rows are only made and pruned by a sync. Sorts by
user data or rank can still shift as the user rates things, as they would on any live list. This is a breaking change
to the response shape. Front-end fixtures are waiting for this spec, so it's the cheap time to make it.

`GET /search/:id/media` (saved searches) takes `offset` and answers in the same shape. `GET /media/unmounted` takes
`count` and `offset` with the same defaults and answers `{ total, items }`.

**Rank matchups** (`GET /rank/matchup`) choose from images with a file, local or loaned, instead of mounted images only.
`count` and `offset` are ignored there, as `count` is now. (Open question 6.)

## `GET /hydrus/files`

Stays, with Hydrus's query language, `domain` and `sort` as spec 18 describes, but makes no rows and runs no sync:

1. Search Hydrus, as now.
2. Take the hashes from `offset` to `offset + count` (`offset` is new, default `0`).
3. Return the nodes of the rows Mimi has for them, in Hydrus's order, with the requested includes. No metadata read is
   needed.

The answer is `{ total, missing, items }`. `total` is Hydrus's match count. `missing` counts the hashes in this page
that have no row: outside the mirrored domains, blacklisted, or new since the last sync. `unsupported` and `deleted`
are dropped. Because nothing is made, this is now a cheap read, and `random` paging is the client's problem (each call
reshuffles).

## Thumbnails

The background thumbnail job also covers loaned **images** after a sync, using spec 18's Hydrus loader, so a browse grid
of loaned images is served from Mimi's thumbnail cache rather than making each thumbnail on first request. Videos and
GIFs have no thumbnail (their preview is the file), as now. The on-request path stays for anything the job hasn't
reached yet. (Open question 5.)

## Removed

- Row creation and the first sync inside `GET /hydrus/files`, and with them the only exception to spec 16's "syncing
  is an explicit action". Spec 18's open question 2 no longer applies.
- The search answer's `unsupported` and `deleted` counts.

## Edge cases

- **A file is added to Hydrus between syncs.** Mimi doesn't show it until the next sync. `GET /hydrus/files` finds it
  and counts it in `missing`.
- **A domain is removed from `mirrorDomains`.** The next sync prunes the rows that are only in that domain and aren't
  kept. Kept rows stay, loaned while Hydrus still has the file anywhere.
- **A kept row's file is in a domain Mimi doesn't mirror** (it was moved there with `POST /hydrus/files/domains`, or in
  Hydrus). It stays loaned: the file-source rule looks at every local domain, and only pruning looks at the mirrored
  ones.
- **A kept loaned file leaves Hydrus.** As in spec 18: `inHydrus = 0`, `fileSource: null`, listed in `GET
  /media/unmounted`, and loaned again if the file comes back.
- **A pruned file comes back.** It gets a new row and a first sync at the next sync. The old row's id is gone, but it
  had no Mimi data to lose.
- **Trashing from Mimi** (`POST /hydrus/files/trash`) still deletes and blacklists, so step 1 skips the hash from then
  on.
- **Restoring a blacklisted hash** (`DELETE /media/deleted/:hash`). The next sync makes a row for it if it's in a
  mirrored domain.
- **The connection is deleted.** Mirrored rows stay, with `fileSource: null`, and appear nowhere: not in `GET /media`
  (no file) and not in `GET /media/unmounted` (`inHydrus = 1`). A new connection picks them up again. (Open question 4.)
- **Rows spec 18's search made** are ordinary loaned rows. The first sync under this spec prunes the ones outside the
  mirrored domains that aren't kept.
- **Hydrus is unreachable during a sync.** The sync stops at the failing batch, as spec 16 does. Nothing is pruned
  without a successful metadata read for that row.

## Worked example: browse and Discover

The user's Hydrus has about 3,800 supported files across `my files`, `mimi-testing` and `repository`, where
subscriptions put new downloads. Mimi has a few hundred local files, most of which Hydrus also has.

1. The user sets `mirrorDomains` to `my files` and `repository` (`PUT /hydrus`), leaving `mimi-testing` out, and runs
   `POST /hydrus/sync { "dryRun": true }`. The report shows how many rows would be made for the files in those domains
   that don't have local rows yet, and none to prune. `repository` is empty for now, so it adds nothing yet.
2. `POST /hydrus/sync`. Mimi makes the loaned rows, each with its Hydrus tags and the linked user's ratings, and records
   every Hydrus file's domains, local rows included. The thumbnail job then makes thumbnails for the loaned images.
3. **Browse.** The front end calls `GET /media?tags=["creator:owler"]&count=100&include=user`. Local and loaned items
   come back in one list, with `total` for the pager. `offset=100` gets the next page.
4. **Discover.** It calls `GET /media?domain=<repository key>&fileSource=hydrus&sort=rank&count=200&include=user,rank`.
   Every file in `repository` already has tags, so `rankScore` orders the queue straight away.
5. The user rates some items, fixes the tags on one, saves three to a collection and passes over the rest. Everything
   Discover showed is now kept, through its views. Buying two of them sets them to `type = 'Local'`. Ignored items are trashed (`POST /hydrus/files/trash`), which
   deletes and blacklists them.
6. Later, in Hydrus, the user deletes a batch of `repository` downloads they never looked at in Mimi. The next sync
   prunes those rows. One of them had been rated in Mimi: it's kept, and shows up in `GET /media/unmounted` as lost.

## Out of scope

- **Namespace-aware tag search** (`creator:*`, or `owler` matching `creator:owler`). Namespaced tags are already stored
  and searchable as exact tags (`normalizeTag` keeps the colon). (Open question 8.)
- **Display tags** (Hydrus parents and siblings), still left from spec 16.
- **Automatic syncs** (on startup or on a timer). More useful now that Hydrus is where new files arrive, but still a
  separate, small spec.
- **A `random` sort on `GET /media`** and a sort on `importedAt`. (Open question 7.)
- **Sending local files to Hydrus**, as in spec 18.

## Acceptance

- With no connection, `GET /media` returns local rows only, and every other existing behaviour is unchanged apart from
  the paged response shape.
- A full sync makes exactly one loaned row for each supported, non-blacklisted hash in the mirrored domains that has no
  row, with its Hydrus tags, and never writes to Hydrus for a new row.
- A sync over a `media` list makes no rows.
- A dry run changes nothing and reports `created` and `pruned`.
- After a sync, every row Hydrus has, local rows included, has `HydrusFiles` and `HydrusFileDomains` rows matching
  Hydrus.
- Pruning removes only rows with `type = 'Hydrus'`, no local file, nothing that keeps them, and file metadata read in
  the same batch showing the file outside every mirrored domain. It never blacklists, and a pruned file that comes back
  gets a new row. With `mirrorDomains: []`, nothing is pruned.
- Renaming, merging or deleting a tag through `/tags` doesn't set `tagsEditedAt`.
- Buying sets `type = 'Local'`.
- A row with a `UserMedia` row (a view alone is enough), a collection membership, app data or `tagsEditedAt` set is
  never pruned. `PUT /media/:id` sets `tagsEditedAt` when the tags change; a sync never does.
- `GET /media` returns local and loaned rows together, filters `name`, `extension` and `isVideo` by the file-source rule,
  supports `fileSource`, `domain`, `offset` and `sort=newest`, and answers `{ total, items }` with `count` defaulting to
  100 and capped at 500.
- `GET /search/:id/media` and `GET /media/unmounted` page the same way.
- Rank matchups can choose loaned images.
- `GET /hydrus/files` makes no rows and runs no sync, and counts hashes without a row in `missing`.
- `purgeMediaRows` removes `HydrusFileDomains` rows, and `PRAGMA foreign_key_check` stays clean.
- Tests use the fake Hydrus API. No test needs a running Hydrus.

## Questions and answers

1. ~~**Default for `mirrorDomains`.**~~ **Answered:** every local file domain, including for connections saved before
   this spec. The user will set their live connection to mirror `my files` and `repository` (empty for now, but where
   Discover's new files will land) with `PUT /hydrus`, before its first sync under this spec. Whether `[]` also turns
   pruning off is now question 9.
2. ~~**What keeps a row.**~~ **Answered:** the list under "Kept rows", with a view on its own counting (in Discover,
   most items are either reacted to or trashed, so a passed-over item should stay), and with tags edited in Mimi
   counting too, through the new `Media.tagsEditedAt`. Bulk tag changes are question 10.
3. ~~**Paging.**~~ **Answered:** `offset` and `count`, default 100, capped at 500, answering `{ total, items }`. A
   cursor would survive changes mid-browse, but rows only change on a sync, so offset is stable enough and simpler to
   use.
4. ~~**Deleting the connection.**~~ **Answered:** mirrored rows stay. They're invisible without a connection, and a new
   connection reuses them, so reconnecting doesn't redo the first sync.
5. ~~**Thumbnails for loaned images in the background job.**~~ **Answered:** yes, images only, after a sync. On a local
   Hydrus a thumbnail takes about 100 ms, so a 100-image grid made on request would take around ten seconds. The cost
   is disk: roughly a few hundred MB for a few thousand images.
6. ~~**Rank matchups over loaned rows.**~~ **Answered:** yes. Spec 18 kept them local only because `GET /media` was. A
   loaned image with tags is as good a comparison as a local one, and comparing Hydrus files is a direct way to learn
   preferences about files Mimi doesn't own yet.
7. ~~**Sorts.**~~ **Answered:** add `newest` (`id` descending) and leave out `random` and an import-time sort for now.
   Discover's order is better served by `rank`, and a random sort that pages needs a seed. `importedAt` is stored so an
   import-time sort can come later without a re-read.
8. ~~**Namespace search.**~~ **Answered:** a separate small spec. Exact namespaced tags already work, so nothing in this
   spec waits for it.
9. ~~**Pruning with `mirrorDomains: []`.**~~ **Answered:** `[]` turns pruning off as well, so it means "don't manage
   loaned rows at all" and the sync behaves as it did before this spec. Otherwise every loaned row that isn't kept would
   be outside the mirror, and the next sync would prune them all.
10. ~~**Bulk tag changes and keeping.**~~ **Answered:** they don't keep rows. Renaming, merging or deleting a tag
    through `/tags` can change thousands of mirrored rows at once; it tidies Mimi's vocabulary rather than choosing
    items, and the next sync sends the changes to Hydrus anyway, so nothing is lost if a row is later pruned. Only an
    edit to one item's tags (`PUT /media/:id`) keeps it.

## Implementation notes

*Added by Claude after implementation. See [implementation.md](implementation.md) and [summary.md](summary.md).*

- **`mirrorDomains: null`** (or a connection saved before this spec, with no key) means every local file domain, worked
  out at each sync, so a domain made in Hydrus later is mirrored too. A pinned list stays as it is.
- **A pinned domain that's gone** fails the sync at the start ("update the connection"), as a missing tag service does,
  and nothing is made or pruned. `GET /hydrus/files` and the domain actions answer `409` for the same reason.
- **`offset` is per request**, like `include` and `apps`: `GET /media`, `GET /search/:id/media` and `GET /hydrus/files`
  take it, and saving it in a search is a `400`. Saving `count` over 500 is a `400`, but a search saved before the cap
  runs with 500.
- **`domain`** on `GET /media` takes any key up to 256 characters, without asking Hydrus: an unknown key matches
  nothing.
- **Sync, then prune.** Each batch syncs its rows first and prunes after, in the same transaction, so a change made in
  Mimi before the sync (such as a bulk tag rename) reaches Hydrus first, and a rating that arrives while the batch
  waits for Hydrus keeps its row. Each batch also drops rows deleted since the sync listed them.
- **Ratings copied from Hydrus keep a row.** The live check found 2,714 of 2,789 mirrored files rated in Hydrus, so
  almost none of them can be pruned. The user chose to keep the rule as specified: a rated file deleted in Hydrus stays
  in Mimi, as lost, in `GET /media/unmounted`.
- **Thumbnails.** The job downloads each loaned image whole. One that doesn't decode is skipped until the server
  restarts, so later passes don't download it again; one whose download fails is tried on the next pass. The live check
  measured about 75 KB a thumbnail and 2 minutes for all 2,523 loaned images.


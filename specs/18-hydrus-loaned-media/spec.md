*Drafted by Claude from [hydrus-integration.md](../ideas/hydrus-integration.md) and the follow-up discussion. This is
the second of two Hydrus specs. [Spec 16](../16-hydrus-integration/spec.md) covers the link to Hydrus and syncing tags
and ratings for media both sides have. This one covers **loaned media**: using Hydrus files that Mimi doesn't have on
disk, and "buying" them. Open questions are collected at the end.*

*Paused in December 2026 to build media deletion first, as [spec 17](../17-media-deletion/spec.md), and resumed once it
was built. This draft now uses spec 17's blacklist and `deleteMedia`: search skips deleted hashes, deleting removes
`HydrusFiles`, and trashing from Mimi deletes rows (questions 3 and 7).*

Spec 16 lets Mimi and Hydrus share their organization for the media both sides have. This spec lets Mimi use media
that **only Hydrus has**. Through an active connection, a client can search Hydrus from Mimi, view and rate the files it
finds, add them to collections, and then either buy them (copy them to disk) or act on them in Hydrus (move them
between file domains, or send them to the trash). Mimi still works without Hydrus: with no connection, nothing in this
spec appears.

## Core model

**Hydrus is a second source for a Media row's file.** Mimi already keeps a Media row separate from its file. `Media`
is the identity (hash, tags, user data, collections, comparisons, app data). `Local` provides the bytes and the file
facts (name, extension, size, URL). A Media row with no file stays as **unmounted** and keeps its data. The schema was
built for more than one source (`Media.type`, and `SOURCE_TABLES` in `repository/media.ts`), but `Local` has been the
only one. This spec adds Hydrus as the second.

A **loaned media item** is an ordinary Media row whose file comes from Hydrus instead of from disk. Because it's an
ordinary row, everything keyed on `Media.id` works for it without changes: tags, user data, collections, comparisons,
app data and rank scores.

**Rule for where a row's file comes from:** a local file if the row has one, otherwise Hydrus if Hydrus has the file,
otherwise nothing.

| `fileSource` | File comes from | Condition |
| --- | --- | --- |
| `local` | disk (`Local`) | `isMounted = 1`, as now |
| `hydrus` | Hydrus, through Mimi | not mounted, has a `HydrusFiles` row with `inHydrus = 1`, and a connection exists |
| `null` | nowhere (unmounted) | anything else |

**A loaned row is made the first time Mimi hands the file to a client**, which means when it appears in a Hydrus search
result (see "Search"). Making the row also runs spec 16's sync for it. It has no record yet, so the first-sync rules
apply: Hydrus's tags and the linked user's ratings come into Mimi, and nothing is removed on either side. A new loaned
row therefore has tags straight away, and tags are what rank scores are built from.

**Buying gives a loaned row a local file.** Mimi downloads the file into a mounted directory and registers it the same
way `POST /media` does (`addLocalFile`). That code finds the existing Media row by hash and mounts it, so its tags, user
data and collection memberships stay as they are. Nothing in Hydrus changes when a file is bought.

## Data and schema

Migration 4 adds `HydrusFiles` (spec 17's `DeletedMedia` took migration 3), the Hydrus counterpart of `Local`: the file facts Mimi needs to describe a loaned row
without asking Hydrus.

```
HydrusFiles (mediaID, extension, isVideo, width, height, size, inHydrus, seenAt)   PRIMARY KEY (mediaID)
            mediaID:   INTEGER NOT NULL REFERENCES Media(id)
            extension: TEXT NOT NULL      -- from Hydrus's mime type, one of Mimi's supported file types
            isVideo:   BOOL NOT NULL
            width:     INTEGER NULL
            height:    INTEGER NULL
            size:      INTEGER NOT NULL
            inHydrus:  BOOL NOT NULL      -- in one of Hydrus's local file domains (not the trash) when last seen
            seenAt:    INTEGER NOT NULL   -- when Mimi last read this file's metadata from Hydrus
```

- Loaned rows are created with `type = 'Hydrus'`, `isMounted = 0` and `sourceID = NULL`. `type` records where the row
  was first found. It isn't used to decide where the file comes from; the rule above decides that.
- Whenever Mimi reads a file's metadata from Hydrus (a search, a sync, a file action), it updates that file's
  `HydrusFiles` row if there is one. This includes spec 16's sync, which already reads metadata for every linked row.
- A `HydrusFiles` row stays after the file is bought. The rule picks the local file first, and if the local file goes
  away later, the row falls back to being loaned.
- Deleting a Media row deletes its `HydrusFiles` row. `purgeMediaRows` (`service/mediaDeletionService.ts`) does it,
  with the other dependent tables, so a delete (`deleteMedia`) and a future merge both clean it up.
- For a row with no local file, `deleteMedia`'s blacklist snapshot takes `name` and `extension` from `HydrusFiles`
  (`<hash>.<extension>`, as the media node gives). Spec 17 left this to this spec. Its tags are the row's Mimi tags,
  which for a loaned row are mostly the ones its first sync brought in from Hydrus.
- Startup's `synchronizeMedia` resets `isMounted` and re-mounts only rows that have local files. That's correct here,
  because a loaned row's state lives in `HydrusFiles`, not in `isMounted`.

Hydrus files of types Mimi doesn't support (`util/fileTypes.ts`: jpg, jpeg, png, webp, gif, mp4, webm) never become
loaned rows. Search asks Hydrus to leave them out, and counts any that still come back as `unsupported`.

## Media responses

Every place that builds a `MediaNode` applies the file-source rule. These are `GET /media/:id`, `getMediaNodesByIds`
(used by collections and saved searches), rank matchups, and the new Hydrus search. Each node gains `fileSource`.

For a loaned node:

- `imageURL`: `/hydrus/files/<hash>` on Mimi (see "Files and thumbnails").
- `previewURL`: Mimi's usual thumbnail URL (`/thumbnails/<aa>/<hash>-900.webp`) for the thumbnail types, otherwise the
  same as `imageURL`. These are the same rules `previewURL()` uses for local files.
- `extension`, `isVideo`, `width` and `height` come from `HydrusFiles`.
- `name`: `<hash>.<extension>`. Hydrus has no file name for a file.
- `source`: `null`. There's no path on disk.

`GET /media/:id` keeps `isMounted`, which still means "has a local file", and keeps `files: []` for a loaned row.

`GET /media` stays local-only, as now. Its search joins `Local`, and loaned media is browsed through Hydrus search (see
"Out of scope"). `GET /media/unmounted` leaves out rows whose `HydrusFiles.inHydrus = 1`, whether or not a
connection exists, so the list stays about files that are actually lost (see open question 3).

## Search

`GET /hydrus/files` searches Hydrus and answers with media nodes.

| Parameter | Meaning |
| --- | --- |
| `domain` | the service key of a Hydrus local file domain, or `all` (the default): every local file domain, not the trash |
| `tags` | a JSON-URL-encoded array of Hydrus search terms, sent to Hydrus as they are, including `system:` predicates. Default `[]` (everything in the domain). Hydrus finds nothing for an empty list, so Mimi sends `["system:everything"]` instead |
| `sort` | `imported` (the default, newest first) or `random` |
| `count` | at most this many files, from the start of the sort order, as on `GET /media`. 1–500, default 100. There's no `offset` (open question 6) |
| `include`, `apps` | as on `GET /media` |

Steps:

1. Mimi calls Hydrus's `/get_files/search_files` with the domain, the terms and the sort, and gets the full list of
   matching hashes. It adds a `system:filetype` term for Mimi's supported types, so Hydrus leaves out the files Mimi
   can't use, and `total` counts only the ones it can. Hydrus has no limit parameter, so Mimi keeps the first `count`
   hashes of that list itself.
2. Mimi drops hashes on the blacklist (`DeletedMedia`, spec 17), reads the metadata of the rest
   (`/get_files/file_metadata`, as spec 16 does), and skips any file whose type it still can't use (a safety net for
   the filter in step 1).
3. In one transaction: hashes with no Media row get a new loaned row and a `HydrusFiles` row. Hashes that already have a
   row get their `HydrusFiles` row made or updated. Rows that already exist, local ones included, are reused, never
   copied. The blacklist is checked again inside the transaction, so a hash deleted since step 2 doesn't get a row.
4. The new rows go through spec 16's sync (a first sync for each), so they get their Hydrus tags and the linked user's
   ratings. A new row has never been in Mimi, so it has no tags, user data or record. Its first sync therefore only
   copies from Hydrus into Mimi and never writes to Hydrus. Rows that already existed (local rows, or unmounted rows
   Hydrus has) are **not** synced here, because they may hold Mimi data. They wait for a manual sync, as in spec 16.
   This runs spec 16's per-batch sync code directly, not the sync job, so a running manual sync doesn't block a
   search (no `409`). The two can't collide: the new rows didn't exist when the manual sync read its list, and each
   batch is one transaction.
5. The answer is `{ total, unsupported, deleted, items }`. `total` is Hydrus's match count of supported files.
   `unsupported` and `deleted` count the files among the first `count` that were skipped for their type (normally 0,
   because of the filter) or because their hash is blacklisted.
   `items` are media nodes in Hydrus's order, with the requested includes. Because of the skips, the answer can hold
   fewer than `count` items.

Local media can appear in the results. It has `fileSource: 'local'`, so a client can tell what it already owns.

## Files and thumbnails

The front end can't hold the access key, so Mimi passes Hydrus files through.

- `GET /hydrus/files/<hash>` streams the file from Hydrus's `/get_files/file`, with the right `Content-Type`. It
  forwards `Range` headers, so videos can seek. Like local files and thumbnails, it needs no token. It serves **only
  hashes that have a `HydrusFiles` row**, so it can't be used to read arbitrary files out of Hydrus. Any other hash
  gets a `404`.
- **Thumbnails** use Mimi's own thumbnail cache. The `/thumbnails` fallback (`routes/thumbnails.ts`) currently finds a
  local file and makes the thumbnail from it. When there's no local file but there is a `HydrusFiles` row, it fetches
  the file from Hydrus and makes the thumbnail from that. Once a thumbnail exists, it's served from disk and works even
  with Hydrus offline. The background thumbnail job doesn't make thumbnails for loaned rows: they're made on first
  request. Spec 17's guards apply to them unchanged: the thumbnail service refuses a removed hash (`404`), and
  `deleteMedia` removes a loaned row's thumbnails by hash, as it does for local rows.
- **When Hydrus is offline**, or there's no connection, file requests answer `502` (or `404` with no connection),
  quickly and without hanging. The 5-second timeout `GET /hydrus` uses is a good fit. A thumbnail that can't be made
  this way answers `502` and doesn't redirect, because the file it would redirect to can't be fetched either.

## Buying

`POST /hydrus/files/buy { "media": number[] }` copies loaned files to disk. It takes at most 100 IDs per request and
runs while the request waits. Bought files are usually a short list at the end of a session.

For each ID:

1. Skip it if it already has a local file (`already local`), or isn't loaned (`not loaned`).
2. Download the file from Hydrus into the connection's `importDirectory` as `<hash>.<extension>`. Write it to a
   temporary name first and rename it at the end, so a failed download never leaves a partial file for startup sync to
   find.
3. Check that the downloaded file's sha256 matches the hash.
4. Register it with the same code as `POST /media` (`addLocalFile`), which mounts the existing row.

The answer lists each ID with `bought`, `already local`, `not loaned` or `failed` (with a reason). A failure on one
item doesn't stop the others.

`importDirectory` is a new connection setting: the name of a directory in `directories.json`. Without it, buying
answers `400`. `PUT /hydrus` checks that the directory exists.

## Hydrus file actions

For Discover's last step. Each takes `{ "media": number[] }` (at most 500).

**Trashing from Mimi always deletes in Mimi.** Mimi is meant to drive most removals (Discover's "ignore"), and a row
whose file was trashed from Mimi has no use left. So there's no "trash but keep the row" from Mimi. A row only ends up
trashed but still in Mimi when its file is trashed in Hydrus itself. Mimi can't tell that apart from a file that left
Hydrus some other way, so it doesn't guess: the row stops being loaned and keeps its data (see Edge cases).

- `POST /hydrus/files/domains { media, add?: string[], remove?: string[] }`: works on rows Hydrus has (loaned rows, or
  local rows that are linked). Copies files into local file domains (`/add_files/migrate_files`), or takes them out of
  domains (`/add_files/delete_files` with that domain). In Hydrus, removing a file from its last local domain sends it
  to the trash, so the route **refuses a removal that would leave a file in no local domain**. That file is reported as
  `use trash` and left as it is, and the other files still go ahead. Trashing goes only through the trash route.
- `POST /hydrus/files/trash { media, reason? }`: works on **loaned rows only**. It sends their files to Hydrus's trash
  (`/add_files/delete_files`), then deletes the rows Hydrus trashed in Mimi with spec 17's `deleteMedia`, which
  blacklists their hashes. Hydrus goes first, so a Hydrus failure never leaves a row deleted in Mimi while its file is
  still in a Hydrus domain. Rows Hydrus didn't trash aren't deleted. Local rows are skipped and reported as `local`:
  trashing must never delete something the user owns on disk. Nothing is deleted permanently in Hydrus: the trash
  can be undone there, but the hash stays blacklisted in Mimi until it's restored (`DELETE /media/deleted/:hash`).
  `reason` is passed to Hydrus, default `"Trashed from Mimi"`.

After a domain action Mimi reads the files' metadata again and updates `inHydrus`. Each route answers with every ID and
what happened to it. For domains: `done`, `use trash`, `not in Hydrus` or `failed`. For trash: `deleted`, `local`,
`not loaned` or `failed` (with a reason).

These actions need the Hydrus permission *import and delete files*, in addition to the ones spec 16 needs. As with
sync, a missing permission is checked when the action runs (`400`), and `GET /hydrus` lists it as missing. Buying and
search need only *search for and fetch files*, which spec 16 already requires.

## Routes (`/hydrus`)

New routes, all of which need a connection (`404` without one) and answer `502` if Hydrus can't be reached:

| Route | Who | Token |
| --- | --- | --- |
| `GET /hydrus/files` | any user `authenticate` accepts | yes |
| `GET /hydrus/files/<hash>` | anyone, like local files | no |
| `POST /hydrus/files/buy` | any user `authenticate` accepts | yes |
| `POST /hydrus/files/domains` | the linked user | yes |
| `POST /hydrus/files/trash` | the linked user | yes |

**Single-user mode.** Until a second user exists, `authenticate` accepts every request as `default` without a token.
Whoever made the connection in that mode made `default` the linked user (spec 16's `PUT /hydrus`). So every route above
works for every request, with no token. The difference between the two "who" levels matters only once there are other
users: they can search and buy with a token, and get `403` on domain and trash actions.

`PUT /hydrus` gains `importDirectory`. `DELETE /hydrus` keeps the `HydrusFiles` rows. With no connection, loaned rows
read as `fileSource: null`, and a new connection picks them up again.

## Edge cases

- **A file is found again after it was bought.** Its row is local, so search returns it with `fileSource: 'local'`.
- **The same hash in two requests at once.** Row creation in step 3 of the search runs in a transaction and looks
  rows up by hash inside it (`Media.imageHash` is unique), as `addLocalFile` does.
- **A buy and a startup sync.** Writing to a temporary name and renaming means startup sync sees either no file or
  the whole file.
- **A loaned file leaves Hydrus**, including being trashed in Hydrus itself rather than from Mimi. The next metadata
  read (a spec 16 sync, or a search that returns it) sets `inHydrus = 0`. Until then the row still reads as loaned,
  and `/hydrus/files/<hash>` answers `502` for it. After that the row has `fileSource: null`, keeps its data, appears in
  `GET /media/unmounted`, and becomes loaned again if the file comes back.
- **A local file is deleted from disk while Hydrus has it.** After the next startup sync, the row is loaned instead
  of unmounted.
- **A deleted file found again by search.** Its hash is blacklisted, so it gets no row and counts as `deleted`. This
  holds even if the user restores it from Hydrus's trash: hiding it in Mimi is separate from trashing it in Hydrus.
- **Restoring a loaned hash** (`DELETE /media/deleted/:hash`). There's no file on disk, so the answer is
  `mediaID: null`. The next Hydrus search that finds the hash makes a new loaned row and syncs it as a new one.
- **Deleting a loaned row in Mimi** (`DELETE /media`) doesn't touch Hydrus, as spec 17 says. The file stays in its
  domains, and search skips it from then on.
- **A Hydrus file Mimi can't describe** (no mime type, or a type Mimi doesn't support) is skipped and counted.
- **Rank matchups** keep choosing from local media (see "Out of scope"), but a loaned row in a comparison works like
  any other.

## Worked example: Discover

Discover isn't part of this spec, but it is the workflow this spec is for. The user's Hydrus has a `repository` file
domain where subscriptions put new downloads.

1. Discover calls `GET /hydrus/files?domain=<repository key>&sort=random&count=200&include=user,rank`. Mimi searches
   Hydrus, creates loaned rows for the files it hasn't seen, syncs them (bringing in their Hydrus tags), and answers
   with 200 nodes. Each has a `rankScore` from the tags it now has.
2. Discover orders the queue by `rankScore` and highlights the high ones. Images load through `/hydrus/files/<hash>`,
   and previews through `/thumbnails/...`, which are made on first request.
3. The user rates an item 4 (`PATCH /user/media`), likes another, and saves three to a list. They can also add items
   to a collection, since loaned rows are ordinary Media rows.
4. At the end, the user buys two of the saved files (`POST /hydrus/files/buy`). They're written to `importDirectory`
   and become local, with their ratings and collection memberships kept. The third is copied into `my files`
   (`POST /hydrus/files/domains`).
5. Discover sends the ignored files to the trash (`POST /hydrus/files/trash`), which also deletes them in Mimi. Their rows, Hydrus tags and any data Discover recorded are gone,
   and their hashes are on the blacklist, so a later search skips them even if they're restored in Hydrus. Files that
   were passed over stay loaned, so a later Discover can show them again, and they keep any data the user gave them.
6. The next spec 16 sync sends the user's new ratings to Hydrus, because loaned rows are linked like any other.

## Out of scope

- **Discover itself** (front-end work, and any server pieces it turns out to need).
- **Mixing loaned and local media in `GET /media`**, saved searches and rank matchups. The planned way is a
  `hydrus=true` parameter on `GET /media` that runs both searches on the server and merges them, so the front end's
  browse screen gets one list. That's a later spec: see [unified-media-search.md](../ideas/unified-media-search.md).
- **Sending local files to Hydrus** (`/add_files/add_file`). See open question 5.
- **Cleaning up loaned rows that were shown but never used.** They're kept on purpose (open question 3), and can be
  deleted with `DELETE /media` like any row.
- **Deleting files permanently in Hydrus**, or emptying its trash.
- **Loaning from Hydrus's trash**, or from remote file services.

## Acceptance

- With no connection, every existing route behaves as before, `fileSource` is `local` or `null`, and the new routes
  answer `404`.
- A search creates exactly one Media row per new supported hash, never one for a hash that already has a row, and
  syncs the new rows so they have their Hydrus tags. That sync writes nothing to Hydrus, and rows that already existed
  aren't synced.
- A search makes no row for a blacklisted hash, and counts it in `deleted`.
- A search works while a manual sync is running.
- Deleting a loaned row removes its `HydrusFiles` row (`purgeMediaRows`, so merges do too), and its blacklist entry has
  `name` `<hash>.<extension>` and the extension from `HydrusFiles`. `PRAGMA foreign_key_check` stays clean.
- `POST /hydrus/files/trash` takes only loaned rows, deletes in Mimi only the rows Hydrus trashed, and never touches a
  local row.
- `POST /hydrus/files/domains` never sends a file to the trash: a removal from its last local domain is refused.
- Every route that returns media nodes applies the file-source rule: local first, then Hydrus, then nothing.
- `GET /hydrus/files/<hash>` serves only hashes with a `HydrusFiles` row, forwards `Range`, and fails with `502`
  within its timeout when Hydrus is offline.
- Thumbnails for loaned rows are made from Hydrus on the first request and then served from disk.
- A bought file has a verified hash, appears in `importDirectory` only once complete, and keeps its Media row with all
  its tags, user data and collection memberships.
- Domain and trash actions change only the files given and never delete permanently in Hydrus. Domain actions update
  `inHydrus`. Both answer `403` to users other than the linked user.
- Startup sync leaves loaned rows loaned.
- Tests use a fake Hydrus API. No test needs a running Hydrus.

## Open questions

1. ~~**Who can use loaned media?**~~ **Answered:** as in the routes table. Any user `authenticate` accepts can search,
   view and buy, because those change only Mimi. Only the linked user can change Hydrus (domains, trash), which
   matches spec 16's rule that the linked user acts as the admin. In single-user mode every request is `default`, the
   linked user, so all of it works without a token.
2. ~~**Should making a row sync it straight away?**~~ **Answered:** yes, for new rows only. A row made from Hydrus has
   never been in Mimi, so its first sync only copies Hydrus's tags and ratings in and changes nothing in Hydrus. This
   is the one exception to spec 16's rule that syncing is explicit. Rows that already existed still wait for a
   manual sync (see Search, step 4).
3. ~~**Loaned rows that are no longer used.**~~ **Answered:** rows that were passed over are kept (they may hold user
   data, and Discover needs to remember what it showed). Ignored ones are trashed in Hydrus and deleted in Mimi (question
   7). Rows with no file left anywhere (trashed in Hydrus itself, or gone from Hydrus some other way) are treated as
   lost rather than deleted, because Mimi can't tell why the file went. They keep their data and stay in
   `GET /media/unmounted`, so they can be found and deleted. Only rows with `inHydrus = 1` are left out of that list,
   whether or not a connection exists, so disconnecting doesn't fill it.
4. ~~**Should buying run as a background job?**~~ **Answered:** no. It runs while the request waits, capped at 100
   files. Buying happens at the end of a session on a short list. If large buys become common, it can move to a job
   like the sync.
5. ~~**Sending local files to Hydrus**~~ (the opposite of buying). **Answered:** left to a later spec. Spec 16 listed it
   for this spec, but neither Discover nor the idea doc needs it.
6. ~~**Search paging.**~~ **Answered:** `count` only, with no `offset`, matching `GET /media`. Mimi's work grows
   with each file it returns (metadata, new rows, first syncs, thumbnails), so the cap is what matters. Hydrus's own
   search is cheap: against a 3,759-file library, a full search took about 15 ms, and metadata with tags for 500 files
   took about 155 ms. An `offset` wouldn't work with `random` (a new order on every call) and would shift with new
   imports under `imported`. Discover fetches one batch, and clients can narrow a search with Hydrus terms such as
   `system:limit` or `system:import time`. Paging is left to the future `GET /media?hydrus=true`
   ([unified-media-search.md](../ideas/unified-media-search.md)), which has to decide it for local and Hydrus media
   together. Adding a parameter then won't break clients, whereas removing one would.
7. ~~**Trash and delete in one call.**~~ **Answered:** trashing from Mimi always deletes in Mimi, with no flag. Nothing
   in Discover or the idea doc trashes a file while keeping its row, and Mimi is meant to drive most removals. To keep
   that safe, the trash route takes loaned rows only (so it never deletes a local file's row), and the domains route
   refuses a removal that would send a file to the trash. Hydrus runs first, and only the rows it trashed are deleted.
   Like the other domain actions, it needs the linked user, even though `DELETE /media` alone doesn't.

## Implementation notes

Built from [implementation.md](implementation.md). Where the build differs from this spec, or settles something it
left open:

- **Search makes new rows and syncs them in one transaction**, not as steps 3 and 4 in two transactions. So a new row
  is never saved without the tags its first sync brought in. To do this, the spec 16 sync's batch was split: the
  metadata read happens outside the transaction, and `syncBatchInTransaction` runs inside the caller's. Search runs it
  in **pull-only** mode: a plan that would write anything to Hydrus throws and rolls the search back. A brand-new row
  has nothing in Mimi to send, so this never happens in practice, and a test checks the guard.
- **Search asks Hydrus to leave out unsupported types** with `system:filetype = jpeg, png, webp, gif, animated gif,
  mp4, webm` (already in the Search section above). `unsupported` also counts a file that left every local domain
  between the search and the metadata read.
- **`count` is the first `count` matches; there's no `offset`** (open question 6).
- **A thumbnail Mimi can't decode redirects to `/hydrus/files/<hash>`**, as a local file's redirects to the file. The
  `502` without a redirect is for when Hydrus can't provide the file at all.
- **`GET /hydrus/files/<hash>`** waits at most 5 seconds for Hydrus to start answering, but sets no limit on the body,
  so a long video isn't cut off. It sends `Cache-Control: public, max-age=31536000, immutable`, because a file's
  content is fixed by its hash. It accepts the hash in any case, and answers `416` when Hydrus does. A file Hydrus no
  longer has is a `502`.
- **A dry-run sync doesn't update `HydrusFiles`**, as it writes nothing else. A real sync updates the `HydrusFiles` rows
  that exist, and makes none.
- **Buying** downloads to `.<hash>.<random>.mimi-download` in the import directory. That isn't a supported type, so
  startup sync never picks one up, and it's always removed afterwards. A download that goes 30 seconds without data is
  given up. If a file is already at `<hash>.<extension>`, it's kept and registered instead. An item deleted in Mimi
  while it downloads is `failed`, and the downloaded copy is removed. A bought item starts the perceptual hash job.
- **Trashing checks "no local file" again inside the delete's transaction** (`deleteMedia`'s new `skipMounted`
  option). So an item bought while Hydrus was trashing it is reported as `local` and kept.
- **Domain actions** copy before they remove, so a move between domains never passes through "no domain". A file
  whose copy failed isn't removed from anywhere. Answers are `{ results: [{ id, status, reason? }] }`, for buying too.
- **`GET /hydrus`'s `missingPermissions`** lists *import and delete files* when the key lacks it, but `POST
  /hydrus/sync` doesn't require it.
- **A search where a synced tag or rating service has gone from Hydrus answers `409`**, as the sync would fail, and the
  connection needs updating.
- **Unknown IDs** are `not loaned` (for buying and trash) or `not in Hydrus` (for domains), with no separate status.

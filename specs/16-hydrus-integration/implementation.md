# Implementation Plan: Linking to Hydrus

Implements `specs/16-hydrus-integration/spec.md`. Migration 2 adds the sync record (`HydrusMedia`, `HydrusTags`).
New modules: a Hydrus API client, a pure sync planner, a background sync job, a connection service and the
`/hydrus` router. Existing code changes in three places: tag and user-data writes get versions that run inside the
caller's transaction, tag ranking marks affinities stale when a media item's tags change, and `GET /media/:id` and
`GET /status` report Hydrus state.

The Hydrus API details below were checked against the
[Hydrus Client API docs](https://hydrusnetwork.github.io/hydrus/developer_api.html) and against the user's own
Hydrus (version 693, API version 96).

## Decisions

| Topic | Decision |
| --- | --- |
| One transaction per batch | Each batch of up to 100 media runs in a single `withTransaction`: read Mimi and the record, plan, send Hydrus its writes, re-read Hydrus, apply Mimi's changes, write the record, commit. Every write in the app is queued through `withTransaction`, so a Mimi edit made during a sync waits for the batch and is applied after it. The spec's "edited after the sync read it" case can't happen. The cost is that other writes wait while a batch talks to Hydrus (a local API, so well under a second for most batches). _Stronger than the spec's edge case, and simpler._ |
| Failed Hydrus writes | A Hydrus error inside a batch throws. The transaction rolls back, so Mimi and the record are untouched, and the job stops with state `failed` and the error in the report. Hydrus may have taken part of the batch. That's safe: when both sides already agree, the rules do nothing. |
| Hydrus changing during a batch | Metadata is read at the start of the batch. Changes the user makes in Hydrus in the following second can be missed or overwritten. Accepted. |
| Knowing what Hydrus stored | After writing, the batch re-reads metadata for the items it changed in Hydrus, and records Hydrus's actual strings (Hydrus cleans tags when it stores them). |
| Matching | Linked = `file_id` isn't `null` and `file_services.current` has at least one service of type 2 (local file domain). Trash (type 14) doesn't count. Service types come from `/get_services` at the start of each sync. |
| Record keyed by settings | `HydrusMedia` stores the linked user and the services its ratings were read from, and which tag services it has a record for. A recorded rating counts only when its `userID` and `ratingService` match the current settings (the same for reactions). So changing the linked user or a rating service needs no mass update. Removing a tag service from `tagServices` still deletes its `HydrusTags` rows, as the spec says. _The spec's schema had only `rating`, `reaction` and `syncedAt`: without these columns, "no record" and "recorded as unrated" can't be told apart._ |
| First sync for each service | Each part of the record is checked on its own. A tag service missing from the item's `tagServices`, or a rating whose key doesn't match, gets first-sync rules, while the item's other parts use the three-way rules. |
| Tag comparison | Mimi tags are compared to Hydrus tags by `normalizeTag` of the Hydrus string. A Hydrus tag that `normalizeTag` rejects, or that starts with `-`, is skipped, listed in the report and never recorded. It shows up again in every report until it's fixed in Hydrus, and the "Mimi = union" rule excludes it. Deletes sent to Hydrus use Hydrus's own string. Tags added from Mimi are sent in Mimi's normalized form. |
| Hydrus write calls | Tags: one `POST /add_tags/add_tags` per changed item, with `service_keys_to_actions_to_tags` (`"0"` add, `"1"` delete) and the defaults for `override_previously_deleted_mappings` (true: a Mimi edit counts as the user's own) and `create_new_deleted_mappings`. Ratings: `POST /edit_ratings/set_rating` takes `hashes`, so the batch groups items by (service, value) and sends one call per group. |
| Metadata calls | `GET /get_files/file_metadata` with `hashes` (JSON, percent-encoded), 100 at a time (the Hydrus client itself uses 256). `include_services_object=false` to keep responses small. |
| Rating validation | `ratingService` must be type 6 with `max_stars === 5` and either `allows_zero === true` or `min_stars === 0`. `reactionService` must be type 7. Tag services must be type 5 (local tag domain). |
| Permissions | 2 (edit file tags), 3 (search for and fetch files) and 9 (edit file ratings), unless `permits_everything`. Missing permissions don't stop `PUT /hydrus` from saving: they're reported in its response and in `GET /hydrus`. `POST /hydrus/sync` answers `400` if any are missing, before starting. |
| Unreachable Hydrus on `PUT` | `PUT /hydrus` needs Hydrus to check the services and fill in defaults, so it answers `502` and saves nothing when Hydrus can't be reached. `DELETE /hydrus` never contacts Hydrus. |
| Defaults on first save | `url`: `http://localhost:45869`. `tagServices`: every type 5 service. `pushTagService`: the `my tags` service (key `6c6f63616c2074616773`, the same in every Hydrus) if synced, otherwise the first synced service. `ratingService` and `reactionService`: the only valid service of that type, or `null` if there are none or several. |
| Body rules for `PUT /hydrus` | Allowed keys: `url`, `accessKey`, `userID`, `tagServices`, `pushTagService`, `ratingService`, `reactionService`. Unknown keys give `400`. `accessKey` must be 64 hex characters and is required on the first save. `userID` must name an existing user. `url` must be `http:` or `https:`. `tagServices` must be non-empty, and `pushTagService` must be in it. |
| Changing `url` | Doesn't clear the record (it's usually the same Hydrus on another port). To start fresh against another Hydrus, `DELETE /hydrus` and connect again. |
| Linked-user guard | `requireLinkedUser` middleware: `404` with no connection, `403` when the caller isn't the linked user. On `PUT /hydrus` it applies only once a connection exists. `GET /hydrus` needs only `authenticate`. |
| Connection state | `GET /hydrus` calls `/verify_access_key` live, with a 5-second timeout: `connected`, `unreachable` (network error or timeout) or `unauthorized` (401, 403 or 419). It also returns the Hydrus version and `missingPermissions`. |
| Request timeouts | Every other Hydrus request: 30 seconds. Node's global `fetch` with `AbortSignal.timeout`, so no new dependency. |
| Report | Kept on the job in memory. Shape: `{ dryRun, state, startedAt, finishedAt, error?, totals, items, skippedTags, displayOnlyTags }`. `totals` has `checked, linked, mimiTagsAdded, mimiTagsRemoved, hydrusTagsAdded, hydrusTagsRemoved, mimiRatingsChanged, hydrusRatingsChanged, conflicts, skippedItems`. `items` lists only items with a change, a conflict or a skip. `displayOnlyTags` is the total count, across linked items, of normalized display tags that aren't in the item's storage tags. |
| Rank staleness | New `onMediaTagsChanged(db, mediaIDs)` in `service/rankService.ts`: marks stale every user with a comparison involving those media (`getUserIDsComparingMedia` + `markStale`). `setMediaTags` calls it when the links change, which fixes the existing gap for `PUT /media/:id`, and the sync calls it once per batch. _Decided while planning (asked and answered)._ |
| Writes inside the sync's transaction | `withTransaction` calls queue rather than nest, so calling `setMediaTags` or `applyUserMediaChanges` from inside a batch would deadlock. Each is split into a checked public function and an `...InTransaction` core that the public one wraps. `userMediaService.ts` stays the only code that writes `UserMedia`. |
| Deleting media and users | `deleteUserDataForMedia` also deletes the item's `HydrusMedia` and `HydrusTags` rows. Nothing deletes Media rows yet, so this is ready for when something does. `deleteUserDataForUser` calls `onUserDeleted` in the Hydrus service, which sets the connection's `userID` to `null` if it was that user. With no linked user, ratings don't sync, and anyone can `PUT /hydrus` to claim the link. |
| Testing Hydrus | `createApp` gets an optional `hydrusClientFactory(settings)`, with the real client as the default. Service and integration tests use `test/helpers/fakeHydrus.ts`, an in-memory Hydrus behind the same `HydrusClient` interface. The client's own tests use a small `node:http` stub server that checks request shapes. No test needs a running Hydrus. |

### Schema (migration 2)

```sql
CREATE TABLE HydrusMedia (
    mediaID INTEGER PRIMARY KEY REFERENCES Media(id),
    userID INTEGER REFERENCES Users(id),     -- linked user when the ratings were recorded
    tagServices TEXT NOT NULL DEFAULT '[]',   -- JSON array: tag services this item has a record for
    ratingService TEXT,                       -- NULL: no rating recorded
    rating INTEGER CHECK (rating BETWEEN 0 AND 5),
    reactionService TEXT,                     -- NULL: no reaction recorded
    reaction TEXT CHECK (reaction IN ('like', 'dislike')),
    syncedAt INTEGER NOT NULL
);
CREATE TABLE HydrusTags (
    mediaID INTEGER NOT NULL REFERENCES Media(id),
    serviceKey TEXT NOT NULL,
    tag TEXT NOT NULL,                        -- exactly as Hydrus stores it
    PRIMARY KEY (mediaID, serviceKey, tag)
);
```

The primary keys cover every lookup the sync makes (by `mediaID`). `CURRENT_VERSION` becomes 2.

The connection lives in `Settings` under `hydrus` as JSON:
`{ url, accessKey, userID, tagServices, pushTagService, ratingService, reactionService }`.

### Planner rules (for one item)

`planItem` is a pure function. Its input is Mimi's normalized tags, the Hydrus storage tags for each synced
service, the recorded tags for the services that have a record, the push service, and the Mimi, Hydrus and recorded
values for `rating` and `reaction` (recorded values only when their keys match). Its output is Mimi's final tag set,
`{ add, delete }` for each Hydrus service, the new values for each side, the conflicts and the skipped tags.

- R = the union of recorded services' tags (normalized). Mimi added = M − R − (every Hₛ). Mimi removed = R − M.
- For a recorded service: Hydrus added = Hₛ − Rₛ, Hydrus removed = Rₛ − Hₛ. For a service with no record:
  Hydrus added = Hₛ − M, and nothing counts as removed.
- Final Mimi tags = (M ∪ Hydrus added) − Mimi-removed tags − Hydrus-removed tags that no synced service still has
  (after Hydrus's own deletes for Mimi removals are applied).
- Hydrus actions: each Mimi-added tag goes to the push service. Each Mimi-removed tag is deleted from every service
  whose Hₛ has it.
- Conflict, tags: Mimi removed a tag that Hydrus added to another service in the meantime. The delete wins, and the
  report counts a conflict.
- Ratings, per field: no matching record → copy the value only one side has, and if both differ, Mimi wins (a
  conflict). With a record: only Hydrus changed → Mimi takes it. Only Mimi changed → Hydrus takes it. Both changed
  to different values → Mimi wins (a conflict).

## Files

| File | What |
| --- | --- |
| `repository/schema.ts` | Migration 2 |
| `repository/hydrus.ts` | Connection setting (via `getSetting`/`setSetting`), record reads and writes, deletes by media, by service and all |
| `service/hydrusClient.ts` | `HydrusClient` interface, `createHydrusClient({ url, accessKey })`, error types (`HydrusUnreachableError`, `HydrusAuthError`, `HydrusRequestError`) |
| `service/hydrusPlanner.ts` | `planItem` and the tag/rating mapping helpers. No I/O |
| `service/hydrusSync.ts` | `runBatch` (one transaction) and `runSync` (all batches, report) |
| `service/hydrusSyncJob.ts` | `createHydrusSyncJob(db, clientFactory)`: `start`, `status`, `report`, `whenIdle`, like `thumbnailJob.ts` |
| `service/hydrusService.ts` | Get, save and delete the connection, list services, defaults, validation, `onUserDeleted` |
| `routes/hydrus.ts` | The `/hydrus` routes and `requireLinkedUser` |
| `service/tagService.ts` | `setMediaTagsInTransaction`, plus the rank hook call |
| `service/userMediaService.ts` | `writeUserMediaInTransaction`. Media and user cleanup hooks |
| `service/rankService.ts` | `onMediaTagsChanged` |
| `service/mediaService.ts`, `entity/mediaNode.ts` | `hydrus: { syncedAt } \| null` on `MediaDetail` |
| `app.ts`, `bin/www.ts`, `routes/status.ts` | Wiring: `hydrusClientFactory`, `hydrusSync` job, `/hydrus` mount, `hydrusSync` in `/status` |
| `test/helpers/fakeHydrus.ts`, `test/helpers/index.ts` | Fake Hydrus. `createTestApp` accepts it |
| `README.md` | Hydrus setup: making the access key, the permissions, first sync with a dry run |

## Tasks

Each task ends with its tests passing and the whole suite green.

1. **Schema and repository.** Migration 2 and `repository/hydrus.ts`. Tests: migrating from 1 to 2 keeps data, and
   foreign keys hold. Round-trip tests for the record and the connection setting.
2. **Transaction-safe writes and the rank hook.** Split `setMediaTags` and the `UserMedia` write path. Add
   `onMediaTagsChanged` and call it from `setMediaTags`. Tests: existing tag and user-media tests unchanged. New:
   `PUT /media/:id` marks the users stale who have comparisons involving that media, and leaves other users alone.
3. **Hydrus client.** Every call the sync and connection need: `verifyAccessKey`, `getServices`,
   `getMetadata(hashes)`, `addTags(hash, actions)`, `setRating(hashes, serviceKey, value)`. Tests against a stub
   server: the access key header, JSON encoding in query strings and bodies, timeout → unreachable, 401/403/419 →
   auth error, other statuses → request error with Hydrus's message.
4. **Fake Hydrus.** Services, files (hash, file domains, storage and display tags for each service, ratings), and the
   same writes. It cleans tags the way Hydrus does for the cases tests need (lowercase, trimmed), and can be set to
   fail the next write. Every call is logged, so tests can assert on calls.
5. **Planner.** `planItem` with a unit test for each row of the spec's tag table, each rating rule, first sync for
   tags and ratings, a new service on a recorded item, rating keys that don't match, the tag conflict, skipped tags,
   and both sides already agreeing (no actions).
6. **Sync runner and job.** `runBatch`/`runSync`, and the job with its report. Tests with the fake: a dry run writes
   nothing on either side. A first sync gives the union on both sides. After any sync, Mimi tags equal the union of
   synced services. Only the linked user's data is read or written. Unlinked and trashed files are skipped. A failed
   Hydrus write leaves Mimi and the record unchanged, and the next sync finishes without removing anything. An edit
   made during a batch (a `PATCH /user/media` issued while the fake is blocked mid-batch) survives. A second sync
   while one is running is refused.
7. **Connection service and routes.** `/hydrus` routes, defaults, validation and the linked-user guard. Tests:
   `accessKey` never appears in a response. Every `400` and `502` case. `403` for other users. `DELETE` clears the
   record but not Mimi's tags or user data, and the next sync is a first sync. Removing a tag service deletes its
   record rows.
8. **Wiring and media detail.** `app.ts`, `bin/www.ts`, `/status`, `GET /media/:id`. Tests: `/status` has
   `hydrusSync`. `hydrus` is `{ syncedAt }` or `null`. With no connection, every existing route behaves as before.
9. **Worked example and cleanup hooks.** An integration test that follows the spec's worked example from end to end
   against the fake. Unit tests for the media and user cleanup hooks.
10. **Docs.** README setup section. Add an "Implementation notes" section to the spec listing where this plan
    differs from it: the transaction per batch, the extra `HydrusMedia` columns, `502` on an unreachable `PUT`,
    `400` on missing permissions at sync time, and the rank staleness fix.

## Acceptance

The spec's acceptance list, plus:

- `PUT /media/:id` marks tag-ranking affinities stale for the users it affects.
- Tests on the planner cover every rule in "Planner rules" above.

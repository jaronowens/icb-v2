# Summary: Hydrus loaned media

Implements [spec.md](spec.md) following [implementation.md](implementation.md). All 11 tasks are done. Mimi can now
search Hydrus, show and rate files only Hydrus has, buy them, and move or trash them in Hydrus.

Built by Claude Opus 5.5 (`claude-opus-5-5`) in one session, with no subagents, in about 41 minutes of wall-clock time
from the baseline test run to the final one. `progress.md` was skipped at the user's request, so there's no time per
task. This session can't measure tokens, so none are reported.

## Results

- **Tests:** 1,177 passing, up from 1,108 at the start, with none failing. 69 are new, and 12 existing ones were
  updated for the new `fileSource` field, `importDirectory` and the new permission.
- **Type check:** the app is clean. The tests have one error, in `test/integration/rank.test.ts:162` (`'patch'` isn't
  in a helper's method list). It was there before this work and is left alone.
- **Live check against the real Hydrus** (task 10): all 22 checks passed against the `mimi-testing` domain. It used a
  throwaway database and folders in the session's scratchpad, never the real `db/`.

## What changed

| Area | Files |
| --- | --- |
| Schema | Migration 4: `HydrusFiles` (`repository/schema.ts`); new `repository/hydrusFiles.ts` |
| Hydrus client | `searchFiles`, `getFile` (timeout on headers only), `migrateFiles`, `deleteFiles`; metadata gains `mime`, `size`, `width`, `height`; `fileFacts`, `isInLocalDomain` (`service/hydrusClient.ts`) |
| File-source rule | New `service/fileSource.ts`; used by `mediaService.ts` (one `toNode` replaces the mounted and unmounted builders) and `collectionService.ts`. `MediaNode.fileSource` added |
| Sync | `runBatch` split into a metadata read and `syncBatchInTransaction`; pull-only mode; `HydrusFiles` refreshed by every real sync (`service/hydrusSync.ts`) |
| Loaned media | New `service/hydrusFilesService.ts`: search, file streaming, thumbnail loader, buying, domain and trash actions. New routes in `routes/hydrus.ts` |
| Thumbnails | `ensure` takes a path or a loader (`service/thumbnailService.ts`); the fallback follows the file-source rule (`routes/thumbnails.ts`) |
| Deletion | `purgeMediaRows` deletes `HydrusFiles`; the snapshot falls back to `<hash>.<extension>`; `deleteMedia` gains `skipMounted` |
| Connection | `importDirectory` in `PUT /hydrus`; `ACTION_PERMISSIONS` reported by `GET /hydrus` but not required to sync |
| Shared | `parseMediaIDList` in `util/body.ts` (`parseDeleteBody` now uses it); `HYDRUS_MIME_TYPES` and `HYDRUS_FILETYPE_TERM` in `util/fileTypes.ts` |
| Docs | README: endpoint table, `fileSource`, "Loaned media" section, roadmap row. Spec: updated for the filetype filter, plus "Implementation notes" |
| Tests | Fake Hydrus: file bytes, search, Range, migrate and delete with trash rules. New: `hydrusFiles` (unit), `loanedMedia`, `hydrusSearch`, `hydrusFiles`, `hydrusBuy`, `hydrusActions`, `hydrusDiscover` (integration) |

## Decisions made during planning, with the user

- **Search asks Hydrus to filter file types** (`system:filetype = …`), so `total` counts only usable files. Checked
  against the real Hydrus: it left out exactly the 5 unsupported files out of 3,759.
- **No `offset` on search**, only `count`. Hydrus search is cheap (about 15 ms for 3,759 files); Mimi's work for each
  file returned is the real cost. Paging is left to the future `GET /media?hydrus=true`
  ([unified-media-search.md](../ideas/unified-media-search.md)).
- **Live checks with a write key**, using the user's `mimi-testing` domain. Copying into `my files` and removing the
  file again was approved for the domain test.

Everything else that differs from the spec or fills it in is listed in the spec's "Implementation notes".

## Bugs and problems found and fixed along the way

- **Collection covers would have been blank for loaned items.** Covers and list thumbnails are built from a lighter
  query (`getMediaPreviewRowsByIds`) than nodes are. It now joins `HydrusFiles` and goes through the same rule.
- **A bad `include` would have been rejected only after the search had already made rows.** Includes are now checked
  before anything reaches Hydrus.
- **Buying an item that's deleted in Mimi mid-download would have left the file in the import directory.** The copy is
  now removed when the buy is what put it there.
- **Trashing could, in a narrow race, have deleted a row bought a moment earlier.** The "no local file" check now runs
  again inside the delete's transaction (`skipMounted`), so the row is kept and reported as `local`.
- **`DELETE /media` would have started returning `skipped: []`** after `deleteMedia` gained that field. The route now
  returns `{ deleted, notFound }` as before.
- **A whole-request timeout on file downloads would cut off long videos.** The existing client's 30-second timeout
  covers the body too. `getFile` times only the wait for headers (5 s), and buying uses a 30-second idle timeout.
- In tests: fixture images are local files in the default test app, so tests that need Hydrus-only images either skip
  the startup sync or generate images with `sharp`.

## Live check results (real Hydrus 693, API 96, `mimi-testing` domain)

| Check | Result |
| --- | --- |
| Connect, no missing permissions | pass |
| Search `mimi-testing`: total 24, 24 items, 0 unsupported, 0 deleted | pass, 64 ms including making and syncing 24 rows |
| Every item loaned, with tags and a rank score | pass |
| Second search reuses the rows | pass, 22 ms |
| 24 first-sync records written | pass |
| Search of every local domain | pass (3,778 files) |
| Stream a jpg, bytes match the hash | pass |
| `Range` on a jpg, and in the middle of an mp4 | pass (`206`) |
| Unknown hash | pass (`404`) |
| jpg and png thumbnails made from Hydrus | pass, about 100 ms each |
| Buy a jpg: verified, row local with tags kept, nothing else in the folder | pass, 25 ms |
| Removing from the last domain is refused as `use trash` | pass |
| Copy into `my files`, then remove from `my files` | pass; Hydrus shows the file in `mimi-testing` only afterwards |
| Trash a file: deleted in Mimi, blacklisted, gone from the domain | pass |

**For the user:** one file from the live check is in Hydrus's trash, with the reason "Mimi spec 18 live check":
`90145ed34513c67f280e8231c464924bfd2b7ef3eeae8dcc5a1a320b002997e3`. Restore it in Hydrus if you want it back in
`mimi-testing`. The bought file's copy and the test database are in the session's scratchpad, not in the repo.

## Not changed

- `specs/ideas/hydrus-integration.md` was already modified before this session, and isn't part of this work.
- Nothing is committed.

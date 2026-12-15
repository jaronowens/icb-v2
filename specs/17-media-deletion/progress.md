# Progress: Media deletion

Tracks `implementation.md`. Every task is done in the main session by Claude Opus 5.5 (`claude-opus-5-5`), with no
subagents. Times are wall-clock, from the session's own timestamps. Token counts are estimates: the session can't read
its exact per-task usage, so they're approximate input + output tokens for the work in that task.

Baseline before starting: 1,068 tests passing.

| # | Task | Status | Model | Time | Tokens (est.) | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Schema and repository | Done | Opus 5.5 | 3m 48s | ~60k | Includes reading the code the plan touches and the baseline run. Migration 3 (`imageHash` is `NOT NULL PRIMARY KEY`: a plain `TEXT PRIMARY KEY` allows NULL in SQLite), `repository/deletedMedia.ts`. 4 new tests (1,072 passing) |
| 2 | Purge and delete | Done | Opus 5.5 | 4m 26s | ~45k | Repository cleanup in `collections.ts`, `media.ts` and `local.ts`; `service/mediaDeletionService.ts` with `purgeMediaRows`, `deleteMedia` and body parsing. The startup blacklist filter from task 4 went in here too, as it's one line in the same file. The rollback test injects its failure with a temporary SQLite trigger, so there's no test hook in the code. Two tests failed on their first run: the test helper `insertMountedTestMedia` doesn't set `Local.mediaID`, so the setup now links them. 11 new tests (1,083 passing) |
| 3 | Thumbnails | Done | Opus 5.5 | 1m 46s | ~30k | `remove`, `allow`, the removed set and the `'removed'` kind. A queued thumbnail of a removed hash is also refused when its turn comes, so it isn't decoded for nothing. 6 new tests (1,089 passing) |
| 4 | Blacklist at startup and in `POST /media` | Done | Opus 5.5 | 1m 37s | ~25k | `addLocalFile` returns a blacklist marker from both the new-file and already-registered paths. The route answers `409 { error, imageHash }` after the commit. 5 new tests (1,094 passing) |
| 5 | Restore | Done | Opus 5.5 | 2m 10s | ~20k | `restoreHash`, `listDeleted`. One test assumed `scene-a.png` is the representative file, but `scene-a-copy.png` was indexed first; it now reads the representative from the database. 4 new tests (1,098 passing) |
| 6 | Routes | Done | Opus 5.5 | 1m 55s | ~30k | The four routes replace the `501` stub. Three existing tests that expected `501` were updated, and two of them were merged into one. 9 new tests (1,106 passing) |
| 7 | Worked examples | Done | Opus 5.5 | 1m 18s | ~20k | The local-file example with two restarts, and the Hydrus check. Both passed first time (1,108 passing) |
| 8 | Docs | Done | Opus 5.5 | 2m 2s | ~25k | README: deleting section, endpoint rows, collection note, roadmap row. Spec: "Implementation notes". Stale comments in `userMediaService.ts` and its test fixed. `npm run build` clean (1,108 passing) |

## Totals

- **Time:** 19m 2s wall-clock, from the first file read to the last test run.
- **Tokens:** about 255k, estimated (see the note at the top).
- **Tests:** 1,068 → 1,108 passing, none failing.

# Summary: User Data

Implements `specs/13-user-data/spec.md` following `implementation.md`. Progress and timings are in `progress.md`.

## What was built
- **Schema (migration 8):**
  - `UserMedia`: per user and media, `rating` (0–5 or null), `reaction` (`like`/`dislike`/null), and `views` and
    `picks` counters, enforced by CHECK constraints, with indexes for each filter and sort.
  - `SavedSearches`: name (unique per user, ignoring case), description, normalized query JSON, position, timestamps.
  - `UserApps`, `AppMediaData` and `AppDocuments`: installed apps with their settings, per-media app data, and app
    documents, all stored as JSON the server doesn't interpret.
  - `CURRENT_VERSION` is now 8.
- **Core user data (`/user/media`):** `GET /:mediaID`, `GET /?ids=` (in the order asked), and a batch `PATCH /` that
  checks every entry before writing anything. `applyUserMediaChanges` is the only code that writes `UserMedia`, and is
  marked as the hook point for a future Hydrus sync. Counters only change through atomic increments.
- **`GET /media`:**
  - Filters `reaction`, `rating`, `picks` and `views`, each a comma list (`rating=none,4-`). Media the user has never
    touched counts as unrated, no reaction, 0 views and 0 picks.
  - `sort=id|rating|picks|views`, with `count` applied after sorting.
  - `include=user` and `apps=<list>|*` add the caller's data, using one bulk query each. `GET /media/:id` takes the
    same two parameters.
- **Apps:** `/user/apps` installs, updates, reorders and uninstalls apps (`?purge=true` also deletes their data).
  `/apps/:appID` reads and batch-updates per-media data (`set` merges, `inc` adds, both atomic), pages through all of
  an app's data, and stores documents under path-like keys. JSON values are capped at 64 KiB.
- **Saved searches (`/search`):** create, read, update, reorder, delete, and `GET /:id/media` to run one with
  per-request overrides. Queries are validated with the same parser as `GET /media` and stored normalized.
  `unknownTags` points out deleted tags. Renaming or merging a tag rewrites every saved search that uses it, in the same
  transaction.
- **Auth:** every `/media` and `/tags` route now requires a token in multi-user mode. Single-user mode needs none.
  Image files and thumbnails are still served without one.
- **Cleanup functions, for later features:** `deleteUserDataForMedia` and `deleteUserDataForUser` run inside the
  caller's transaction. Nothing calls them yet, since media and users can't be deleted.
- **Other changes:** `express.json` accepts bodies up to 2 MB and bare JSON values (`strict: false`), for large
  batches and documents that are strings or numbers.
- **Docs:** `README.md` has sections for the new routes, the new `GET /media` parameters and token rules, rows in the
  endpoints table, and User Data ✅ in the roadmap. `spec.md` has an "Implementation notes" section.

## Tests
880 passing, 0 failing (from 455 before this work). `tsc` is clean.
- Six new test files: unit tests for the user media, app and saved search services, and integration tests for
  `/user/media`, `/user/apps` with `/apps/:appID`, and `/search`.
- Existing files extended: the new query parameters and the serialize/parse round trip; `GET /media` filters, sorts,
  includes and token rules; `401`s on `/tags`; migration 8 and a 7 → 8 test that keeps existing data.
- They cover: concurrent increments (25 at once, each seeing a different running total) on both batch routes;
  isolation between users; paging that returns every entry exactly once; 5,000-entry batches over 100 KB; tag renames
  rewriting saved searches, including negated terms and OR groups.

Migration 8 also ran on a copy of the real database: row counts were unchanged, and user data, filters, sorting and a
saved search all worked against it.

## Bugs found and fixed
- **Bare JSON documents would have been rejected** (found while planning the docs). `express.json()` is strict by
  default and refuses a body that's a bare string or number, but app documents can be any JSON value. Fixed with
  `strict: false`. Routes that need an object still check for one.
- **The cleanup functions couldn't have been called inside a transaction** (main-session review). They opened their own
  transaction, and `withTransaction` doesn't nest, so the future media or user delete would have deadlocked if it
  called them inside its own transaction. Now they run inside the caller's transaction.
- **Docs that didn't match the build** (main-session review): the README described the bad-entry list as a separate
  field (it's in the `error` message), and was missing the `__proto__` rule, the `Location` header on app install, and
  the `ids`/paging restriction.
- Step 5 found no bugs in the code. All new tests passed against Steps 1–4.

## Differences from the spec
Listed in the spec's "Implementation notes" and in the plan's Decisions table:
- Two include parameters (`include=user` and `apps=...`).
- Filters take comma lists.
- `/tags` also requires a token.
- `GET /user/media?ids=` was added.
- App-data increments are atomic through the transaction queue rather than one SQL statement.

The build also made these choices:
- Bad-entry lists go in the error message text, because the error handler only sends `message`.
- `__proto__` is refused as a key.
- `?ids=` can't be combined with paging.

## Left for later
- **Error responses can't carry structured data.** The error handler in `app.ts` only sends `{ error: message }`, so
  batch errors are a list inside the message. Letting it pass through a structured field (e.g. `entries`) would be
  cleaner for the front end, and would change every route's error shape, so it's left as a separate change.
- **Import loop.** `tagService` → `savedSearchService` → `mediaService`/`queryParams` → `tagService`. It works
  because nothing runs while the modules load. Moving `normalizeTag` into a small module of its own would break the
  loop.
- **Media existence checks happen just before the write transaction** in the batch routes, not inside it. That's
  safe while media can't be deleted, but should move inside when `DELETE /media` is built.
- Out of scope, as planned: user data in collection responses, server-side filtering on app data, merging user data
  when media merge, Blurbs, TrueSkill, Hydrus sync, and sharing saved searches.

> **Replaced by [spec 19](../19-hydrus-mirror/spec.md):** instead of a `hydrus=true` parameter, a sync mirrors chosen
> Hydrus file domains as loaned rows, and `GET /media` returns local and loaned rows together, paged. This note is kept
> for the history of the decision.

*Noted by Claude while drafting [spec 18](../18-hydrus-loaned-media/spec.md), from the user's comments. This isn't a
design yet, only a record of the decision and the problems to solve, so it doesn't get lost.*

## The idea

The front end will have a **browse** screen: it pulls in media by query and shows it in a lightbox, with information
and editing options for the current item in an info panel. With an active Hydrus connection, Hydrus files should show
up in those results alongside local media.

Spec 18 keeps `GET /media` local-only and adds a separate Hydrus search (`GET /hydrus/files`). The front end could
merge the two, but that pushes query translation, paging, sorting and removing duplicates onto the client. **Decision:**
do it on the server instead, as a `hydrus=true` parameter on `GET /media` in a later spec, so the front end only has
one list to handle.

## What's already in place after spec 18

- Loaned rows are ordinary Media rows, so the lightbox and info panel work the same for both kinds of item. `fileSource`
  on each node tells the info panel which actions apply (delete for local files; buy, domains and trash for loaned
  ones).
- Local files that Hydrus also has come back from Hydrus search as the same node (same `id`, `fileSource: 'local'`),
  so duplicates can be removed by `id`.

## Things to think through later

- **One query, two languages.** `GET /media`'s tag query has to be turned into Hydrus search terms. Plain tags are
  easy. Namespaces, tags with different names on each side, and Mimi-only filters (user data, collections, rank) are
  not. Which Mimi filters can be applied to Hydrus results after the fact, and which make `hydrus=true` invalid?
- **Merged sorting and paging.** Neither `GET /media` nor `GET /hydrus/files` has an `offset`: both take only `count`
  (spec 18, open question 6, left paging to this spec on purpose). Hydrus returns every match at once with no limit
  parameter. A merged page needs both lists up to that point, sorted by a key both sides have (import time?). Offset,
  or a cursor that survives new imports? Hydrus search itself is cheap (about 15 ms for 3,759 files); Mimi's work for
  each returned file is the real cost.
- **Totals.** Local files that Hydrus also has are counted on both sides. Removing duplicates needs the hashes, not just
  the counts.
- **Row creation.** Spec 18's search creates loaned rows (and syncs them) for every file it returns. Should a merged
  browse do the same for every page it shows?
- **Saved searches and rank matchups.** Whether they should take `hydrus=true` too (spec 18 keeps them local-only).

I think spec 16--the first part of the Hydrus integration--was excellent. Syncing tag data based on file hash, and specifying which program controlled what, works pretty much exactly how I envisioned. However, I feel like Spec 18--the loaned file nodes--might have missed the mark. The place we're feeling that pain at the moment is `GET /media` only returning local nodes. There's a spec idea floating around about how to tie the two endpoints together via a `GET /media?hydrus=true` call, but I want to think for a bit if there's a deeper issue before we do that.
#### Hydrus search and Mimi search work similarly, but not entirely alike.
This is known and intended design, as Mimi is similar, but not identical, to Hydrus. However, I think the problem comes from the fact that Spec 18 split the differences up, but it did it at the endpoint, instead of earlier on in the process. **The current implementation of `GET /hydrus/files` is effectively Mimi searching through Hydrus**, which is why I think the use cases don't line up.

I looked back through some of the planning documents, and a few lines stood out to me. I don't know if these ideas or specifications were truly followed in our implementation.

> A **loaned media item** is an ordinary Media row whose file comes from Hydrus instead of from disk. Because it's an ordinary row, everything keyed on `Media.id` works for it without changes: tags, user data, collections, comparisons, app data and rank scores.
> *- specs\18-hydrus-loaned-media\spec.md*

> **Mimi owns all of the data needed for its own organization, but it can "loan" content from Hydrus.** An active Hydrus API connection makes the Hydrus database query-able in Mimi. It also enhances local media nodes that have a matching Hydrus hash.
> *- specs\ideas\hydrus-integration.md*

> **Syncing is an explicit action.** Nothing syncs in the background on its own. The user starts a sync, can preview it first, and gets a report of what changed.
> *- specs\16-hydrus-integration\spec.md*

### My proposal

#### 1. On Hydrus sync, create Media nodes for all valid content nodes, instead of waiting for them to be accessed.

The old design was planned when Media nodes couldn't be deleted, so it was trying to be conservative of the total number of media nodes in a way that no longer makes sense.
A previous Opus session answered a question for me: *"Approximately how much space does a Media row take up in the database? How many Media nodes could we have before we'd need to worry about stability?"*

The answer was, at current size, SQLite would go into the millions before running into a problem, and the first failure point would be `GET /media/unmounted` since it returns everything without a limit. Even then, we'd have to get to 10k nodes before that becomes an issue, and paginating any endpoint that might return that much data is a small change.

If we sync on an explicit action, like we were supposed to be doing anyway, we can get all of the work done at once. Then, Mimi can do all of its creation from the point of sync when the user is expecting it, and no longer needs to worry about batching work so it doesn't overload. That frees the Hydrus connection up to transfer preference data back and forth, and to pass the actual files through to front end Mimi.
Put another way: **On sync, Hydrus gives its library and organization to Mimi to play around with. Mimi can then choose what it wants to keep permanently, if anything.**

#### 2. `GET /media` returns Media nodes from Hydrus as well as Local nodes, as long as the connection is active.
This is considered a Mimi search, so it follows all of Mimi's rules. Discrepancy between tags and namespaces can be hashed out on sync, and if adding namespace support to Mimi isn't a big task, we can do that so the tags become more similar.

#### 3. Mimi can change some things about its data structure to better fit this rule.
Specifically, if Mimi's endpoints should paginate to cover off a 30k JSON response, we can do that. If there are other things that would make the implementation easier, we can evaluate them as well.
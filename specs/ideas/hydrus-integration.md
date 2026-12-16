I started working on ICB before I knew that Hydrus existed. While I was working on version 2 of the backend, I discovered it as a part of a broader search. After learning how powerful it was, I realized that it could realistically take the place of the backend I was building, and that it had years worth of development and technical aptitude on me that I wasn't going to be able to match.
I've been a Hydrus user for a while now, primarily for organization. It's way more effective than keeping flat folders and messy internet filenames, and it's a great tool for keeping better track of creators than flat files will ever be. And yet, I've realized that it's not the same program I had in my head, mostly because the use case of the final version of Mimi (the tentative new name for ICB once it gets to an alpha stage) differs from Hydrus's.

## Hydrus is for hoarders. Mimi is for curators.
This is a bit of an oversimplification (and and a little pretentious), but it's a useful analogy to get my point across.
Hydrus is very powerful and allows the user to automatically pull large swathes of the internet into their collection and organize them automatically. Most of the innovations (subscriptions, the PTR, downloaders) seem to in some way service that goal. Users often have collections that number in the tens to hundreds of thousands. There's even an explicit menu option called 'how boned am i?' that tells you "the ride never ends" when you have an inbox overflowing with media you've never interacted with.
I don't think this is an explicit intention--the developer states in his intro, "I want to help you do what you want with your stuff, and that's it", but it instead is a feature bias that's appeared over time, as generally the user base for Hydrus is people who accumulate huge disordered collections.
Mimi, conversely, is intended to curate a collection for which you have a deep preference. Most of its innovations are about trying to learn more about the user and their preferences, to make the experience of using it more personal. It then wants to turn that information outward to find you more things like what you've proven to really love.
If the internet was a field, Hydrus gives you a bunch of tools that let you download all the plants and tag them `grass`, `weed`, `dirt`; while Mimi is much more interested in walking with you through the field and finding two or three flowers it thinks you'll really like.

## Mimi and Hydrus
I want to lean on Hydrus for its **organization**. This is the main reason I want the integration, so Mimi can import tags and ratings from Hydrus, and send data that changes in Mimi back to Hydrus.
At the same time, I want Mimi to remain usable without Hydrus, which is why I pushed the integration out this long. Mimi should not be reliant on Hydrus in order to function--it's its own thing.

### Who owns the data?
When working through this idea before, I skipped this section, but I think it's probably the most important question to decide before specing the integration.

**Mimi has its own organization.**
It has (local) media, tags, collections, users, and user data. These are all needed in order to power apps. Mimi needs to own this data, always.
**Hydrus has its own organization.**
Hydrus makes media, tags, file domains, tag domains, URLs, services, and more, available through its API.
**Mimi owns all of the data needed for its own organization, but it can "loan" content from Hydrus.**
An active Hydrus API connection makes the Hydrus database query-able in Mimi. It also enhances local media nodes that have a matching Hydrus hash.
*I'm having a hard time envisioning the structural benefits of loaned media when it comes to the API. Would it be possible for loaned media to get user data without a ton of cross-link? Could loaned media be valid in some apps?*
**Tentative:** Loaned media can't be in collections, only local media can. *does this distinction make anything easier? if not, we can ignore it*
**Mimi also has the option to "buy" data from Hydrus by explicitly importing it.**
Buying data from Hydrus should be an explicit action, like an import. For example:
- Loaned media can be imported into Mimi by clicking a button that downloads it locally.
- "Enhanced" local nodes can import tags from Hydrus, or sync tags to Hydrus.

## Example App: Discover
*This wouldn't be a part of this spec, but it's an example of the most Hydrus-integrated workflow front-end Mimi would be likely to deploy, outlines so we can make architectural decisions.*
A modifed session that uses loaned media from Hydrus to sift through a queue of media.
- Connect to the `repository` file domain, which in this case will be full of media that Hydrus has downloaded and/or subscribed to, but is not sorted.
- Organize this media based on `affinity` in some way--show a special visual effect on screen when the user gets to media where affinity is high, and put higher affinity images in specific parts of the queue.
- The user gets a small UI item that allows them to set `reaction`, `rating`, and to save the image for a list that shows up at the end. They can also ignore the image to move on to the next one.
- Once the user is done selecting media, show them their final list and give them the option as to whether they want to import the nodes to Mimi, add them to the 'my files' domain in Hydrus, and/or add them to a collection.
- Ignored media from "Discover" gets removed from Hydrus. Passed over nodes can show up in future Discovers.

## Notes from spec 16

*Added by Claude after [spec 16](../16-hydrus-integration/spec.md) (linking and syncing tags and ratings) was built. These are recommendations for the loaned-media spec ([18](../18-hydrus-loaned-media/spec.md)) that came up while planning 16 but weren't written down anywhere else.*

1. **Create a Media row the first time a loaned file is used.** This avoids "virtual" media, and answers the user-data question above: once a row exists, user data, comparisons and ranking work with no new cross-linking. It also gives Discover a way to remember which files it has shown, so passed-over files can come back later.
2. **Pass files and thumbnails through Mimi.** The front end can't hold the access key, so Mimi proxies them (Hydrus has `/get_files/file` and `/get_files/thumbnail`). `imageURL` and `previewURL` need a form that points at Mimi's proxy. When Hydrus is offline, those requests should fail cleanly.
3. **Discover's ignored files go to Hydrus's trash**, which is reversible, rather than being deleted permanently.
4. **The access key needs more permissions:** importing files, managing file domains, and deleting files (for Discover).
5. **Reuse spec 16's pieces:** the `HydrusClient`, the linked user and the sync record. A bought file is just a new link, and its next sync fills in its tags and ratings.

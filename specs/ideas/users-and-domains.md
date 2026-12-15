*Noted by Claude while drafting [spec 17](../17-media-deletion/spec.md), from the user's comments. This isn't a design
yet, only a record of the problem, so it doesn't get lost.*

## The problem

Mimi's users ([spec 11](../11-user-profiles/spec.md)) are modelled as **separate people sharing one library**: media and
tags are shared, while ratings, reactions, collections, app data and tag rankings belong to each user. Outside
single-user mode, that raises "who may change shared data?" over and over, and Mimi has no admin role to answer it.

But separate people was never the real intention. Multi-user mode isn't in use, and the reason to add it was
closer to **one person splitting their library by use case** (photos, fanart, memes), the way Hydrus uses file domains.
Users don't do that: every user sees every media item.

## Where it keeps showing up

- **Spec 16:** with no admin role, "the linked user" had to act as one for the Hydrus connection.
- **Spec 18** (loaned media): who may search and buy, versus who may change Hydrus.
- **Spec 17:** deleting an item removes every user's data for it, and any user may do that.

## Things to think through later

- Is the real feature **domains** (partitions of the media library) rather than users? If so, what stays per user,
  if anything: ratings, collections, tag affinities? Taste in memes and taste in photos might reasonably rank
  separately.
- Does a media item belong to one domain or several (Hydrus allows several)?
- What happens to the user system: keep it for a rare shared setup, simplify it, or replace it?
- How Hydrus file domains would map to Mimi's, if Mimi had them.

Making media belong to users or domains is a foundational change, touching nearly every table and route, so it needs
its own idea doc and spec rather than being solved inside another one.

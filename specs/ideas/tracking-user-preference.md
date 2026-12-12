I'm very happy with the newfound ability we have to track user data. Every day we work on this project, I grow more optimistic that ICB will be able to be more like what I dreamed it could be, instead of what I had the technical ability to build. I wanted to stop for a second and consider that dream, and try to figure out if what we're implementing currently has us on the right course.

The point of all of this user data tracking is to try to quantify something which is objectively qualitative: *user preference*. We're trying to collect this data so we can pull patterns out of it that send relevant signals that we can leverage to make the user experience very personal. The different apps will hopefully please users by demonstrating known preferences, but also to help them discover new ones from their own usage data, and to apply everything known about preference to infer new preferences from incoming, unrated media.

I see two kinds of values in the data we're currently collecting:
## User-set data

### `rating`

The user's rating for the media. Established explicitly, directly by the user, no inference at all.
Its advantages are that it's **direct**--there are few better ways to determine someone's preference than straight-out asking them. It also can function as a map between a user's qualitative judgement and a quantitative rating that a program can act on.

On the downside, however, it puts the user on the spot. When forced to come up with a rating immediately, sometimes people's reactions don't match what they'd usually feel, doubly so if it's a "first impression". It's also completely arbitrary. While user signal is a strong indicator, using it as the only source of truth may be a mistake. And finally, it's static--unless a user manually comes in and adjusts a rating (which gets less likely the larger a collection grows), the ratings never have a chance to become more accurate.

### `reaction`

This used to be called `favorite` before we realized that `favorite: dislike` is an awkwardly worded data point, but the "favorite" idea is still there: `rating` asks the user to (arbitrarily) rate something on a scale, but `reaction` should be expecting for the purest subjective answer. Anecdotally, I have plenty of games or movies that I consider favorites for personal reasons, but on an objective scale would rate them 3 out of 5. They're not perfect, but they mean something deeper to me, and I love them for it. Conversely, there are a lot of great games or movies that I'm never going to watch because I just don't like the theme or the setting.
I'm not sure how best to incorporate a purely subjective value this into this broader question of turning user preference into an algorithm, but maybe that means something all on its own.

## Derived Data

### `picks`

Even though users select this, I put it in derived data because it's the result of a comparison, and as such is relative. The hope is over enough time and data, useful patterns should still emerge from nodes with high pick rates, but we need data to tell this for sure.

### `views`

Determines how often an image is seen through apps that increment it. While not a predictor of preference on its own, it becomes useful when we compare it to other data, like `picks`. It acts as a denominator on anything that increments on frequency. For example, something with a high `pick` rate looks like a high indicator of preference, until you realize that the `views` eclipse it by an order of magnitude.

### `skill`

This is the first item related to the Trueskill spec, and I think it tracks something interesting--specifically, correlation between tags (which are another way to describe media) and winning images. `skill` isn't tied directly to media nodes, instead being tied to tags, and so is a good tracker of how images get picked. Tags that are prevalent on images that consistently score high and get picked often are important.
I think I'd like to use a different name for this. Maybe something like `tagWeight`? Does that make sense conceptually? With the current formulation, what does a median `skill` value look like?

### `score`

I think `score`'s greatest value is as a *predictive* indicator, as it's a rating that can be applied to media that has no user-set data on it yet (as long as it has tags). I also think it would be use

### `heat` (experimental)

This doesn't exist yet, but I'm thinking about it as a concept. Like, say there was a way to composite `score` and `rating`? Would that tell us something we didn't already know?
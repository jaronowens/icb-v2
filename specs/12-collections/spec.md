Now that user profiles are built, it's time to add features that required users in order to track. First up is Collections, custom lists of media nodes that can be edited and named. These are intended to be specific lists of media that can be requested by the eventual front end for specific purposes.

## Collection

Each collection is owned by a specific user. Collections are ordered, and this order can be modified by the user.

Collections have:
- a name (string, required)
- a description (string, optional)
- a cover image (optional, picked from one of the images that already exists in the set)
- tags (used more like the focus of the collection, instead of comprehensive)
    - **Q**: Do collection tags populate the tag database, or are they their own separate thing?
    - **A**: I think they should be their own separate thing. Tags are built the way they are for easy searching and database logic; collection tags are more for a user to quickly identify what's inside of them. As such, I think they should be stored as a comma-delimited lists of strings in the database.
- a list of media nodes
- a flag that signifies whether the collection is private or public. Private collections are only viewable by the user; public collections are viewable by anyone.

All of these fields are returned in a `GET` response, as well as the collection's ID.
    - Tags are returned as an array of strings to keep parity with the `/tags` endpoint, even if they function differently.
    - Cover Image is returned as a thumbnail.

## Routes (`/collection`)

We can fill out the stubbed endpoints in `/routes/collection.ts`, and add more to cover these use cases.

- `GET /collection` while logged in should list all collections owned by the user.
    - `?thumbnails=true` adds an array, `thumbnails` to each collection response, that gives up to three thumbnails of media nodes in the array, selected randomly. If the media node has a cover image, the first thumbnail is the cover image.
- `GET /collection/:id` should return a specific collection, or `404` if it doesn't exist. It also accepts the `thumbnails` query parameter, with the same behavior as outlined above.
- `POST /collection` should create a new collection, attributed to the current user.
    - `POST /collection` can also accept an array of valid Media IDs via query parameter; and creates a collection with these media nodes already in it. Calling it with either no media nodes or an empty array creates a blank collection.
    - Accepts a JSON body with any of the fields that are valid on collections. If no name is given, set a default name of "Collection `<x>`" starting at 1 and incrementing up if "Collection `<x>`" already exists for the user.
- `PUT /collection/:id` edits a given collection. A user can:
    - change the name
    - change the description
    - change (or remove) the cover image
    - edit the tags associated with the collection
    - alter the list of media nodes or their order
    - make a collection private or public
- `DELETE /collection/:id` deletes a given collection owned by the current user.

Users should be able to view a collection, create a new collection, edit an existing collection, or delete a collection.

## Test Fixtures

Some test collections were created and added to the README in the fixtures directory.

## Acceptance

- The routes listed above work as specified, and trying to access them without the proper authentication returns `401`.
- Trying to access a specific collection that doesn't exist returns `404`.
- Trying to GET /collections when the user has no collections returns an empty array.

## Implementation notes

`implementation.md` in this directory records the decisions made while planning, including where they differ from this spec:

- The route stays `/collection` (singular), not `/collections`.
- `POST` takes media IDs in the JSON body field `media`, not as a query parameter.
- Tags are stored as JSON array text (for example `["claude","scenes"]`), not as a comma-delimited list.
- Public collections are visible to logged-in users only; requests without a valid token get `401`.
- The thumbnail rule means "if the collection has a cover image", not "if the media node has one".


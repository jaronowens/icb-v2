## Known Issues I'd like to fix

### Do not create media rows for invalid files
When we were doing perceptual hashing using image-hash before switching to `sharp` decoding, sometimes a media node would choke during startup. The solution was, for anything that couldn't be hashed perceptually, that we would fall back to an SHA256 hash. This created the situation that's exemplified by the `not-an-image.png` test fixture: a file with a correct file type but that couldn't be read as an image got a media node anyway. I would like to remove that behavior.

### Alter image hashes to not store the "SHA256" prefix
Low priority, since the API doesn't put this data forward, but we are only going to be using SHA256 as the identifying hash going forward so we don't need to differentiate this with a tag.

### "Squash" migrations; remove rekeyService, and anything that exists solely as a dependency of it
We started persisting the database too early in this project, when the data shape was still pretty amorphous. Up until spec 9 (tags), all data in the database was derived, and not until spec 13-15 did we really start tracking things that need to be persisted. I think it was a good thing to do to keep track of what changed and when it did, but because of it there are a lot of migrations and tests supporting those migrations that I think can be safely dropped.
No one else has used this repository except me, and even I have only used it in a testing capacity thus far--this is why tags are almost completely empty. As such, we won't be disrupting users if we remove the previous migrations and start fresh.

### Remove vestigal linking rows, drop database and regenerate it
This refers to the `mediaCollectionID` and `userDataID` from migration 1, which point the wrong way from their actual implementations and were left because to remove them would mean rebuilding the Media table. We can remove those and regenerate the entire database, with the goal of persisting everything from this point forward.

### Question: Is manipulating the database as a single transaction wise?
I know this would be a wide-ranging change, but I just want to double-check the logic of it now that we're much closer to the end of the pre-alpha period. Can you explain the logic as to why it was done this way, and whether or not it would be worth adjusting how it behaves?

### Question: Vitest or `node --test` vs. mocha
This is something that may not be worth the effort of refactoring the entire test suite, but it was raised as a question at the end of the Typescript conversion. "with no mixed JS/TS tree left, it's worth comparing Vitest or `node --test` with Mocha + tsx at some point." I would like to see what the potential benefits of a different test runner might be.

## Notes from Previous summaries that deserve a follow-up

### Uppercase extensions are never imported
This was reported at the end of the thumbnails implementation. Is this still an issue?
"`getFileExtension` doesn't lowercase, so files like `photo.JPG` never reach the database. The thumbnail code works with this, because it only ever sees lowercase extensions. That behaviour should probably be fixed in its own change."

## Import loop
Found during user data implementation:
"`tagService` → `savedSearchService` → `mediaService`/`queryParams` → `tagService`. It works because nothing runs while the modules load. Moving `normalizeTag` into a small module of its own would break the loop."


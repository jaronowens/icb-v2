import { randomBytes } from 'node:crypto';

/* Schema version, stored in PRAGMA user_version. Bump it and add an entry to `migrations` to change the schema. */
const CURRENT_VERSION: number = 10;

/**
 * Migration `v` takes the database from version v - 1 to version v.
 * Every migration after 1 must keep existing data.
 */
const migrations: Record<number, (db) => Promise<void>> = {
    // 0 -> 1: data before this point was rebuilt on every start, so it's safe to throw away
    1: async (db) => {
        await db.run('DROP TABLE IF EXISTS Local');
        await db.run('DROP TABLE IF EXISTS Media');
        await db.run(`CREATE TABLE Local (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT, extension TEXT, is_video BOOL,
            directoryPath TEXT NOT NULL,
            source TEXT NOT NULL UNIQUE,
            imageURL TEXT, previewURL TEXT,
            size INTEGER NOT NULL, mtimeMs INTEGER NOT NULL,
            imageHash TEXT NOT NULL,
            mediaID INTEGER NOT NULL DEFAULT -1)`);
        // Not unique: duplicate files are allowed here and are merged at the Media level
        await db.run('CREATE INDEX idx_local_imageHash ON Local(imageHash)');
        await db.run('CREATE INDEX idx_local_directoryPath ON Local(directoryPath)');
        // imageHash is UNIQUE: one Media row per distinct image, shared by every duplicate file
        await db.run(`CREATE TABLE Media (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            type TEXT, isMounted BOOL, tags TEXT,
            imageHash TEXT NOT NULL UNIQUE,
            sourceID INTEGER,
            mediaCollectionID INTEGER, userDataID INTEGER,
            FOREIGN KEY (mediaCollectionID) REFERENCES Collections_Media(mediaID),
            FOREIGN KEY (userDataID) REFERENCES UserData(rowid))`);
    },
    // 1 -> 2: image dimensions. Existing rows get NULL and are measured on the next sync.
    2: async (db) => {
        await db.run('ALTER TABLE Local ADD COLUMN width INTEGER');
        await db.run('ALTER TABLE Local ADD COLUMN height INTEGER');
    },
    // 2 -> 3: perceptual hashes move off the identity hash into their own column (specs/07-background-perceptual-hash).
    // Old phash16 values aren't carried over: sharp decodes JPEGs slightly differently from image-hash, so every image
    // is hashed again once by the background job, and old and new hashes are never compared.
    // Identity hashes are switched to sha256 by rekeyLegacyHashes on the next start.
    3: async (db) => {
        await db.run('ALTER TABLE Media ADD COLUMN perceptualHash TEXT');
    },
    // 3 -> 4: tags move from a string column on Media into their own table, linked many-to-many (specs/09-tags).
    // Media.tags was never written to, so there's nothing to carry over.
    // The foreign keys document the links; PRAGMA foreign_keys is off, so the tag service removes links itself.
    4: async (db) => {
        await db.run(`CREATE TABLE Tags (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL UNIQUE)`);
        await db.run(`CREATE TABLE Media_Tags (
            mediaID INTEGER NOT NULL REFERENCES Media(id),
            tagID INTEGER NOT NULL REFERENCES Tags(id),
            PRIMARY KEY (mediaID, tagID))`);
        // the primary key covers lookups by mediaID; this covers counts, renames and deletes by tag
        await db.run('CREATE INDEX idx_media_tags_tagID ON Media_Tags(tagID)');
        await db.run('ALTER TABLE Media DROP COLUMN tags');
    },
    // 4 -> 5: previewURL is computed when a response is built, so the stored copy of imageURL goes (specs/10-thumbnails).
    5: async (db) => {
        await db.run('ALTER TABLE Local DROP COLUMN previewURL');
    },
    // 5 -> 6: user profiles (specs/11-user-profiles). Every database gets the 'default' user, which has no PIN until
    // someone sets one, and a random secret for signing login tokens.
    // Settings is a general key/value table; only jwtSecret lives there for now.
    6: async (db) => {
        await db.run(`CREATE TABLE Users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL UNIQUE COLLATE NOCASE,
            displayName TEXT NOT NULL,
            pinHash TEXT,
            createdAt INTEGER NOT NULL)`);
        await db.run(
            'INSERT INTO Users (username, displayName, pinHash, createdAt) VALUES (?, ?, NULL, ?)',
            ['default', 'Default User', Date.now()]
        );
        await db.run('CREATE TABLE Settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
        await db.run('INSERT INTO Settings (key, value) VALUES (?, ?)', ['jwtSecret', randomBytes(32).toString('hex')]);
    },
    // 6 -> 7: collections, ordered lists of media owned by a user (specs/12-collections).
    // Tags are a JSON array in one column, separate from the Tags table. Collections.position orders the owner's list;
    // Collections_Media.position orders the media inside one collection.
    // The foreign keys document the links; PRAGMA foreign_keys is off, so the collection service removes links itself.
    // Media.mediaCollectionID (migration 1) stays: it can't be dropped without rebuilding Media, and nothing reads it.
    7: async (db) => {
        await db.run(`CREATE TABLE Collections (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            userID INTEGER NOT NULL REFERENCES Users(id),
            name TEXT NOT NULL,
            description TEXT,
            coverMediaID INTEGER REFERENCES Media(id),
            tags TEXT NOT NULL DEFAULT '[]',
            isPublic BOOL NOT NULL DEFAULT 0,
            position INTEGER NOT NULL,
            createdAt INTEGER NOT NULL,
            updatedAt INTEGER NOT NULL)`);
        await db.run('CREATE INDEX idx_collections_user_position ON Collections(userID, position)');
        await db.run(`CREATE TABLE Collections_Media (
            collectionID INTEGER NOT NULL REFERENCES Collections(id),
            mediaID INTEGER NOT NULL REFERENCES Media(id),
            position INTEGER NOT NULL,
            PRIMARY KEY (collectionID, mediaID))`);
        // the primary key covers lookups by collection; this covers cleanup when a Media row is deleted
        await db.run('CREATE INDEX idx_collections_media_mediaID ON Collections_Media(mediaID)');
    },
    // 7 -> 8: user data (specs/13-user-data). UserMedia holds the core values the server filters and sorts by.
    // SavedSearches are named GET /media queries. UserApps, AppMediaData and AppDocuments hold JSON the apps own.
    // A pair with no UserMedia row reads as unrated, no reaction, 0 views and 0 picks, so rows are only made on a write.
    // The foreign keys document the links; PRAGMA foreign_keys is off, so the services remove linked rows themselves.
    // Media.userDataID (migration 1) stays, like mediaCollectionID: nothing reads it.
    8: async (db) => {
        await db.run(`CREATE TABLE UserMedia (
            userID INTEGER NOT NULL REFERENCES Users(id),
            mediaID INTEGER NOT NULL REFERENCES Media(id),
            rating INTEGER CHECK (rating BETWEEN 0 AND 5),
            reaction TEXT CHECK (reaction IN ('like', 'dislike')),
            views INTEGER NOT NULL DEFAULT 0 CHECK (views >= 0),
            picks INTEGER NOT NULL DEFAULT 0 CHECK (picks >= 0),
            createdAt INTEGER NOT NULL,
            updatedAt INTEGER NOT NULL,
            PRIMARY KEY (userID, mediaID))`);
        // the primary key covers lookups by user; this covers cleanup when a Media row is deleted
        await db.run('CREATE INDEX idx_usermedia_mediaID ON UserMedia(mediaID)');
        // one per filter and sort in GET /media
        await db.run('CREATE INDEX idx_usermedia_user_reaction ON UserMedia(userID, reaction)');
        await db.run('CREATE INDEX idx_usermedia_user_rating ON UserMedia(userID, rating)');
        await db.run('CREATE INDEX idx_usermedia_user_picks ON UserMedia(userID, picks)');
        await db.run('CREATE INDEX idx_usermedia_user_views ON UserMedia(userID, views)');
        // query is the normalized GET /media parameters as a JSON object
        await db.run(`CREATE TABLE SavedSearches (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            userID INTEGER NOT NULL REFERENCES Users(id),
            name TEXT NOT NULL COLLATE NOCASE,
            description TEXT,
            query TEXT NOT NULL,
            position INTEGER NOT NULL,
            createdAt INTEGER NOT NULL,
            updatedAt INTEGER NOT NULL,
            UNIQUE (userID, name))`);
        await db.run('CREATE INDEX idx_savedsearches_user_position ON SavedSearches(userID, position)');
        // settings, data and document values are JSON text that the server doesn't interpret
        await db.run(`CREATE TABLE UserApps (
            userID INTEGER NOT NULL REFERENCES Users(id),
            appID TEXT NOT NULL,
            enabled BOOL NOT NULL DEFAULT 1,
            position INTEGER NOT NULL,
            settings TEXT NOT NULL DEFAULT '{}',
            createdAt INTEGER NOT NULL,
            updatedAt INTEGER NOT NULL,
            PRIMARY KEY (userID, appID))`);
        // app data doesn't need the app to be in UserApps: uninstalling keeps it
        await db.run(`CREATE TABLE AppMediaData (
            userID INTEGER NOT NULL REFERENCES Users(id),
            appID TEXT NOT NULL,
            mediaID INTEGER NOT NULL REFERENCES Media(id),
            data TEXT NOT NULL,
            updatedAt INTEGER NOT NULL,
            PRIMARY KEY (userID, appID, mediaID))`);
        await db.run('CREATE INDEX idx_appmediadata_mediaID ON AppMediaData(mediaID)');
        await db.run(`CREATE TABLE AppDocuments (
            userID INTEGER NOT NULL REFERENCES Users(id),
            appID TEXT NOT NULL,
            key TEXT NOT NULL,
            data TEXT NOT NULL,
            createdAt INTEGER NOT NULL,
            updatedAt INTEGER NOT NULL,
            PRIMARY KEY (userID, appID, key))`);
    },
    // 8 -> 9: the chances counter (specs/14-chances): how many times media was shown where the user could pick it, the
    // denominator of the pick rate. views stays the count of every showing. Existing rows start with chances = views,
    // which is safe because no real database had used the counters before this migration.
    9: async (db) => {
        await db.run('ALTER TABLE UserMedia ADD COLUMN chances INTEGER NOT NULL DEFAULT 0 CHECK (chances >= 0)');
        await db.run('UPDATE UserMedia SET chances = views');
        await db.run('CREATE INDEX idx_usermedia_user_chances ON UserMedia(userID, chances)');
    },
    // 9 -> 10: tag ranking (specs/trueskill). Comparisons are the source of truth; TagAffinities is a cache rebuilt from
    // them; RankExclusions are the tags and namespaces a user leaves out; RankState says when a rebuild is due.
    10: async (db) => {
        await db.run(`CREATE TABLE Comparisons (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            userID INTEGER NOT NULL REFERENCES Users(id),
            leftMediaID INTEGER NOT NULL REFERENCES Media(id),
            rightMediaID INTEGER NOT NULL REFERENCES Media(id),
            result TEXT NOT NULL CHECK (result IN ('left', 'right', 'draw')),
            createdAt INTEGER NOT NULL,
            CHECK (leftMediaID <> rightMediaID))`);
        // id is also the replay order
        await db.run('CREATE INDEX idx_comparisons_user ON Comparisons(userID, id)');
        await db.run('CREATE INDEX idx_comparisons_pair ON Comparisons(userID, leftMediaID, rightMediaID)');
        // for finding the comparisons a media item is in, when it's deleted or merged or one of its tags changes
        await db.run('CREATE INDEX idx_comparisons_left ON Comparisons(leftMediaID)');
        await db.run('CREATE INDEX idx_comparisons_right ON Comparisons(rightMediaID)');
        // mu is the affinity; every tag starts at (0, 25/3)
        await db.run(`CREATE TABLE TagAffinities (
            userID INTEGER NOT NULL REFERENCES Users(id),
            tagID INTEGER NOT NULL REFERENCES Tags(id),
            mu REAL NOT NULL,
            sigma REAL NOT NULL,
            comparisons INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (userID, tagID))`);
        await db.run('CREATE INDEX idx_tagaffinities_tag ON TagAffinities(tagID)');
        // a pattern is a normalized tag name, or a namespace prefix ending in ':'
        await db.run(`CREATE TABLE RankExclusions (
            userID INTEGER NOT NULL REFERENCES Users(id),
            pattern TEXT NOT NULL,
            PRIMARY KEY (userID, pattern))`);
        // modelVersion: the model constants the affinities were built with. stale: 1 when they must be rebuilt first
        await db.run(`CREATE TABLE RankState (
            userID INTEGER PRIMARY KEY REFERENCES Users(id),
            modelVersion INTEGER NOT NULL,
            stale INTEGER NOT NULL DEFAULT 0)`);
    },
};

/* Brings the database up to CURRENT_VERSION. Each migration runs in its own transaction. */
const migrate = async (db) => {
    await migrateTo(db, CURRENT_VERSION);
};

/* Brings the database up to `target`. Exported for tests that need a database at an older version. */
const migrateTo = async (db, target: number) => {
    const { user_version } = await db.get('PRAGMA user_version');
    if (user_version > CURRENT_VERSION) {
        throw new Error(`Database schema version ${user_version} is newer than this code supports (${CURRENT_VERSION})`);
    }
    for (let v = user_version + 1; v <= target; v++) {
        console.log(`Migrating database schema to version ${v}`);
        await db.run('BEGIN');
        try {
            await migrations[v](db);
            // pragmas can't take bound parameters; v is a number from this file
            await db.run(`PRAGMA user_version = ${v}`);
            await db.run('COMMIT');
        } catch (err) {
            await db.run('ROLLBACK');
            // don't start the server on a half-migrated schema
            throw err;
        }
    }
};

export { migrate, migrateTo, CURRENT_VERSION };

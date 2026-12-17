import { randomBytes } from 'node:crypto';

/* Schema version, stored in PRAGMA user_version. Bump it and add an entry to `migrations` to change the schema. */
const CURRENT_VERSION: number = 5;

/*
 * Stored in PRAGMA application_id by migration 1. Databases from before the schema reset (specs/cleanup) don't have it,
 * which is how they're told apart from new ones: their user_version numbers mean something else.
 */
const APPLICATION_ID: number = 0x49434232; // 'ICB2'

/**
 * Migration `v` takes the database from version v - 1 to version v. Every migration must keep existing data.
 *
 * Version 1 is the whole schema as of the pre-alpha cleanup (specs/cleanup). Databases from before it are refused
 * rather than migrated: see APPLICATION_ID and migrateTo.
 *
 * PRAGMA foreign_keys is on (see configureConnection), so every REFERENCES is enforced. Only the two links between
 * Local and Media act on delete; for everything else the services delete child rows themselves, before the parent.
 * Comparisons' media columns are the one link left unenforced on purpose (see the table).
 */
const migrations: Record<number, (db) => Promise<void>> = {
    1: async (db) => {
        // pragmas can't take bound parameters; this is a constant from this file
        await db.run(`PRAGMA application_id = ${APPLICATION_ID}`);
        // One row per file on disk. imageHash is the hex sha256 of the file's bytes. It isn't unique: duplicate files are
        // allowed here and share one Media row. imageURL is the URL path (/<directory>/<file>); the host is added per
        // request. mediaID is NULL until the file is linked to its Media row.
        await db.run(`CREATE TABLE Local (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT, extension TEXT, isVideo BOOL,
            directoryPath TEXT NOT NULL,
            source TEXT NOT NULL UNIQUE,
            imageURL TEXT,
            size INTEGER NOT NULL, mtimeMs INTEGER NOT NULL,
            imageHash TEXT NOT NULL,
            width INTEGER, height INTEGER,
            mediaID INTEGER REFERENCES Media(id) ON DELETE SET NULL)`);
        await db.run('CREATE INDEX idx_local_imageHash ON Local(imageHash)');
        await db.run('CREATE INDEX idx_local_directoryPath ON Local(directoryPath)');
        await db.run('CREATE INDEX idx_local_mediaID ON Local(mediaID)');
        // One row per distinct image, shared by every duplicate file. sourceID is the representative file (the lowest id
        // with this hash), NULL once no file has it; such rows are unmounted but keep their tags and user data.
        // perceptualHash is filled in by the background job (specs/07-background-perceptual-hash).
        await db.run(`CREATE TABLE Media (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            type TEXT, isMounted BOOL,
            imageHash TEXT NOT NULL UNIQUE,
            sourceID INTEGER REFERENCES Local(id) ON DELETE SET NULL,
            perceptualHash TEXT)`);

        // Tags, linked to media many-to-many (specs/09-tags).
        await db.run(`CREATE TABLE Tags (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL UNIQUE)`);
        await db.run(`CREATE TABLE Media_Tags (
            mediaID INTEGER NOT NULL REFERENCES Media(id),
            tagID INTEGER NOT NULL REFERENCES Tags(id),
            PRIMARY KEY (mediaID, tagID))`);
        // the primary key covers lookups by mediaID; this covers counts, renames and deletes by tag
        await db.run('CREATE INDEX idx_media_tags_tagID ON Media_Tags(tagID)');

        // User profiles (specs/11-user-profiles). Every database gets the 'default' user, which has no PIN until someone
        // sets one, and a random secret for signing login tokens. Settings is a general key/value table.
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

        // Collections, ordered lists of media owned by a user (specs/12-collections). Tags are a JSON array in one column,
        // separate from the Tags table. Collections.position orders the owner's list; Collections_Media.position orders
        // the media inside one collection.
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

        // User data (specs/13-user-data, specs/14-chances). UserMedia holds the core values the server filters and sorts
        // by. A pair with no UserMedia row reads as unrated, no reaction and 0 for every counter, so rows are only made
        // on a write. views counts every showing; chances counts showings where the user could pick it (the
        // denominator of the pick rate).
        await db.run(`CREATE TABLE UserMedia (
            userID INTEGER NOT NULL REFERENCES Users(id),
            mediaID INTEGER NOT NULL REFERENCES Media(id),
            rating INTEGER CHECK (rating BETWEEN 0 AND 5),
            reaction TEXT CHECK (reaction IN ('like', 'dislike')),
            views INTEGER NOT NULL DEFAULT 0 CHECK (views >= 0),
            chances INTEGER NOT NULL DEFAULT 0 CHECK (chances >= 0),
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
        await db.run('CREATE INDEX idx_usermedia_user_chances ON UserMedia(userID, chances)');
        // SavedSearches are named GET /media queries; query is the normalized parameters as a JSON object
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
        // UserApps, AppMediaData and AppDocuments hold JSON the apps own; the server doesn't interpret it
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

        // Tag ranking (specs/15-tag-ranking). Comparisons are the source of truth; TagAffinities is a cache rebuilt from
        // them; RankExclusions are the tags and namespaces a user leaves out; RankState says when a rebuild is due.
        // leftMediaID and rightMediaID deliberately have no foreign key: a comparison outlives a deleted Media row, so
        // history isn't rewritten, and the replay skips it (see onMediaDeleted in service/rankService.ts).
        await db.run(`CREATE TABLE Comparisons (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            userID INTEGER NOT NULL REFERENCES Users(id),
            leftMediaID INTEGER NOT NULL,
            rightMediaID INTEGER NOT NULL,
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
    2: async (db) => {
        // The Hydrus sync record (specs/16-hydrus-integration): what Hydrus looked like for each linked media item at its
        // last sync. A recorded rating or reaction counts only while its userID and service key match the connection's
        // settings, so changing either needs no update here. tagServices is the JSON array of tag services this item
        // has a record for; a service missing from it gets first-sync rules.
        await db.run(`CREATE TABLE HydrusMedia (
            mediaID INTEGER PRIMARY KEY REFERENCES Media(id),
            userID INTEGER REFERENCES Users(id),
            tagServices TEXT NOT NULL DEFAULT '[]',
            ratingService TEXT,
            rating INTEGER CHECK (rating BETWEEN 0 AND 5),
            reactionService TEXT,
            reaction TEXT CHECK (reaction IN ('like', 'dislike')),
            syncedAt INTEGER NOT NULL)`);
        // tag is exactly as Hydrus stores it
        await db.run(`CREATE TABLE HydrusTags (
            mediaID INTEGER NOT NULL REFERENCES Media(id),
            serviceKey TEXT NOT NULL,
            tag TEXT NOT NULL,
            PRIMARY KEY (mediaID, serviceKey, tag))`);
    },
    3: async (db) => {
        // The blacklist of deleted media (specs/17-media-deletion). A hash here gets no Media row, so a deleted file still
        // on disk stays hidden. name, extension and tags are a snapshot taken at deletion, only so the user can tell what
        // an entry was: tags is a JSON array of names, separate from the Tags table. No foreign keys: the table outlives
        // the rows it describes.
        await db.run(`CREATE TABLE DeletedMedia (
            imageHash TEXT NOT NULL PRIMARY KEY,
            deletedAt INTEGER NOT NULL,
            name TEXT,
            extension TEXT,
            tags TEXT NOT NULL DEFAULT '[]')`);
        await db.run('CREATE INDEX idx_deletedmedia_deletedAt ON DeletedMedia(deletedAt)');
    },
    4: async (db) => {
        // Loaned media (specs/18-hydrus-loaned-media): the facts Mimi needs to describe a Media row whose file comes from
        // Hydrus, without asking Hydrus. extension is one of Mimi's supported types, from Hydrus's mime type. inHydrus is
        // whether the file was in a Hydrus local file domain (not only the trash) when Mimi last read it, at seenAt. The
        // row stays after the file is bought, so the Media row falls back to Hydrus if its local file goes away.
        await db.run(`CREATE TABLE HydrusFiles (
            mediaID INTEGER PRIMARY KEY REFERENCES Media(id),
            extension TEXT NOT NULL,
            isVideo BOOL NOT NULL,
            width INTEGER,
            height INTEGER,
            size INTEGER NOT NULL,
            inHydrus BOOL NOT NULL,
            seenAt INTEGER NOT NULL)`);
    },
    5: async (db) => {
        // The Hydrus mirror (specs/19-hydrus-mirror). tagsEditedAt is when a media item's tags were last edited in Mimi
        // on their own (PUT /media/:id), in ms: it keeps a mirrored row from being pruned. importedAt is the earliest
        // time_imported across Hydrus's local file domains, in ms. HydrusFileDomains lists the local file domains (type
        // 2) a file was in when Mimi last read it, for GET /media's domain filter and for pruning.
        await db.run('ALTER TABLE Media ADD COLUMN tagsEditedAt INTEGER');
        await db.run('ALTER TABLE HydrusFiles ADD COLUMN importedAt INTEGER');
        await db.run(`CREATE TABLE HydrusFileDomains (
            mediaID INTEGER NOT NULL REFERENCES Media(id),
            serviceKey TEXT NOT NULL,
            PRIMARY KEY (mediaID, serviceKey))`);
        await db.run('CREATE INDEX idx_hydrusfiledomains_service ON HydrusFileDomains(serviceKey, mediaID)');
    },
};

/**
 * Per-connection settings. Call it on every new connection, before migrate and outside any transaction (SQLite ignores
 * PRAGMA foreign_keys inside one). Throws if this SQLite build can't enforce foreign keys.
 *
 * WAL keeps the database intact if the process dies mid-write and makes commits cheaper; with it, synchronous = NORMAL
 * can lose only the last commits on a power cut, never corrupt the file. WAL is stored in the database file, so this
 * only changes it the first time. In-memory databases (tests) stay in 'memory' mode.
 */
const configureConnection = async (db): Promise<void> => {
    await db.get('PRAGMA journal_mode = WAL');
    await db.run('PRAGMA synchronous = NORMAL');
    await db.run('PRAGMA foreign_keys = ON');
    const { foreign_keys } = await db.get('PRAGMA foreign_keys');
    if (foreign_keys !== 1) {
        throw new Error('This SQLite build does not enforce foreign keys');
    }
}

/* Throws if any row points at a parent that doesn't exist. Run after migrating, so startup stops on a broken database. */
const checkForeignKeys = async (db): Promise<void> => {
    const violations = await db.all('PRAGMA foreign_key_check');
    if (violations.length > 0) {
        const shown = violations.slice(0, 5).map(row => `${row.table} row ${row.rowid} -> ${row.parent}`).join(', ');
        throw new Error(`Database has ${violations.length} foreign key violations: ${shown}${violations.length > 5 ? ', ...' : ''}`);
    }
}

/* Brings the database up to CURRENT_VERSION. Each migration runs in its own transaction. */
const migrate = async (db) => {
    await migrateTo(db, CURRENT_VERSION);
};

/* Brings the database up to `target`. Exported for tests that need a database at an older version. */
const migrateTo = async (db, target: number) => {
    const { user_version } = await db.get('PRAGMA user_version');
    const { application_id } = await db.get('PRAGMA application_id');
    if (user_version > 0 && application_id !== APPLICATION_ID) {
        throw new Error(
            `Database schema version ${user_version} predates the schema reset (specs/cleanup). ` +
            'Delete db/media.sqlite3 and restart to rebuild it.'
        );
    }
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

export { migrate, migrateTo, configureConnection, checkForeignKeys, CURRENT_VERSION, APPLICATION_ID };

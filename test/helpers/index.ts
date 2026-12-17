import * as path from 'node:path';
import * as os from 'node:os';
import { randomBytes } from 'node:crypto';
import * as sqlite3 from 'sqlite3';
import request from 'supertest';
import { open } from 'sqlite';
import { configureConnection, migrate } from '../../repository/schema';
import { startup } from '../../service/startupService';
import { createApp } from '../../app';
import { PerceptualHashJob } from '../../service/perceptualHashService';
import { createThumbnailService, ThumbnailService } from '../../service/thumbnailService';
import { ThumbnailJob } from '../../service/thumbnailJob';
import { FIXTURE_TAGS } from '../fixtures/tags';
import { FakeHydrus } from './fakeHydrus';
import { FIXTURE_USERS } from '../fixtures/users';
import { FIXTURE_COLLECTIONS, SAME_MEDIA_FILES } from '../fixtures/collections';

/* The fixture images, served at /fixtures like a directories.json entry. See test/fixtures/README.md for what each file covers. */
const FIXTURES_PATH: string = path.join(__dirname, '..', 'fixtures', 'images');
const fixtureDirectories = [{ name: 'fixtures', path: FIXTURES_PATH }];

/* The folder all test thumbnail caches live in. Deleted once, after the whole run (see setup.ts). */
const testRoot = (): string => path.join(os.tmpdir(), `icb-test-${process.pid}`);
let thumbnailDirCount = 0;
/* A new, unused thumbnail cache folder for one app. It isn't created until a thumbnail is written into it. */
const testThumbnailDir = (): string => path.join(testRoot(), `thumbnails-${++thumbnailDirCount}`);

/*
 * supertest serves every request(app) on a new random port, and media URLs are built on the request's host
 * (util/requestURL.ts), so the same media would get a different URL in every response. The test app pins supertest's
 * default host to TEST_ORIGIN's. A test that sets its own Host header keeps it.
 */
const TEST_HOST = 'icb.test';
const TEST_ORIGIN = `http://${TEST_HOST}`;

/* `app` with supertest's 127.0.0.1:<port> Host replaced by TEST_HOST. Everything else (set, locals...) is the app's own. */
const withStableHost = <T extends (req, res, next?) => unknown>(app: T): T => {
    const handler = (req, res, next?) => {
        if (/^127\.0\.0\.1:\d+$/.test(req.headers.host ?? '')) {
            req.headers.host = TEST_HOST;
        }
        return app(req, res, next);
    };
    Object.setPrototypeOf(handler, app);
    return handler as T;
}

/* Opens a fresh in-memory database with the current schema. Close it with `db.close()` when the test is done. */
const createTestDb = async () => {
    const db = await open({ filename: ':memory:', driver: sqlite3.Database });
    await configureConnection(db);
    await migrate(db);
    return db;
}

/* A promise with its resolve and reject exposed, for settling `ready` from a test. */
const deferred = <T = void>() => {
    let resolve: (value: T) => void;
    let reject: (err: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

/**
 * Builds the app against a fresh in-memory database.
 * - `directories`: defaults to the fixtures folder.
 * - `sync`: run startup sync and wait for it before returning (default true). Without it the database is
 *   reported ready straight away, empty apart from the schema.
 * - `ready`: pass your own promise (see `deferred`) to control the database status instead; `sync` is then ignored.
 * - `perceptualHashing`: a background perceptual hash job to attach (see createPerceptualHashJob). Tests start it
 *   themselves; without one, the app has no job and /status reports it idle.
 * - `thumbnails`: a factory for the thumbnail service, given the cache folder (testThumbnailDir). Defaults to a real
 *   service with concurrency 2.
 * - `thumbnailJob`: a factory for the background thumbnail job to attach. Off by default, like `perceptualHashing`.
 * - `hydrus`: a FakeHydrus (test/helpers/fakeHydrus.ts) the app's Hydrus clients talk to. Without one, Hydrus is unreachable.
 *   The app's sync job is `app.locals.hydrusSync`.
 * Returns `{ app, db, job, thumbnails, thumbnailJob }`. Close `db` when the suite is done, after `whenIdle()` of each job.
 */
const createTestApp = async ({
    directories = fixtureDirectories,
    sync = true,
    ready = undefined as Promise<unknown> | undefined,
    perceptualHashing = undefined as ((db) => PerceptualHashJob) | undefined,
    thumbnails: makeThumbnails = (dir: string) => createThumbnailService({ dir, concurrency: 2 }),
    thumbnailJob: makeThumbnailJob = undefined as ((db, thumbnails: ThumbnailService) => ThumbnailJob) | undefined,
    hydrus = undefined as FakeHydrus | undefined,
} = {}) => {
    const db = await createTestDb();
    const job = perceptualHashing?.(db);
    const thumbnails = makeThumbnails(testThumbnailDir());
    const thumbnailJob = makeThumbnailJob?.(db, thumbnails);
    // without a fake, a test that reaches Hydrus fails fast instead of calling a real one
    const hydrusClientFactory = (hydrus ?? new FakeHydrus({ unreachable: true })).factory();
    if (ready) {
        const app = withStableHost(createApp({ db, directories, ready, perceptualHashing: job, thumbnails, thumbnailJob, hydrusClientFactory }));
        return { app, db, job, thumbnails, thumbnailJob };
    }
    const startupDone = sync ? startup(db, directories) : Promise.resolve();
    // createApp attaches its handlers before this await, so the status is 'ready' by the time it returns
    const app = withStableHost(createApp({ db, directories, ready: startupDone, perceptualHashing: job, thumbnails, thumbnailJob, hydrusClientFactory }));
    await startupDone;
    return { app, db, job, thumbnails, thumbnailJob };
}

/* A JSON-URL-encoded tag array for PUT /media/:id?tags=... */
const tagsQuery = (tags: string[]): string => `tags=${encodeURIComponent(JSON.stringify(tags))}`;

/* Tags every fixture Media row with its tags from fixtures/tags.ts, through PUT /media/:id. Needs a synced app. */
const tagFixtures = async (app) => {
    const res = await request(app).get('/media').expect(200);
    for (const entry of res.body.items) {
        const tags = FIXTURE_TAGS[entry.name];
        if (tags) {
            await request(app).put(`/media/${entry.id}?${tagsQuery(tags)}`).expect(200);
        }
    }
}

/* Links a Media row to a tag directly in the database, creating the tag if needed. For tests that build rows by hand. */
const insertTagLink = async (db, mediaID: number, name: string) => {
    await db.run('INSERT OR IGNORE INTO Tags (name) VALUES (?)', [name]);
    await db.run('INSERT INTO Media_Tags (mediaID, tagID) SELECT ?, id FROM Tags WHERE name = ?', [mediaID, name]);
}

/* Inserts `count` Media rows straight into the database (no files) and returns their IDs. For unit tests of the services. */
const insertTestMedia = async (db, count: number): Promise<number[]> => {
    const ids: number[] = [];
    for (let i = 0; i < count; i++) {
        const { lastID } = await db.run(
            `INSERT INTO Media (type, isMounted, imageHash) VALUES ('Local', 1, ?)`,
            [randomBytes(32).toString('hex')]
        );
        ids.push(lastID);
    }
    return ids;
}

/*
 * Inserts `count` mounted Media rows, each with a Local file behind it, and returns their IDs. Unlike insertTestMedia,
 * these show up in GET /media searches (which join Local), so they can make a tag-ranking matchup pool.
 */
const insertMountedTestMedia = async (db, count: number, { isVideo = false } = {}): Promise<number[]> => {
    const ids: number[] = [];
    for (let i = 0; i < count; i++) {
        const hash = randomBytes(32).toString('hex');
        const extension = isVideo ? 'mp4' : 'png';
        const { lastID: localID } = await db.run(
            `INSERT INTO Local (name, extension, isVideo, directoryPath, source, imageURL, size, mtimeMs, imageHash)
             VALUES (?, ?, ?, 'test', ?, ?, 1, 0, ?)`,
            [`m${i}.${extension}`, extension, isVideo ? 1 : 0, `/test/${hash}.${extension}`, `/test/${hash}.${extension}`, hash]
        );
        const { lastID } = await db.run(
            `INSERT INTO Media (type, isMounted, imageHash, sourceID) VALUES ('Local', 1, ?, ?)`, [hash, localID]
        );
        ids.push(lastID);
    }
    return ids;
}

/* Inserts a user straight into the database, with no PIN, and returns it as the authenticate middleware would. */
/*
 * Inserts `count` loaned Media rows (specs/18-hydrus-loaned-media): unmounted, type 'Hydrus', with a HydrusFiles row.
 * Returns their IDs and hashes, in order.
 */
const insertLoanedTestMedia = async (db, count: number, { extension = 'png', inHydrus = true, hashes = [] as string[], domains = [] as string[] } = {}): Promise<{ id: number, hash: string }[]> => {
    const rows: { id: number, hash: string }[] = [];
    for (let i = 0; i < count; i++) {
        const hash = hashes[i] ?? randomBytes(32).toString('hex');
        const { lastID } = await db.run(`INSERT INTO Media (type, isMounted, imageHash) VALUES ('Hydrus', 0, ?)`, [hash]);
        await db.run(
            `INSERT INTO HydrusFiles (mediaID, extension, isVideo, width, height, size, inHydrus, seenAt) VALUES (?, ?, ?, 640, 480, 1234, ?, 1)`,
            [lastID, extension, ['mp4', 'webm'].includes(extension) ? 1 : 0, inHydrus ? 1 : 0]
        );
        for (const key of domains) {
            await db.run('INSERT INTO HydrusFileDomains (mediaID, serviceKey) VALUES (?, ?)', [lastID, key]);
        }
        rows.push({ id: lastID, hash });
    }
    return rows;
}

const insertTestUser = async (db, username: string) => {
    const { lastID } = await db.run(
        'INSERT INTO Users (username, displayName, pinHash, createdAt) VALUES (?, ?, NULL, 0)', [username, username]
    );
    return { id: lastID as number, username, displayName: username, hasPin: false };
}

/* The PIN createFixtureUsers gives the default user, so the server can leave single-user mode. */
const DEFAULT_TEST_PIN = '0000';

/**
 * Switches the app to multi-user mode with the users from fixtures/users.ts. Needs an app in single-user mode (a
 * fresh one). Sets the default user's PIN first, which POST /user requires; sign-up needs no token, so the later
 * users also show that it stays open once the server is in multi-user mode.
 */
const createFixtureUsers = async (app) => {
    await request(app).put('/user').send({ pin: DEFAULT_TEST_PIN }).expect(204);
    for (const { username, displayName, pin } of FIXTURE_USERS) {
        await request(app).post('/user').send({ username, displayName, pin }).expect(201);
    }
}

/* Logs in through POST /user/login and returns the token. `pin` defaults to the fixture user's (or the default user's). */
const loginAs = async (app, username: string, pin?: string): Promise<string> => {
    const known = username === 'default' ? DEFAULT_TEST_PIN : FIXTURE_USERS.find(user => user.username === username)?.pin;
    const res = await request(app).post('/user/login').send({ username, pin: pin ?? known }).expect(200);
    return res.body.token;
}

/* The Authorization header value for a token. */
const bearer = (token: string): string => `Bearer ${token}`;

/**
 * A synced app in multi-user mode with the fixture users (createFixtureUsers) logged in. Takes the options of
 * createTestApp. Returns what it does, plus `tokens` (by username) and `media`, the GET /media list.
 */
const createMultiUserApp = async (options = {}) => {
    const { app, db, ...rest } = await createTestApp(options);
    await createFixtureUsers(app);
    const tokens: Record<string, string> = {};
    for (const { username } of FIXTURE_USERS) {
        tokens[username] = await loginAs(app, username);
    }
    const media: any[] = (await request(app).get('/media').set('Authorization', bearer(tokens[FIXTURE_USERS[0].username])).expect(200)).body.items;
    return { app, db, ...rest, tokens, media };
}

/**
 * Creates the collections from fixtures/collections.ts, each as its owner through POST /collection. `tokens` maps a
 * username to its login token (see loginAs), so the app must be in multi-user mode with the fixture users (createFixtureUsers).
 * Needs a synced app. File names are resolved to Media IDs through GET /media, matching the `name` field (which
 * includes the extension); the files that share a Media row resolve to it under either name.
 * Returns the created collections (the POST responses), keyed by collection name.
 */
const createFixtureCollections = async (app, tokens: Record<string, string>) => {
    const res = await request(app).get('/media').set('Authorization', bearer(Object.values(tokens)[0])).expect(200);
    const idsByName = new Map<string, number>(res.body.items.map(entry => [entry.name, entry.id]));
    for (const group of SAME_MEDIA_FILES) {
        const id = group.map(name => idsByName.get(name)).find(id => id !== undefined);
        group.forEach(name => idsByName.set(name, id));
    }
    const idOf = (file: string): number => {
        const id = idsByName.get(file);
        if (id === undefined) {
            throw new Error(`Fixture file ${file} isn't in GET /media`);
        }
        return id;
    };
    const created: Record<string, any> = {};
    for (const collection of FIXTURE_COLLECTIONS) {
        const token = tokens[collection.owner];
        if (!token) {
            throw new Error(`No token for ${collection.owner}, the owner of ${collection.name}`);
        }
        const post = await request(app).post('/collection').set('Authorization', bearer(token)).send({
            name: collection.name,
            description: collection.description,
            coverMediaID: idOf(collection.cover),
            tags: collection.tags,
            media: collection.media.map(idOf),
        }).expect(201);
        created[collection.name] = post.body;
    }
    return created;
}

/*
 * Runs a full Hydrus sync through the API and waits for it to finish. Since specs/19-hydrus-mirror the sync is what makes
 * loaned rows, so tests that need some run this after adding files to the fake. `headers` authenticate the linked user.
 */
const syncHydrus = async (app, headers: Record<string, string> = {}): Promise<void> => {
    await request(app).post('/hydrus/sync').set(headers).send({}).expect(202);
    await app.locals.hydrusSync.whenIdle();
}

export {
    syncHydrus,
    insertMountedTestMedia, TEST_ORIGIN,
    FIXTURES_PATH, fixtureDirectories, createTestDb, createTestApp, testThumbnailDir, deferred, tagsQuery, tagFixtures,
    insertTagLink, insertTestMedia, insertLoanedTestMedia, insertTestUser, DEFAULT_TEST_PIN, createFixtureUsers, loginAs, bearer, createMultiUserApp, createFixtureCollections,
};

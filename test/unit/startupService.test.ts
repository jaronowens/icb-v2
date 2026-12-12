import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { startup, isValidDirectoryName } from '../../service/startupService';
import { createTestDb, fixtureDirectories, insertTagLink } from '../helpers';

/* Local rows keyed by file name. */
const localByName = async (db) => {
    const rows = await db.all('SELECT id, name, isVideo, width, height, imageHash, mediaID FROM Local');
    return Object.fromEntries(rows.map(row => [row.name, row]));
}

const BEIDOU = '__beidou_genshin_impact_drawn_by_packge__26d9f313e83b566da8a9116ec71be5d4.jpg';
const GIF = '2148362390_preview_success-small-flip.gif';

/* Real dimensions of every fixture that gets a Local row (see test/fixtures/README.md). `null` for videos. */
const DIMENSIONS = {
    'scene-a.png': [256, 192],
    'scene-a-copy.png': [256, 192],
    'scene-a-small.png': [128, 96],
    'checker-b.jpg': [40, 40],
    'gradient-c.jpeg': [48, 32],
    // header intact, scan data cut off: valid to sync, but it can't be decoded
    'truncated.jpg': [96, 64],
    // an uppercase extension
    'upper-case.JPG': [36, 24],
    [BEIDOU]: [2480, 3508],
    'Roxanne.webp': [700, 1124],
    'amberlyn.jpg': [1920, 2640],
    [GIF]: [160, 137],
    '1337.jpg': [2287, 3810],
    'RsniFBN.mp4': [null, null],
    'image-variant-1.jpg': [2605, 4096],
    'image-variant-2.jpg': [2605, 4096],
    'image-variant-1-resized.jpg': [850, 1337],
    'transparent-corner.png': [64, 64],
    // stored 120×80 with EXIF orientation 6: the displayed size is stored
    'exif-rotated.jpg': [80, 120],
};

describe('startup', () => {
    let db;
    before(async () => {
        db = await createTestDb();
        await startup(db, fixtureDirectories);
    });
    after(async () => { await db.close(); });

    it('adds a Local row for each valid supported file, and skips the rest', async () => {
        const local = await localByName(db);
        // skipped: notes.txt (unsupported type), not-an-image.png and not-a-video.mp4 (contents don't match the extension)
        assert.deepEqual(Object.keys(local).sort(), Object.keys(DIMENSIONS).sort());
    });

    it('gives an invalid file no Local or Media row', async () => {
        for (const name of ['not-an-image.png', 'not-a-video.mp4']) {
            assert.equal((await db.get('SELECT COUNT(*) AS n FROM Local WHERE name = ?', [name])).n, 0, name);
        }
        const linked = await db.get('SELECT COUNT(*) AS n FROM Media WHERE id NOT IN (SELECT mediaID FROM Local WHERE mediaID IS NOT NULL)');
        assert.equal(linked.n, 0, 'every Media row has a file');
    });

    it('stores extensions in lowercase, keeping the file name as it is', async () => {
        const local = await localByName(db);
        const row = await db.get("SELECT name, extension, imageURL FROM Local WHERE name = 'upper-case.JPG'");
        assert.deepEqual(row, { name: 'upper-case.JPG', extension: 'jpg', imageURL: '/fixtures/upper-case.JPG' });
        assert.ok(Object.values(local).every((r: any) => r.mediaID !== null));
        const extensions = (await db.all('SELECT DISTINCT extension FROM Local')).map(r => r.extension);
        assert.ok(extensions.every(ext => ext === ext.toLowerCase()), extensions.join(', '));
    });

    it('marks only video files as videos', async () => {
        const local = await localByName(db);
        const videos = Object.values(local).filter((row: any) => row.isVideo === 1).map((row: any) => row.name);
        assert.deepEqual(videos, ['RsniFBN.mp4']);
    });

    it('merges byte-identical copies into one Media row, and nothing else', async () => {
        const local = await localByName(db);
        const sceneA = local['scene-a.png'];
        assert.notEqual(sceneA.mediaID, null, 'scene-a.png is linked to a Media row');
        assert.equal(local['scene-a-copy.png'].mediaID, sceneA.mediaID);

        // Every other file is its own Media row, including the resized copy: 18 files, with the exact copy merged away
        const others = Object.values(local).filter((row: any) => row.name !== 'scene-a.png' && row.name !== 'scene-a-copy.png');
        const mediaIDs = new Set(others.map((row: any) => row.mediaID));
        assert.equal(mediaIDs.size, others.length, 'no other files share a Media row');
        assert.ok(!mediaIDs.has(sceneA.mediaID));

        const media = await db.all('SELECT id, isMounted FROM Media');
        assert.equal(media.length, 17);
        assert.ok(media.every(row => row.isMounted === 1), 'every Media row is mounted');
    });

    it('keeps alternate versions of the same artwork as separate Media rows', async () => {
        const local = await localByName(db);
        assert.notEqual(local['image-variant-1.jpg'].imageHash, local['image-variant-2.jpg'].imageHash);
        assert.notEqual(local['image-variant-1.jpg'].mediaID, local['image-variant-2.jpg'].mediaID);
    });

    it('stores real dimensions, and NULL for videos', async () => {
        const local = await localByName(db);
        for (const [name, dimensions] of Object.entries(DIMENSIONS)) {
            assert.deepEqual([local[name].width, local[name].height], dimensions, name);
        }
    });

    it('uses the hex sha256 as every file\'s identity hash, and leaves perceptual hashes to the background job', async () => {
        const local = await localByName(db);
        for (const [name, row] of Object.entries(local)) {
            assert.match((row as any).imageHash, /^[0-9a-f]{64}$/, name);
        }
        const media = await db.all('SELECT imageHash, perceptualHash FROM Media');
        assert.ok(media.every(row => /^[0-9a-f]{64}$/.test(row.imageHash)), 'every Media key is a hex sha256');
        assert.ok(media.every(row => row.perceptualHash === null), 'startup computes no perceptual hashes');
    });

    it('leaves the rows alone when run again with no file changes', async () => {
        const localBefore = await db.all('SELECT * FROM Local ORDER BY id');
        const mediaBefore = await db.all('SELECT * FROM Media ORDER BY id');
        await startup(db, fixtureDirectories);
        assert.deepEqual(await db.all('SELECT * FROM Local ORDER BY id'), localBefore);
        assert.deepEqual(await db.all('SELECT * FROM Media ORDER BY id'), mediaBefore);
    });
});

describe('reserved directory names', () => {
    it('rejects thumbnails, which /thumbnails serves', () => {
        assert.equal(isValidDirectoryName('thumbnails'), false);
        assert.equal(isValidDirectoryName('fixtures'), true);
    });

    it('skips a directory named thumbnails like any other invalid name', async () => {
        const db = await createTestDb();
        try {
            await startup(db, [{ name: 'thumbnails', path: fixtureDirectories[0].path }]);
            assert.equal((await db.get('SELECT COUNT(*) AS n FROM Local')).n, 0);
        } finally {
            await db.close();
        }
    });
});

describe('startup with files that change', () => {
    let db, tmp: string, directories;
    const fixture = (name: string) => path.join(fixtureDirectories[0].path, name);

    before(async () => {
        tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'icb-sync-'));
        directories = [{ name: 'changing', path: tmp }];
        db = await createTestDb();
    });
    after(async () => {
        await db.close();
        await fs.rm(tmp, { recursive: true, force: true });
    });

    it('removes the row of a file that has become invalid, unmounting its Media row and keeping its tags', async () => {
        await fs.copyFile(fixture('checker-b.jpg'), path.join(tmp, 'photo.jpg'));
        await startup(db, directories);
        const { mediaID } = await db.get("SELECT mediaID FROM Local WHERE name = 'photo.jpg'");
        await insertTagLink(db, mediaID, 'kept');

        // overwritten with text: a new size, so sync sees it as changed
        await fs.writeFile(path.join(tmp, 'photo.jpg'), 'no longer an image');
        await startup(db, directories);

        assert.equal((await db.get("SELECT COUNT(*) AS n FROM Local WHERE name = 'photo.jpg'")).n, 0);
        const media = await db.get('SELECT isMounted, sourceID FROM Media WHERE id = ?', [mediaID]);
        assert.deepEqual(media, { isMounted: 0, sourceID: null });
        const tags = await db.all('SELECT Tags.name FROM Media_Tags JOIN Tags ON Tags.id = Media_Tags.tagID WHERE mediaID = ?', [mediaID]);
        assert.deepEqual(tags, [{ name: 'kept' }]);
    });

    it('mounts the Media row again when the file is valid again', async () => {
        const { id: mediaID } = await db.get('SELECT id FROM Media WHERE isMounted = 0');
        await fs.copyFile(fixture('checker-b.jpg'), path.join(tmp, 'photo.jpg'));
        await startup(db, directories);
        const local = await db.get("SELECT mediaID FROM Local WHERE name = 'photo.jpg'");
        assert.equal(local.mediaID, mediaID);
        assert.equal((await db.get('SELECT isMounted FROM Media WHERE id = ?', [mediaID])).isMounted, 1);
    });
});

describe('startup failures', () => {
    it('rejects when a Media step fails, instead of reporting the database ready', async () => {
        const db = await createTestDb();
        try {
            // every Media step reads the Media table, so taking it away makes the first one fail
            await db.run('ALTER TABLE Media RENAME TO MediaGone');
            await assert.rejects(startup(db, fixtureDirectories), /no such table: Media/);
        } finally {
            await db.close();
        }
    });

    it('rejects on a database from before the schema reset', async () => {
        const db = await createTestDb();
        try {
            await db.run('PRAGMA application_id = 0');
            await assert.rejects(startup(db, fixtureDirectories), /predates the schema reset/);
        } finally {
            await db.close();
        }
    });
});

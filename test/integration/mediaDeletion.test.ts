import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import request from 'supertest';
import {
    createTestApp, createMultiUserApp, createFixtureCollections, bearer, FIXTURES_PATH, insertTagLink, TEST_ORIGIN,
} from '../helpers';
import { computeFileHash } from '../../service/hashService';
import { FakeHydrus, HYDRUS_KEYS as K } from '../helpers/fakeHydrus';
import { startup } from '../../service/startupService';
import { insertDeletedMedia, listDeletedMedia } from '../../repository/deletedMedia';
import { deleteMedia, restoreHash, listDeleted } from '../../service/mediaDeletionService';

/* A temporary mounted directory, so the fixtures folder is never written to. */
const makeDirectory = async (prefix: string) => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), `icb-${prefix}-`));
    return { tmp, directories: [{ name: 'upload', path: tmp }] };
}

/* Copies a fixture into `dir` and returns its path there. */
const addFile = async (dir: string, fixture: string, as: string = fixture): Promise<string> => {
    const target = path.join(dir, as);
    await fs.copyFile(path.join(FIXTURES_PATH, fixture), target);
    return target;
}

const blacklist = (db, imageHash: string) =>
    insertDeletedMedia(db, [{ imageHash, deletedAt: Date.now(), name: null, extension: null, tags: '[]' }]);

const localRows = (db) => db.all('SELECT name, imageHash, mediaID FROM Local ORDER BY name');

describe('the blacklist at startup', () => {
    let app, db, tmp, directories, sceneHash: string;
    before(async () => {
        ({ tmp, directories } = await makeDirectory('blacklist-startup'));
        await addFile(tmp, 'scene-a.png');
        await addFile(tmp, 'scene-a-copy.png');
        await addFile(tmp, 'checker-b.jpg');
        sceneHash = await computeFileHash(path.join(tmp, 'scene-a.png'));
        // an empty database, with scene-a's hash blacklisted before the first sync
        ({ app, db } = await createTestApp({ directories, sync: false }));
        await blacklist(db, sceneHash);
        await startup(db, directories);
    });
    after(async () => {
        await db.close();
        await fs.rm(tmp, { recursive: true, force: true });
    });

    it('indexes a blacklisted file, and its duplicate, in Local with no Media row', async () => {
        const rows = await localRows(db);
        assert.deepEqual(rows.map(row => row.name), ['checker-b.jpg', 'scene-a-copy.png', 'scene-a.png']);
        const scenes = rows.filter(row => row.imageHash === sceneHash);
        assert.equal(scenes.length, 2);
        assert.ok(scenes.every(row => row.mediaID === null));
        assert.equal((await db.get('SELECT COUNT(*) AS n FROM Media WHERE imageHash = ?', [sceneHash])).n, 0);
        assert.equal((await db.get('SELECT COUNT(*) AS n FROM Media')).n, 1);
    });

    it('leaves it out of GET /media, and a sync again changes nothing', async () => {
        const names = (await request(app).get('/media').expect(200)).body.items.map(entry => entry.name);
        assert.deepEqual(names, ['checker-b.jpg']);
        const before = await localRows(db);
        await startup(db, directories);
        assert.deepEqual(await localRows(db), before);
        assert.equal((await db.get('SELECT COUNT(*) AS n FROM Media')).n, 1);
    });
});

describe('the blacklist in POST /media', () => {
    let app, db, tmp, directories;
    before(async () => {
        ({ tmp, directories } = await makeDirectory('blacklist-post'));
        ({ app, db } = await createTestApp({ directories }));
    });
    after(async () => {
        await db.close();
        await fs.rm(tmp, { recursive: true, force: true });
    });

    it('answers 409 with the hash, keeps the Local row, and answers 409 again for the same file', async () => {
        const filepath = await addFile(tmp, 'checker-b.jpg');
        const imageHash = await computeFileHash(filepath);
        await blacklist(db, imageHash);

        const first = await request(app).post('/media').send({ filepath }).expect(409);
        assert.equal(first.body.imageHash, imageHash);
        assert.match(first.body.error, new RegExp(imageHash));
        assert.deepEqual(await localRows(db), [{ name: 'checker-b.jpg', imageHash, mediaID: null }]);

        const second = await request(app).post('/media').send({ filepath }).expect(409);
        assert.equal(second.body.imageHash, imageHash);
        assert.equal((await db.all('SELECT * FROM Local')).length, 1);
        assert.equal((await db.get('SELECT COUNT(*) AS n FROM Media')).n, 0);
    });

    it('hides a duplicate file of a blacklisted hash too', async () => {
        const filepath = await addFile(tmp, 'checker-b.jpg', 'checker-b-copy.jpg');
        await request(app).post('/media').send({ filepath }).expect(409);
        assert.equal((await db.get('SELECT COUNT(*) AS n FROM Local WHERE mediaID IS NULL')).n, 2);
        assert.equal((await db.get('SELECT COUNT(*) AS n FROM Media')).n, 0);
    });

    it('still makes a row for a file that is not blacklisted', async () => {
        const filepath = await addFile(tmp, 'gradient-c.jpeg');
        await request(app).post('/media').send({ filepath }).expect(201);
    });
});

describe('restoring a deleted hash', () => {
    let app, db, tmp, directories, sceneHash: string, gradientHash: string;
    const allowed: string[] = [];
    const thumbnails = { remove: async () => {}, allow: (hex: string) => { allowed.push(hex); } };
    before(async () => {
        ({ tmp, directories } = await makeDirectory('restore'));
        await addFile(tmp, 'scene-a.png');
        await addFile(tmp, 'scene-a-copy.png');
        await addFile(tmp, 'checker-b.jpg');
        sceneHash = await computeFileHash(path.join(tmp, 'scene-a.png'));
        gradientHash = await computeFileHash(path.join(FIXTURES_PATH, 'gradient-c.jpeg'));
        ({ app, db } = await createTestApp({ directories }));
    });
    after(async () => {
        await db.close();
        await fs.rm(tmp, { recursive: true, force: true });
    });

    it('makes one new row linked to every file with the hash, mounted, with no tags or user data', async () => {
        const { id: oldID, name: representative } = await db.get(
            'SELECT Media.id, Local.name FROM Media JOIN Local ON Local.id = Media.sourceID WHERE Media.imageHash = ?', [sceneHash]
        );
        await insertTagLink(db, oldID, 'scene');
        await db.run('INSERT INTO UserMedia (userID, mediaID, rating, createdAt, updatedAt) VALUES (1, ?, 5, 0, 0)', [oldID]);
        await deleteMedia(db, thumbnails, [oldID]);
        const [entry] = await listDeleted(db);
        assert.deepEqual(entry.tags, ['scene']);
        assert.equal(entry.name, representative);
        assert.equal(entry.files.length, 2);

        // any case, with or without sha256:
        const result = await restoreHash(db, thumbnails, `sha256:${sceneHash.toUpperCase()}`);
        assert.equal(result.imageHash, sceneHash);
        assert.equal(result.created, true);
        assert.ok(result.mediaID > oldID, 'a new ID, never the old one');
        const media = (await request(app).get(`/media/${result.mediaID}`).expect(200)).body;
        assert.equal(media.isMounted, true);
        assert.deepEqual(media.tags, []);
        assert.deepEqual(media.files.map(file => file.name).sort(), ['scene-a-copy.png', 'scene-a.png']);
        assert.equal(media.name, representative, 'the lowest-id file is the representative again');
        assert.equal((await db.get('SELECT COUNT(*) AS n FROM UserMedia')).n, 0);
        assert.deepEqual(await listDeletedMedia(db), []);
        assert.deepEqual(allowed, [sceneHash]);
        assert.deepEqual(await db.all('PRAGMA foreign_key_check'), []);
    });

    it('makes no row without files, and a file added later gets one through POST /media', async () => {
        await blacklist(db, gradientHash);
        const result = await restoreHash(db, thumbnails, gradientHash);
        assert.deepEqual(result, { imageHash: gradientHash, mediaID: null, created: false });
        assert.equal((await db.get('SELECT COUNT(*) AS n FROM Media WHERE imageHash = ?', [gradientHash])).n, 0);
        const filepath = await addFile(tmp, 'gradient-c.jpeg');
        await request(app).post('/media').send({ filepath }).expect(201);
    });

    it('makes no row without files, and a file added later gets one at startup', async () => {
        const hash = await computeFileHash(path.join(FIXTURES_PATH, 'upper-case.JPG'));
        await blacklist(db, hash);
        assert.equal((await restoreHash(db, thumbnails, hash)).mediaID, null);
        await addFile(tmp, 'upper-case.JPG');
        await startup(db, directories);
        const row = await db.get('SELECT id, isMounted FROM Media WHERE imageHash = ?', [hash]);
        assert.equal(row.isMounted, 1);
        assert.equal((await db.get('SELECT mediaID FROM Local WHERE imageHash = ?', [hash])).mediaID, row.id);
    });

    it('answers 404 for a hash that is not listed, and 400 for a malformed one, changing nothing', async () => {
        await assert.rejects(restoreHash(db, thumbnails, 'c'.repeat(64)), (err: any) => err.status === 404);
        for (const bad of ['', 'c'.repeat(63), 'c'.repeat(65), 'g'.repeat(64), `md5:${'c'.repeat(64)}`]) {
            await assert.rejects(restoreHash(db, thumbnails, bad), (err: any) => err.status === 400, bad);
        }
        assert.equal(allowed.length, 3, 'only successful restores allow thumbnails again');
    });
});

describe('the media deletion routes', () => {
    let app, db, tokens: Record<string, string>, media: any[], thumbnails, collections;
    let triggers = 0;
    const fakeJob = { trigger: () => { triggers++; }, status: () => ({ state: 'idle', done: 0, total: 0 }), whenIdle: async () => {} };
    const as = (username: string) => ({ Authorization: bearer(tokens[username]) });
    const named = (name: string) => media.find(entry => entry.name === name);
    let scene, checker, sceneFiles: { file: string, size: number, hash: string }[];

    before(async () => {
        ({ app, db, tokens, media, thumbnails } = await createMultiUserApp({ perceptualHashing: () => fakeJob as any }));
        collections = await createFixtureCollections(app, tokens);
        scene = named('scene-a.png') ?? named('scene-a-copy.png');
        checker = named('checker-b.jpg');
        await insertTagLink(db, scene.id, 'only-scene');
        await insertTagLink(db, scene.id, 'claude');
        await insertTagLink(db, checker.id, 'claude');
        sceneFiles = [];
        for (const name of ['scene-a.png', 'scene-a-copy.png']) {
            const file = path.join(FIXTURES_PATH, name);
            sceneFiles.push({ file, size: (await fs.stat(file)).size, hash: await computeFileHash(file) });
        }
    });
    after(async () => { await db.close(); });

    it('DELETE /media/:id answers 204 for any user\'s token, then 404', async () => {
        // another user's rating, and the thumbnail, exist before the delete
        await request(app).patch('/user/media').set(as('photo_taker91')).send([{ mediaID: scene.id, rating: 4 }]).expect(200);
        await request(app).get(new URL(scene.previewURL).pathname).expect(200);
        assert.equal((await fs.stat(thumbnails.pathFor(scene.imageHash, 900))).isFile(), true);
        const claudeBefore = (await request(app).get('/tags/claude').set(as('lenny_face')).expect(200)).body.count;

        await request(app).delete(`/media/${scene.id}`).set(as('lenny_face')).expect(204);
        await request(app).delete(`/media/${scene.id}`).set(as('lenny_face')).expect(404);

        const claudeAfter = (await request(app).get('/tags/claude').set(as('lenny_face')).expect(200)).body.count;
        assert.equal(claudeAfter, claudeBefore - 1);
    });

    it('removes the item from GET /media, GET /media/:id and its collection, and every user\'s data', async () => {
        const list = (await request(app).get('/media').set(as('lenny_face')).expect(200)).body.items;
        assert.equal(list.some(entry => entry.imageHash === scene.imageHash), false);
        await request(app).get(`/media/${scene.id}`).set(as('lenny_face')).expect(404);

        const before = collections['Scenes'];
        const after = (await request(app).get(`/collection/${before.id}`).set(as('screenshot-lover')).expect(200)).body;
        assert.equal(after.coverMediaID, null);
        assert.deepEqual(after.media.map(node => node.id), before.media.map(node => node.id).filter(id => id !== scene.id));
        assert.ok(after.updatedAt > before.updatedAt);

        assert.equal((await db.get('SELECT COUNT(*) AS n FROM UserMedia WHERE mediaID = ?', [scene.id])).n, 0);
        assert.deepEqual(await db.all('PRAGMA foreign_key_check'), []);
    });

    it('keeps a tag no media uses any more, with a count of 0', async () => {
        const res = await request(app).get('/tags/only-scene').set(as('lenny_face')).expect(200);
        assert.deepEqual(res.body, { name: 'only-scene', count: 0 });
    });

    it('deletes the thumbnail, so its URL answers 404, and leaves the files on disk alone', async () => {
        await assert.rejects(fs.stat(thumbnails.pathFor(scene.imageHash, 900)), { code: 'ENOENT' });
        await request(app).get(new URL(scene.previewURL).pathname).expect(404);
        for (const { file, size, hash } of sceneFiles) {
            assert.equal((await fs.stat(file)).size, size);
            assert.equal(await computeFileHash(file), hash);
        }
    });

    it('GET /media/deleted lists the snapshot and the files on disk, with absolute URLs', async () => {
        const res = await request(app).get('/media/deleted').set(as('photo_taker91')).expect(200);
        assert.equal(res.body.length, 1);
        const [entry] = res.body;
        assert.deepEqual(Object.keys(entry), ['imageHash', 'deletedAt', 'name', 'extension', 'tags', 'files']);
        assert.equal(entry.imageHash, scene.imageHash);
        assert.equal(entry.name, scene.name);
        assert.equal(entry.extension, 'png');
        assert.deepEqual(entry.tags, ['claude', 'only-scene']);
        assert.equal(typeof entry.deletedAt, 'number');
        assert.deepEqual(entry.files.map(file => file.imageURL).sort(),
            [`${TEST_ORIGIN}/fixtures/scene-a-copy.png`, `${TEST_ORIGIN}/fixtures/scene-a.png`]);
    });

    it('DELETE /media deletes several and lists the IDs it did not find, in the order given', async () => {
        const res = await request(app).delete('/media').set(as('hopeless_degen'))
            .send({ media: [999999, checker.id, scene.id, checker.id] }).expect(200);
        assert.deepEqual(res.body, { deleted: [checker.id], notFound: [999999, scene.id] });
        const hashes = (await request(app).get('/media/deleted').set(as('hopeless_degen')).expect(200)).body.map(entry => entry.imageHash);
        assert.deepEqual(hashes.sort(), [checker.imageHash, scene.imageHash].sort());
    });

    it('DELETE /media answers 400 for a malformed body, deleting nothing', async () => {
        const id = named('gradient-c.jpeg').id;
        const bodies = [
            undefined, {}, { media: [] }, { media: id }, { media: [id, 'x'] }, { media: [id, 0] }, { media: [id, 1.5] },
            { media: [id], extra: 1 }, { media: Array.from({ length: 501 }, (_, i) => i + 1) }, [id],
        ];
        for (const body of bodies) {
            const req = request(app).delete('/media').set(as('lenny_face'));
            await (body === undefined ? req : req.send(body)).expect(400);
        }
        await request(app).get(`/media/${id}`).set(as('lenny_face')).expect(200);
    });

    it('DELETE /media/deleted/:hash answers 400 for a malformed hash and 404 for one not listed', async () => {
        await request(app).delete('/media/deleted').set(as('lenny_face')).expect(400);
        await request(app).delete('/media/deleted/xyz').set(as('lenny_face')).expect(400);
        await request(app).delete(`/media/deleted/${'f'.repeat(64)}`).set(as('lenny_face')).expect(404);
    });

    it('DELETE /media/deleted/:hash restores the item with a new row, triggers hashing, and its thumbnail works again', async () => {
        const res = await request(app).delete(`/media/deleted/sha256:${scene.imageHash.toUpperCase()}`).set(as('lenny_face')).expect(200);
        assert.deepEqual(Object.keys(res.body), ['imageHash', 'mediaID']);
        assert.equal(res.body.imageHash, scene.imageHash);
        assert.notEqual(res.body.mediaID, scene.id);
        assert.equal(triggers, 1);

        const restored = (await request(app).get(`/media/${res.body.mediaID}`).set(as('lenny_face')).expect(200)).body;
        assert.deepEqual(restored.tags, []);
        assert.equal(restored.files.length, 2);
        await request(app).get(new URL(restored.previewURL).pathname).expect(200);
        const left = (await request(app).get('/media/deleted').set(as('lenny_face')).expect(200)).body;
        assert.deepEqual(left.map(entry => entry.imageHash), [checker.imageHash]);
    });
});

describe('the spec\'s worked example: a local file', () => {
    let app, db, tmp, directories, thumbnails;
    before(async () => {
        ({ tmp, directories } = await makeDirectory('worked-example'));
        await addFile(tmp, 'checker-b.jpg', 'blurry.jpg');
        await addFile(tmp, 'gradient-c.jpeg');
        ({ app, db, thumbnails } = await createTestApp({ directories }));
    });
    after(async () => {
        await db.close();
        await fs.rm(tmp, { recursive: true, force: true });
    });

    it('deletes, survives a restart, lists, and restores with a new row and no tags', async () => {
        const blurry = (await request(app).get('/media?name=blurry').expect(200)).body.items[0];
        await request(app).put(`/media/${blurry.id}?tags=${encodeURIComponent(JSON.stringify(['cat', 'blurry']))}`).expect(200);
        await request(app).patch('/user/media').send([{ mediaID: blurry.id, rating: 2 }]).expect(200);
        await request(app).get(new URL(blurry.previewURL).pathname).expect(200);

        // 1: delete it. It loses its tags and rating, and its thumbnail
        await request(app).delete(`/media/${blurry.id}`).expect(204);
        await assert.rejects(fs.stat(thumbnails.pathFor(blurry.imageHash, 900)), { code: 'ENOENT' });

        // 2: the file is still there. The next startup indexes it, and makes no row
        await fs.stat(path.join(tmp, 'blurry.jpg'));
        await startup(db, directories);
        assert.deepEqual((await request(app).get('/media').expect(200)).body.items.map(entry => entry.name), ['gradient-c.jpeg']);
        assert.equal((await db.get("SELECT mediaID FROM Local WHERE name = 'blurry.jpg'")).mediaID, null);

        // 3: the deleted list identifies it
        const [entry] = (await request(app).get('/media/deleted').expect(200)).body;
        assert.equal(entry.imageHash, blurry.imageHash);
        assert.equal(entry.name, 'blurry.jpg');
        assert.equal(entry.extension, 'jpg');
        assert.deepEqual(entry.tags, ['blurry', 'cat']);
        assert.deepEqual(entry.files, [{ imageURL: `${TEST_ORIGIN}/upload/blurry.jpg` }]);

        // 4: restore it: a new row, with no tags or rating
        const restored = (await request(app).delete(`/media/deleted/${blurry.imageHash}`).expect(200)).body;
        assert.ok(restored.mediaID > blurry.id);
        const node = (await request(app).get(`/media/${restored.mediaID}?include=user`).expect(200)).body;
        assert.deepEqual(node.tags, []);
        assert.equal(node.user.rating, null);
        assert.deepEqual((await request(app).get('/media/deleted').expect(200)).body, []);

        // and it stays after another restart
        await startup(db, directories);
        assert.deepEqual((await request(app).get('/media').expect(200)).body.items.map(entry => entry.id).sort((a, b) => a - b),
            [restored.mediaID, (await db.get("SELECT mediaID FROM Local WHERE name = 'gradient-c.jpeg'")).mediaID].sort((a, b) => a - b));
        assert.deepEqual(await db.all('PRAGMA foreign_key_check'), []);
    });
});

describe('deleting media linked to Hydrus', () => {
    let app, db, tokens: Record<string, string>, media: any[], fake: FakeHydrus;
    const as = () => ({ Authorization: bearer(tokens['screenshot-lover']) });
    const syncNow = async () => {
        await request(app).post('/hydrus/sync').set(as()).send({}).expect(202);
        await app.locals.hydrusSync.whenIdle();
        return (await request(app).get('/hydrus/sync').set(as()).expect(200)).body.report;
    };
    before(async () => {
        fake = new FakeHydrus();
        ({ app, db, tokens, media } = await createMultiUserApp({ hydrus: fake }));
    });
    after(async () => {
        await app.locals.hydrusSync.whenIdle();
        await db.close();
    });

    it('leaves Hydrus untouched, and the next sync skips the item', async () => {
        const [first, second] = media;
        fake.addFile(first.imageHash, { tags: { [K.myTags]: ['legs'] }, ratings: { [K.score]: 3 } });
        fake.addFile(second.imageHash, { tags: { [K.myTags]: ['arms'] } });
        await request(app).put('/hydrus').set(as()).send({ accessKey: 'ab'.repeat(32) }).expect(201);
        const firstSync = await syncNow();
        assert.equal(firstSync.totals.linked, 2);
        assert.equal((await db.get('SELECT COUNT(*) AS n FROM HydrusMedia WHERE mediaID = ?', [first.id])).n, 1);

        const callsBefore = fake.calls.length;
        await request(app).delete(`/media/${first.id}`).set(as()).expect(204);
        assert.equal(fake.calls.length, callsBefore, 'deleting makes no Hydrus call');
        assert.deepEqual(fake.tagsOf(first.imageHash), ['legs']);
        assert.equal(fake.ratingOf(first.imageHash), 3);
        assert.equal((await db.get('SELECT COUNT(*) AS n FROM HydrusMedia WHERE mediaID = ?', [first.id])).n, 0);
        assert.equal((await db.get('SELECT COUNT(*) AS n FROM HydrusTags WHERE mediaID = ?', [first.id])).n, 0);

        const nextSync = await syncNow();
        assert.equal(nextSync.totals.checked, firstSync.totals.checked - 1);
        assert.equal(nextSync.totals.linked, 1);
        const syncCalls = fake.calls.slice(callsBefore);
        assert.ok(syncCalls.length > 0);
        assert.equal(JSON.stringify(syncCalls).includes(first.imageHash), false, 'the deleted hash is never sent to Hydrus');
        assert.deepEqual(fake.tagsOf(first.imageHash), ['legs']);
        assert.equal(fake.ratingOf(first.imageHash), 3);
    });
});

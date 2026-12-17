import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import request from 'supertest';
import sharp from 'sharp';
import { createTestApp, fixtureDirectories } from '../helpers';
import { FakeHydrus, HYDRUS_KEYS as K } from '../helpers/fakeHydrus';

const KEY = 'ab'.repeat(32);

/*
 * Spec 18's worked example (specs/18-hydrus-loaned-media, "Worked example: Discover"), end to end with the fake Hydrus.
 * Since specs/19-hydrus-mirror the rows come from a sync's mirror rather than from the search itself.
 */
describe('the spec\'s worked example: Discover', () => {
    let app, db, fake: FakeHydrus, importDir: string;

    beforeEach(async () => {
        fake = new FakeHydrus();
        importDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mimi-imports-'));
        ({ app, db } = await createTestApp({ hydrus: fake, sync: false, directories: [...fixtureDirectories, { name: 'imports', path: importDir }] }));
    });
    afterEach(async () => {
        await app.locals.hydrusSync.whenIdle();
        await db.close();
        fs.rmSync(importDir, { recursive: true, force: true });
    });

    it('searches, rates, saves, buys, copies, trashes, and syncs the ratings back', async () => {
        // the repository domain, where subscriptions put new downloads
        const hashes: string[] = [];
        for (let i = 0; i < 7; i++) {
            const bytes = await sharp({ create: { width: 30 + i, height: 20, channels: 3, background: { r: 30 * i, g: 100, b: 200 } } }).png().toBuffer();
            hashes.push(fake.addFileFromBytes(bytes, { mime: 'image/png', domains: [K.repository], tags: { [K.myTags]: ['landscape', `artist:${i % 2 ? 'a' : 'b'}`] } }));
        }
        await request(app).put('/hydrus').send({ accessKey: KEY, importDirectory: 'imports' }).expect(201);
        await request(app).post('/hydrus/sync').send({}).expect(202);
        await app.locals.hydrusSync.whenIdle();

        // 1. Discover asks for a random batch, with user data and rank scores
        const found = (await request(app).get(`/hydrus/files?domain=${K.repository}&sort=random&count=200&include=user,rank`).expect(200)).body;
        assert.equal(found.total, 7);
        assert.equal(found.items.length, 7);
        assert.ok(found.items.every(item => item.fileSource === 'hydrus' && item.tags.includes('landscape') && 'rankScore' in item));
        const byHash = new Map<string, any>(found.items.map(item => [item.imageHash, item]));
        const [rated, liked, savedA, savedB, savedC, ignoredA, ignoredB] = hashes.map(hash => byHash.get(hash));
        const passedOver = savedC; // saved, then copied: the one bought-or-copied choice that stays loaned

        // 2. images and previews load through Mimi
        await request(app).get(new URL(rated.imageURL).pathname).expect(200);
        await request(app).get(new URL(rated.previewURL).pathname).expect(200);

        // 3. rate, like, and save three to a list
        await request(app).patch('/user/media').send([{ mediaID: rated.id, rating: 4 }, { mediaID: liked.id, reaction: 'like' }]).expect(200);
        const list = (await request(app).post('/collection').send({ name: 'saved', media: [savedA.id, savedB.id, savedC.id] }).expect(201)).body;

        // 4. buy two of the saved files; copy the third into my files
        const bought = (await request(app).post('/hydrus/files/buy').send({ media: [savedA.id, savedB.id] }).expect(200)).body;
        assert.deepEqual(bought.results.map(item => item.status), ['bought', 'bought']);
        assert.deepEqual(fs.readdirSync(importDir).sort(), [`${savedA.imageHash}.png`, `${savedB.imageHash}.png`].sort());
        const copied = (await request(app).post('/hydrus/files/domains').send({ media: [savedC.id], add: [K.myFiles] }).expect(200)).body;
        assert.deepEqual(copied.results, [{ id: savedC.id, status: 'done' }]);
        const listNow = (await request(app).get(`/collection/${list.id}`).expect(200)).body.media;
        assert.deepEqual(listNow.map(item => [item.id, item.fileSource]), [[savedA.id, 'local'], [savedB.id, 'local'], [savedC.id, 'hydrus']]);

        // 5. trash the ignored ones: gone from Mimi, blacklisted, in Hydrus's trash
        const trashed = (await request(app).post('/hydrus/files/trash').send({ media: [ignoredA.id, ignoredB.id] }).expect(200)).body;
        assert.deepEqual(trashed.results.map(item => item.status), ['deleted', 'deleted']);
        assert.deepEqual(fake.domainsOf(ignoredA.imageHash), [K.trash]);
        await request(app).get(`/media/${ignoredA.id}`).expect(404);
        assert.equal((await request(app).get(`/media/${passedOver.id}`).expect(200)).body.fileSource, 'hydrus', 'passed over: still loaned');

        // 6. the next manual sync sends the new rating and reaction to Hydrus
        await request(app).post('/hydrus/sync').send({}).expect(202);
        await app.locals.hydrusSync.whenIdle();
        assert.equal(fake.ratingOf(rated.imageHash, K.score), 4);
        assert.equal(fake.ratingOf(liked.imageHash, K.favorites), true);

        // a later search skips the trashed files, even once they're restored in Hydrus
        fake.files.get(ignoredA.imageHash).domains = new Set([K.repository]);
        const later = (await request(app).get(`/hydrus/files?domain=${K.repository}`).expect(200)).body;
        assert.equal(later.missing, 1);
        assert.ok(!later.items.some(item => item.imageHash === ignoredA.imageHash));
        // the five kept files: the bought ones are local now, the rest still loaned
        assert.equal(later.items.length, 5);
        assert.equal(later.items.filter(item => item.fileSource === 'local').length, 2);
    });
});

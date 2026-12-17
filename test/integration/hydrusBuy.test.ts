import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import request from 'supertest';
import { createTestApp, FIXTURES_PATH, fixtureDirectories, TEST_ORIGIN, syncHydrus } from '../helpers';
import { FakeHydrus, HYDRUS_KEYS as K } from '../helpers/fakeHydrus';
import { startup } from '../../service/startupService';

const KEY = 'ab'.repeat(32);
const fixture = (name: string): Buffer => fs.readFileSync(path.join(FIXTURES_PATH, name));

/* POST /hydrus/files/buy and importDirectory (specs/18-hydrus-loaned-media, "Buying"). */
describe('buying loaned media', () => {
    let app, db, fake: FakeHydrus, importDir: string, directories, triggers: number;

    beforeEach(async () => {
        fake = new FakeHydrus();
        importDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mimi-imports-'));
        directories = [...fixtureDirectories, { name: 'imports', path: importDir }];
        triggers = 0;
        const fakeJob = { trigger: () => { triggers++; }, status: () => ({ state: 'idle', done: 0, total: 0 }), whenIdle: async () => {} };
        // no startup sync: the fixture images serve as Hydrus's files here, and must not be local media too
        ({ app, db } = await createTestApp({ hydrus: fake, sync: false, directories, perceptualHashing: () => fakeJob as any }));
        await request(app).put('/hydrus').send({ accessKey: KEY, importDirectory: 'imports' }).expect(201);
    });
    afterEach(async () => {
        await app.locals.hydrusSync.whenIdle();
        await db.close();
        fs.rmSync(importDir, { recursive: true, force: true });
    });

    /* Adds files to the fake, makes their loaned rows with a sync and finds them with a search. Returns the nodes, in the order given. */
    const loan = async (...files: { bytes: Buffer, mime: string, tags?: string[] }[]): Promise<any[]> => {
        const hashes = files.map(({ bytes, mime, tags = [] }) => fake.addFileFromBytes(bytes, { mime, tags: { [K.myTags]: tags } }));
        await syncHydrus(app);
        const res = await request(app).get('/hydrus/files').expect(200);
        return hashes.map(hash => res.body.items.find(item => item.imageHash === hash));
    };
    const buy = (media: unknown) => request(app).post('/hydrus/files/buy').send({ media });
    const filesInImports = () => fs.readdirSync(importDir).sort();

    it('writes the file as <hash>.<extension> and mounts the same row, keeping its data', async () => {
        const [node] = await loan({ bytes: fixture('checker-b.jpg'), mime: 'image/jpeg', tags: ['cat'] });
        await request(app).patch('/user/media').send([{ mediaID: node.id, rating: 4 }]).expect(200);
        const collection = (await request(app).post('/collection').send({ name: 'keep', media: [node.id] }).expect(201)).body;

        const res = await buy([node.id]).expect(200);
        assert.deepEqual(res.body, { results: [{ id: node.id, status: 'bought' }] });
        assert.deepEqual(filesInImports(), [`${node.imageHash}.jpg`]);
        assert.deepEqual(fs.readFileSync(path.join(importDir, `${node.imageHash}.jpg`)), fixture('checker-b.jpg'));
        assert.equal(triggers, 1, 'the perceptual hash job is started');

        const detail = (await request(app).get(`/media/${node.id}?include=user`).expect(200)).body;
        assert.equal(detail.fileSource, 'local');
        assert.equal(detail.isMounted, true);
        assert.equal(detail.imageURL, `${TEST_ORIGIN}/imports/${node.imageHash}.jpg`);
        assert.deepEqual(detail.tags, ['cat']);
        assert.equal(detail.user.rating, 4);
        assert.deepEqual((await request(app).get(`/collection/${collection.id}`).expect(200)).body.media.map(item => item.id), [node.id]);
        await request(app).get(`/imports/${node.imageHash}.jpg`).expect(200);
        assert.ok((await request(app).get('/media').expect(200)).body.items.some(item => item.id === node.id));
        assert.ok(await db.get('SELECT 1 FROM HydrusFiles WHERE mediaID = ?', [node.id]), 'HydrusFiles stays');
        assert.equal((await db.get('SELECT type FROM Media WHERE id = ?', [node.id])).type, 'Local',
            'a bought row is kept by the mirror (specs/19-hydrus-mirror)');
    });

    it('reports already local and not loaned, and one failure doesn\'t stop the rest', async () => {
        const [good, mismatched, gone] = await loan(
            { bytes: fixture('checker-b.jpg'), mime: 'image/jpeg' },
            { bytes: fixture('scene-a.png'), mime: 'image/png' },
            { bytes: fixture('Roxanne.webp'), mime: 'image/webp' },
        );
        // Hydrus sends different bytes for one, and has lost track of another since the search
        fake.files.get(mismatched.imageHash).bytes = fixture('scene-a-small.png');
        await db.run('UPDATE HydrusFiles SET inHydrus = 0 WHERE mediaID = ?', [gone.id]);
        await buy([good.id]).expect(200);

        const res = await buy([good.id, mismatched.id, gone.id, 999999]).expect(200);
        const byID = new Map(res.body.results.map(item => [item.id, item]));
        assert.equal((byID.get(good.id) as any).status, 'already local');
        assert.equal((byID.get(mismatched.id) as any).status, 'failed');
        assert.match((byID.get(mismatched.id) as any).reason, /hash/);
        assert.equal((byID.get(gone.id) as any).status, 'not loaned');
        assert.equal((byID.get(999999) as any).status, 'not loaned');
        assert.deepEqual(filesInImports(), [`${good.imageHash}.jpg`], 'nothing left from the failure');
    });

    it('leaves nothing behind when a download fails partway', async () => {
        const [node] = await loan({ bytes: fixture('checker-b.jpg'), mime: 'image/jpeg' });
        const client = fake.client();
        app.locals.hydrusClientFactory = () => ({
            ...client,
            getFile: async () => new Response(new ReadableStream({
                start(controller) {
                    controller.enqueue(new Uint8Array([1, 2, 3]));
                    setTimeout(() => controller.error(new Error('connection reset')), 10);
                },
            }), { status: 200 }),
        });
        const res = await buy([node.id]).expect(200);
        assert.equal(res.body.results[0].status, 'failed');
        assert.match(res.body.results[0].reason, /download/);
        assert.deepEqual(filesInImports(), []);
        assert.equal(triggers, 0);
    });

    it('fails an item deleted while it downloads, and leaves no file', async () => {
        const [node] = await loan({ bytes: fixture('checker-b.jpg'), mime: 'image/jpeg' });
        const release = fake.blockNext('getFile');
        const pending = buy([node.id]).then(res => res);
        while (fake.callsTo('getFile').length === 0) {
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        await request(app).delete(`/media/${node.id}`).expect(204);
        release();
        const res = await pending;
        assert.equal(res.body.results[0].status, 'failed');
        assert.match(res.body.results[0].reason, /deleted/);
        assert.deepEqual(filesInImports(), []);
    });

    it('needs a usable import directory, and at most 100 IDs', async () => {
        const [node] = await loan({ bytes: fixture('checker-b.jpg'), mime: 'image/jpeg' });
        await buy([]).expect(400);
        await buy(Array.from({ length: 101 }, (_, i) => i + 1)).expect(400);
        await request(app).post('/hydrus/files/buy').send({ media: [node.id], extra: 1 }).expect(400);

        await request(app).put('/hydrus').send({ importDirectory: 'nope' }).expect(400);
        await request(app).put('/hydrus').send({ importDirectory: 5 }).expect(400);
        await request(app).put('/hydrus').send({ importDirectory: null }).expect(200);
        assert.equal((await request(app).get('/hydrus').expect(200)).body.importDirectory, null);
        await buy([node.id]).expect(400);

        // the directory left directories.json since it was set
        await request(app).put('/hydrus').send({ importDirectory: 'imports' }).expect(200);
        app.locals.directories = fixtureDirectories;
        await buy([node.id]).expect(400);
        assert.deepEqual(filesInImports(), []);
    });

    it('answers 404 with no connection', async () => {
        await request(app).delete('/hydrus').expect(204);
        await buy([1]).expect(404);
    });

    it('leaves startup sync nothing to change', async () => {
        const [node] = await loan({ bytes: fixture('checker-b.jpg'), mime: 'image/jpeg' });
        await buy([node.id]).expect(200);
        const before = await db.get('SELECT * FROM Local WHERE mediaID = ?', [node.id]);
        await startup(db, directories);
        const after = await db.get('SELECT * FROM Local WHERE mediaID = ?', [node.id]);
        assert.deepEqual(after, before);
        assert.equal((await db.get('SELECT isMounted FROM Media WHERE id = ?', [node.id])).isMounted, 1);
    });
});

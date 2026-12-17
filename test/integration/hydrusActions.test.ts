import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import request from 'supertest';
import sharp from 'sharp';
import { createTestApp, createMultiUserApp, bearer, syncHydrus } from '../helpers';
import { FakeHydrus, HYDRUS_KEYS as K } from '../helpers/fakeHydrus';
import { HydrusRequestError } from '../../service/hydrusClient';

const KEY = 'ab'.repeat(32);
const h = (n: number): string => n.toString(16).padStart(64, '0');

/* POST /hydrus/files/domains and /hydrus/files/trash (specs/18-hydrus-loaned-media, "Hydrus file actions"). */
describe('Hydrus file actions', () => {
    describe('in single-user mode', () => {
        let app, db, thumbnails, fake: FakeHydrus;

        beforeEach(async () => {
            fake = new FakeHydrus();
            ({ app, db, thumbnails } = await createTestApp({ hydrus: fake }));
            await request(app).put('/hydrus').send({ accessKey: KEY }).expect(201);
        });
        afterEach(async () => {
            await app.locals.hydrusSync.whenIdle();
            await db.close();
        });

        /* Adds files to the fake, makes their rows with a sync (specs/19-hydrus-mirror) and finds them with a search. Returns the node of each hash, in order. */
        const loan = async (...files: { hash: string, domains?: string[] }[]): Promise<any[]> => {
            files.forEach(({ hash, domains }) => fake.addFile(hash, { domains }));
            await syncHydrus(app);
            const res = await request(app).get('/hydrus/files?count=500').expect(200);
            return files.map(({ hash }) => res.body.items.find(item => item.imageHash === hash));
        };
        const domains = (body: object) => request(app).post('/hydrus/files/domains').send(body);
        const trash = (body: object) => request(app).post('/hydrus/files/trash').send(body);
        const statuses = (res) => Object.fromEntries(res.body.results.map(item => [item.id, item.status]));

        it('copies into a domain, takes out of one, and moves between them', async () => {
            const [a, b] = await loan({ hash: h(1), domains: [K.repository] }, { hash: h(2), domains: [K.repository] });
            let res = await domains({ media: [a.id], add: [K.myFiles] }).expect(200);
            assert.deepEqual(res.body.results, [{ id: a.id, status: 'done' }]);
            assert.deepEqual(fake.domainsOf(h(1)), [K.myFiles, K.repository].sort());

            res = await domains({ media: [a.id], remove: [K.repository] }).expect(200);
            assert.deepEqual(statuses(res), { [a.id]: 'done' });
            assert.deepEqual(fake.domainsOf(h(1)), [K.myFiles]);

            res = await domains({ media: [b.id], add: [K.myFiles], remove: [K.repository] }).expect(200);
            assert.deepEqual(statuses(res), { [b.id]: 'done' });
            assert.deepEqual(fake.domainsOf(h(2)), [K.myFiles], 'moved, never through the trash');
            assert.ok(!fake.domainsOf(h(2)).includes(K.trash));
        });

        it('refuses a removal from the last domain as use trash, and goes ahead with the rest', async () => {
            const [only, two] = await loan({ hash: h(1), domains: [K.repository] }, { hash: h(2), domains: [K.repository, K.myFiles] });
            const res = await domains({ media: [only.id, two.id], remove: [K.repository] }).expect(200);
            assert.deepEqual(statuses(res), { [only.id]: 'use trash', [two.id]: 'done' });
            assert.deepEqual(fake.domainsOf(h(1)), [K.repository], 'untouched');
            assert.deepEqual(fake.domainsOf(h(2)), [K.myFiles]);
        });

        it('reports files Hydrus doesn\'t have, and keeps HydrusFiles current', async () => {
            const [a, gone] = await loan({ hash: h(1), domains: [K.repository] }, { hash: h(2), domains: [K.repository] });
            const [local] = (await request(app).get('/media').expect(200)).body.items;
            fake.files.get(h(2)).domains = new Set([K.trash]); // trashed in Hydrus itself
            const res = await domains({ media: [a.id, gone.id, local.id, 999999], add: [K.myFiles] }).expect(200);
            assert.deepEqual(statuses(res), { [a.id]: 'done', [gone.id]: 'not in Hydrus', [local.id]: 'not in Hydrus', 999999: 'not in Hydrus' });
            assert.equal((await db.get('SELECT inHydrus FROM HydrusFiles WHERE mediaID = ?', [gone.id])).inHydrus, 0);
            assert.equal((await request(app).get(`/media/${gone.id}`).expect(200)).body.fileSource, null);
        });

        it('works on a local row Hydrus has too', async () => {
            const [local] = (await request(app).get('/media').expect(200)).body.items;
            await loan({ hash: local.imageHash, domains: [K.repository] });
            const res = await domains({ media: [local.id], add: [K.myFiles] }).expect(200);
            assert.deepEqual(statuses(res), { [local.id]: 'done' });
            assert.ok(fake.domainsOf(local.imageHash).includes(K.myFiles));
        });

        it('marks the files of a failed Hydrus call as failed, and never removes a file whose copy failed', async () => {
            const [a] = await loan({ hash: h(1), domains: [K.repository] });
            fake.failNext('migrateFiles', new HydrusRequestError(500, 'disk full'));
            const res = await domains({ media: [a.id], add: [K.myFiles], remove: [K.repository] }).expect(200);
            assert.equal(res.body.results[0].status, 'failed');
            assert.match(res.body.results[0].reason, /disk full/);
            assert.deepEqual(fake.domainsOf(h(1)), [K.repository]);
            assert.equal(fake.callsTo('deleteFiles').length, 0);
        });

        it('checks its body', async () => {
            const [a] = await loan({ hash: h(1), domains: [K.repository] });
            for (const body of [{ media: [a.id] }, { media: [a.id], add: [] }, { media: [a.id], add: [K.trash] },
                { media: [a.id], add: [K.myTags] }, { media: [a.id], add: 'x' }, { media: [a.id], add: [K.myFiles], remove: [K.myFiles] },
                { media: [], add: [K.myFiles] }, { media: [a.id], add: [K.myFiles], extra: 1 },
                { media: Array.from({ length: 501 }, (_, i) => i + 1), add: [K.myFiles] }]) {
                await domains(body).expect(400);
            }
            assert.equal(fake.callsTo('migrateFiles').length + fake.callsTo('deleteFiles').length, 0);
        });

        it('trash sends loaned files to Hydrus\'s trash and deletes them in Mimi, blacklisted', async () => {
            // an image that isn't one of the fixtures, which are local files in this app
            const bytes = await sharp({ create: { width: 40, height: 30, channels: 3, background: '#3a6' } }).jpeg().toBuffer();
            const hash = fake.addFileFromBytes(bytes, { mime: 'image/jpeg', domains: [K.repository, K.myFiles] });
            const [b] = await loan({ hash: h(2), domains: [K.repository] });
            const node = (await request(app).get('/hydrus/files').expect(200)).body.items.find(item => item.imageHash === hash);
            await request(app).get(`/thumbnails/${hash.slice(0, 2)}/${hash}-900.webp`).expect(200);

            const res = await trash({ media: [node.id, b.id] }).expect(200);
            assert.deepEqual(statuses(res), { [node.id]: 'deleted', [b.id]: 'deleted' });
            assert.deepEqual(fake.domainsOf(hash), [K.trash]);
            assert.equal(fake.files.get(hash).deleteReason, 'Trashed from Mimi');
            assert.equal(fake.callsTo('deleteFiles')[0].args[1], K.combinedLocal);
            await request(app).get(`/media/${node.id}`).expect(404);
            assert.ok(!fs.existsSync(thumbnails.pathFor(hash, 900)));
            const deleted = (await request(app).get('/media/deleted').expect(200)).body.map(entry => entry.imageHash);
            assert.ok(deleted.includes(hash) && deleted.includes(h(2)));
            assert.ok(fake.files.has(hash), 'nothing is deleted permanently in Hydrus');
        });

        it('trash never touches a local row, and deletes only what Hydrus trashed', async () => {
            const [local] = (await request(app).get('/media').expect(200)).body.items;
            const [kept, trashed, gone] = await loan({ hash: local.imageHash }, { hash: h(1) }, { hash: h(2) }).then(async nodes => {
                await loan({ hash: h(3) });
                const all = (await request(app).get('/hydrus/files').expect(200)).body.items;
                return [nodes[1], nodes[2], all.find(item => item.imageHash === h(3))];
            });
            await db.run('UPDATE HydrusFiles SET inHydrus = 0 WHERE mediaID = ?', [gone.id]);
            // Hydrus leaves one of them where it is
            const client = fake.client();
            app.locals.hydrusClientFactory = () => ({
                ...client,
                deleteFiles: (hashes, key, reason) => client.deleteFiles(hashes.filter(hash => hash !== h(1)), key, reason),
            });

            const res = await trash({ media: [local.id, kept.id, trashed.id, gone.id], reason: 'not for me' }).expect(200);
            assert.deepEqual(statuses(res), { [local.id]: 'local', [kept.id]: 'failed', [trashed.id]: 'deleted', [gone.id]: 'not loaned' });
            assert.match(res.body.results[1].reason, /still has/);
            assert.ok(!(fake.callsTo('deleteFiles')[0].args[0] as string[]).includes(local.imageHash), 'a local file is never sent to the trash');
            assert.equal(fake.files.get(h(2)).deleteReason, 'not for me');
            await request(app).get(`/media/${local.id}`).expect(200);
            await request(app).get(`/media/${kept.id}`).expect(200);
            assert.ok(fs.existsSync(local.source), 'files on disk are untouched');
        });

        it('trash deletes nothing when Hydrus fails', async () => {
            const [a] = await loan({ hash: h(1) });
            fake.failNext('deleteFiles', new HydrusRequestError(500, 'busy'));
            const res = await trash({ media: [a.id] }).expect(200);
            assert.equal(res.body.results[0].status, 'failed');
            await request(app).get(`/media/${a.id}`).expect(200);
            assert.deepEqual((await request(app).get('/media/deleted').expect(200)).body, []);
        });

        it('trash checks its body', async () => {
            const [a] = await loan({ hash: h(1) });
            for (const body of [{}, { media: [] }, { media: [a.id], reason: '' }, { media: [a.id], reason: 5 },
                { media: [a.id], reason: 'x'.repeat(501) }, { media: [a.id], extra: true }]) {
                await trash(body).expect(400);
            }
            assert.equal(fake.callsTo('deleteFiles').length, 0);
        });

        it('needs the import and delete permission, and a connection', async () => {
            const [a] = await loan({ hash: h(1), domains: [K.repository] });
            fake.permissions = [2, 3, 9];
            await domains({ media: [a.id], add: [K.myFiles] }).expect(400, /import and delete files/);
            await trash({ media: [a.id] }).expect(400, /import and delete files/);
            await request(app).delete('/hydrus').expect(204);
            await domains({ media: [a.id], add: [K.myFiles] }).expect(404);
            await trash({ media: [a.id] }).expect(404);
        });
    });

    describe('in multi-user mode', () => {
        it('lets only the linked user act, while anyone can search and buy', async () => {
            const fake = new FakeHydrus();
            const { app, db, tokens } = await createMultiUserApp({ hydrus: fake });
            try {
                const [linked, other] = Object.keys(tokens);
                const as = (name: string) => ({ Authorization: bearer(tokens[name]) });
                await request(app).put('/hydrus').set(as(linked)).send({ accessKey: KEY }).expect(201);
                fake.addFile(h(1), { domains: [K.repository] });
                await syncHydrus(app, as(linked));
                const [node] = (await request(app).get('/hydrus/files').set(as(other)).expect(200)).body.items;
                await request(app).post('/hydrus/files/buy').set(as(other)).send({ media: [node.id] }).expect(400, /importDirectory/);
                await request(app).post('/hydrus/files/domains').set(as(other)).send({ media: [node.id], add: [K.myFiles] }).expect(403);
                await request(app).post('/hydrus/files/trash').set(as(other)).send({ media: [node.id] }).expect(403);
                await request(app).post('/hydrus/files/domains').send({ media: [node.id], add: [K.myFiles] }).expect(401);
                await request(app).post('/hydrus/files/domains').set(as(linked)).send({ media: [node.id], add: [K.myFiles] }).expect(200);
                assert.equal(fake.callsTo('migrateFiles').length, 1);
            } finally {
                await app.locals.hydrusSync.whenIdle();
                await db.close();
            }
        });
    });
});

import assert from 'node:assert/strict';
import {
    upsertHydrusFiles, recordHydrusFiles, getHydrusFileDomains, getHydrusFilesForMedia, getHydrusFileByHash,
} from '../../repository/hydrusFiles';
import { getMediaByHashes, insertHydrusMedia, getMediaById } from '../../repository/media';
import { getBlacklistedHashes, insertDeletedMedia } from '../../repository/deletedMedia';
import { purgeMediaRows, deleteMedia } from '../../service/mediaDeletionService';
import { startup } from '../../service/startupService';
import { withTransaction } from '../../util/transaction';
import { createTestDb, insertTestMedia, insertLoanedTestMedia, fixtureDirectories } from '../helpers';

const hash = (c: string) => c.repeat(64);

describe('HydrusFiles repository', () => {
    let db;
    beforeEach(async () => { db = await createTestDb(); });
    afterEach(async () => { await db.close(); });

    it('upserts and reads back rows', async () => {
        const [a, b] = await insertTestMedia(db, 2);
        await upsertHydrusFiles(db, [
            { mediaID: a, extension: 'jpg', isVideo: false, width: 10, height: 20, size: 300, inHydrus: true, seenAt: 1 },
            { mediaID: b, extension: 'mp4', isVideo: true, width: null, height: null, size: 900, inHydrus: true, seenAt: 1, importedAt: 5 },
        ]);
        await upsertHydrusFiles(db, [{ mediaID: a, extension: 'png', isVideo: false, width: 11, height: 21, size: 301, inHydrus: true, seenAt: 2 }]);
        const rows = await getHydrusFilesForMedia(db, [a, b, 999]);
        assert.equal(rows.size, 2);
        assert.deepEqual(rows.get(a), { mediaID: a, extension: 'png', isVideo: false, width: 11, height: 21, size: 301, inHydrus: true, seenAt: 2, importedAt: null });
        assert.equal(rows.get(b).isVideo, true);
        assert.equal(rows.get(b).importedAt, 5);
    });

    describe('recordHydrusFiles (specs/19-hydrus-mirror)', () => {
        const jpg = { extension: 'jpg', isVideo: false, width: 1, height: 2, size: 3 };
        const sighting = (mediaID: number, over = {}) => ({ mediaID, facts: jpg, inHydrus: true, domains: ['d1'], importedAt: 7000, seenAt: 9, ...over });

        it('makes a row for any file Hydrus has, local rows included, with its domains and import time', async () => {
            const [local] = await insertTestMedia(db, 1);
            await recordHydrusFiles(db, [sighting(local, { domains: ['d2', 'd1'] })]);
            const row = (await getHydrusFilesForMedia(db, [local])).get(local);
            assert.deepEqual(row, { mediaID: local, ...jpg, inHydrus: true, seenAt: 9, importedAt: 7000 });
            assert.deepEqual((await getHydrusFileDomains(db, [local])).get(local), ['d1', 'd2']);
        });

        it('replaces the domains on the next read', async () => {
            const [id] = await insertTestMedia(db, 1);
            await recordHydrusFiles(db, [sighting(id, { domains: ['d1', 'd2'] })]);
            await recordHydrusFiles(db, [sighting(id, { domains: ['d3'], seenAt: 10 })]);
            assert.deepEqual((await getHydrusFileDomains(db, [id])).get(id), ['d3']);
        });

        it('a file that left Hydrus keeps its row and facts, as not in Hydrus, with no domains', async () => {
            const [id] = await insertTestMedia(db, 1);
            await recordHydrusFiles(db, [sighting(id)]);
            await recordHydrusFiles(db, [sighting(id, { facts: null, inHydrus: false, domains: [], importedAt: null, seenAt: 11 })]);
            const row = (await getHydrusFilesForMedia(db, [id])).get(id);
            assert.equal(row.inHydrus, false);
            assert.equal(row.extension, 'jpg');
            assert.equal(row.seenAt, 11);
            assert.equal(row.importedAt, 7000, 'the import time is kept');
            assert.equal((await getHydrusFileDomains(db, [id])).has(id), false);
        });

        it('makes no row for a file Hydrus does not have, or cannot describe', async () => {
            const [gone, odd] = await insertTestMedia(db, 2);
            await recordHydrusFiles(db, [
                sighting(gone, { facts: null, inHydrus: false, domains: [] }),
                sighting(odd, { facts: null }),
            ]);
            assert.equal((await getHydrusFilesForMedia(db, [gone, odd])).size, 0);
            assert.equal((await getHydrusFileDomains(db, [gone, odd])).size, 0, 'no domains without a HydrusFiles row');
        });

        it('updates the facts of a row Hydrus can still describe but no longer has in a local domain', async () => {
            const [id] = await insertTestMedia(db, 1);
            await recordHydrusFiles(db, [sighting(id)]);
            await recordHydrusFiles(db, [sighting(id, { facts: { ...jpg, extension: 'png' }, inHydrus: false, domains: [] })]);
            const row = (await getHydrusFilesForMedia(db, [id])).get(id);
            assert.equal(row.extension, 'png');
            assert.equal(row.inHydrus, false);
        });
    });

    it('finds a row by hash, with whether the media is mounted', async () => {
        const [loaned] = await insertLoanedTestMedia(db, 1, { extension: 'jpg' });
        const found = await getHydrusFileByHash(db, loaned.hash);
        assert.equal(found.mediaID, loaned.id);
        assert.equal(found.extension, 'jpg');
        assert.equal(found.isMounted, false);
        assert.equal(await getHydrusFileByHash(db, hash('f')), undefined);
    });

    it('makes loaned Media rows and looks rows up by hash', async () => {
        const id = await insertHydrusMedia(db, hash('a'));
        const row = await db.get('SELECT type, isMounted, sourceID FROM Media WHERE id = ?', [id]);
        assert.deepEqual({ ...row }, { type: 'Hydrus', isMounted: 0, sourceID: null });
        await assert.rejects(insertHydrusMedia(db, hash('a')), /UNIQUE/);
        const found = await getMediaByHashes(db, [hash('a'), hash('b')]);
        assert.deepEqual([...found.entries()], [[hash('a'), { id, isMounted: false }]]);
    });

    it('finds the blacklisted ones of a list of hashes', async () => {
        await insertDeletedMedia(db, [{ imageHash: hash('a'), deletedAt: 1, name: null, extension: null, tags: '[]' }]);
        assert.deepEqual([...await getBlacklistedHashes(db, [hash('a'), hash('b'), hash('a')])], [hash('a')]);
        assert.equal((await getBlacklistedHashes(db, [])).size, 0);
    });

    it('purgeMediaRows removes the HydrusFiles and domain rows and leaves foreign keys clean', async () => {
        const [loaned, other] = await insertLoanedTestMedia(db, 2);
        await db.run(`INSERT INTO HydrusFileDomains (mediaID, serviceKey) VALUES (?, 'd1'), (?, 'd1')`, [loaned.id, other.id]);
        await withTransaction(db, () => purgeMediaRows(db, [loaned.id]));
        assert.equal((await getHydrusFilesForMedia(db, [loaned.id, other.id])).size, 1);
        assert.deepEqual([...(await getHydrusFileDomains(db, [loaned.id, other.id])).keys()], [other.id]);
        assert.equal(await getMediaById(db, loaned.id), undefined);
        assert.deepEqual(await db.all('PRAGMA foreign_key_check'), []);
    });

    it('deleting a loaned row removes its HydrusFiles row', async () => {
        const [loaned] = await insertLoanedTestMedia(db, 1);
        await deleteMedia(db, null, [loaned.id]);
        assert.equal((await getHydrusFilesForMedia(db, [loaned.id])).size, 0);
        assert.deepEqual(await db.all('PRAGMA foreign_key_check'), []);
    });

    it('startup leaves a loaned row unmounted, with its HydrusFiles row', async () => {
        await startup(db, fixtureDirectories);
        const [loaned] = await insertLoanedTestMedia(db, 1);
        await startup(db, fixtureDirectories);
        const row = await db.get('SELECT isMounted, sourceID FROM Media WHERE id = ?', [loaned.id]);
        assert.equal(row.isMounted, 0);
        assert.equal(row.sourceID, null);
        assert.equal((await getHydrusFilesForMedia(db, [loaned.id])).get(loaned.id).inHydrus, true);
    });
});

import assert from 'node:assert/strict';
import {
    upsertHydrusFiles, refreshHydrusFiles, getHydrusFilesForMedia, getHydrusFileByHash,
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

    it('upserts, reads back and refreshes rows', async () => {
        const [a, b] = await insertTestMedia(db, 2);
        await upsertHydrusFiles(db, [
            { mediaID: a, extension: 'jpg', isVideo: false, width: 10, height: 20, size: 300, inHydrus: true, seenAt: 1 },
            { mediaID: b, extension: 'mp4', isVideo: true, width: null, height: null, size: 900, inHydrus: true, seenAt: 1 },
        ]);
        await upsertHydrusFiles(db, [{ mediaID: a, extension: 'png', isVideo: false, width: 11, height: 21, size: 301, inHydrus: true, seenAt: 2 }]);
        let rows = await getHydrusFilesForMedia(db, [a, b, 999]);
        assert.equal(rows.size, 2);
        assert.deepEqual(rows.get(a), { mediaID: a, extension: 'png', isVideo: false, width: 11, height: 21, size: 301, inHydrus: true, seenAt: 2 });
        assert.equal(rows.get(b).isVideo, true);

        const [c] = await insertTestMedia(db, 1);
        await refreshHydrusFiles(db, [
            { mediaID: a, facts: null, inHydrus: false, seenAt: 3 },
            { mediaID: b, facts: { extension: 'webm', isVideo: true, width: 5, height: 6, size: 7 }, inHydrus: true, seenAt: 3 },
            { mediaID: c, facts: { extension: 'jpg', isVideo: false, width: 1, height: 1, size: 1 }, inHydrus: true, seenAt: 3 },
        ]);
        rows = await getHydrusFilesForMedia(db, [a, b, c]);
        assert.deepEqual(rows.get(a), { mediaID: a, extension: 'png', isVideo: false, width: 11, height: 21, size: 301, inHydrus: false, seenAt: 3 });
        assert.deepEqual(rows.get(b), { mediaID: b, extension: 'webm', isVideo: true, width: 5, height: 6, size: 7, inHydrus: true, seenAt: 3 });
        assert.equal(rows.has(c), false, 'refresh never makes a row');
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

    it('purgeMediaRows removes the HydrusFiles row and leaves foreign keys clean', async () => {
        const [loaned, other] = await insertLoanedTestMedia(db, 2);
        await withTransaction(db, () => purgeMediaRows(db, [loaned.id]));
        assert.equal((await getHydrusFilesForMedia(db, [loaned.id, other.id])).size, 1);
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

import * as assert from 'node:assert/strict';
import { pickDefaultName, parseTags, selectThumbnails } from '../../service/collectionService';

/* Asserts the call throws an http-errors 400 (not a plain Error). */
const rejects400 = (fn: () => unknown, label: string) => {
    assert.throws(fn, (err: any) => err.status === 400 && typeof err.message === 'string', label);
};

describe('pickDefaultName', () => {
    it('starts at "Collection 1" when there are no names', () => {
        assert.equal(pickDefaultName([]), 'Collection 1');
    });

    it('goes on to the next number', () => {
        assert.equal(pickDefaultName(['Collection 1']), 'Collection 2');
        assert.equal(pickDefaultName(['Collection 1', 'Collection 2']), 'Collection 3');
    });

    it('fills the lowest gap', () => {
        assert.equal(pickDefaultName(['Collection 1', 'Collection 3']), 'Collection 2');
        assert.equal(pickDefaultName(['Collection 2', 'Collection 3']), 'Collection 1');
    });

    it('ignores case', () => {
        assert.equal(pickDefaultName(['collection 1']), 'Collection 2');
        assert.equal(pickDefaultName(['COLLECTION 1', 'cOlLeCtIoN 2']), 'Collection 3');
    });

    it('ignores names that aren\'t of the form', () => {
        assert.equal(pickDefaultName(['Scenes', 'Collection', 'Collection 01', 'My Collection 1']), 'Collection 1');
    });
});

describe('parseTags', () => {
    it('returns [] for an empty array', () => {
        assert.deepEqual(parseTags([]), []);
    });

    it('trims each tag and drops the empty ones', () => {
        assert.deepEqual(parseTags(['  claude ', '', '   ', 'scenes\t']), ['claude', 'scenes']);
    });

    it('removes duplicates ignoring case, keeping the first spelling and the input order', () => {
        assert.deepEqual(parseTags(['Scenes', 'claude', 'SCENES', 'Claude', 'other', 'scenes ']), ['Scenes', 'claude', 'other']);
    });

    it('allows commas, spaces and non-ASCII characters', () => {
        assert.deepEqual(parseTags(['a, b', 'series:genshin impact', '(¬‿¬)']), ['a, b', 'series:genshin impact', '(¬‿¬)']);
    });

    it('accepts a tag of exactly 64 code points, and counts an emoji as one', () => {
        assert.deepEqual(parseTags(['x'.repeat(64)]), ['x'.repeat(64)]);
        assert.deepEqual(parseTags(['😀'.repeat(64)]), ['😀'.repeat(64)]);
    });

    it('accepts exactly 20 tags', () => {
        const tags = Array.from({ length: 20 }, (_, i) => `tag${i}`);
        assert.deepEqual(parseTags(tags), tags);
    });

    it('answers 400 for something that isn\'t an array', () => {
        for (const value of [undefined, null, 'claude', 5, true, { 0: 'a' }]) {
            rejects400(() => parseTags(value), String(value));
        }
    });

    it('answers 400 for an item that isn\'t a string', () => {
        for (const item of [1, null, undefined, true, ['a'], { a: 1 }]) {
            rejects400(() => parseTags(['ok', item]), String(item));
        }
    });

    it('answers 400 for a tag over 64 characters', () => {
        rejects400(() => parseTags(['x'.repeat(65)]), 'ascii');
        rejects400(() => parseTags(['😀'.repeat(65)]), 'emoji');
    });

    it('answers 400 for a control character', () => {
        for (const tag of ['a\u0000b', 'a\nb', 'a\tb', 'a\u007fb']) {
            rejects400(() => parseTags([tag]), JSON.stringify(tag));
        }
    });

    it('answers 400 for more than 20 tags, counted after dropping duplicates and empty ones', () => {
        const tags = Array.from({ length: 21 }, (_, i) => `tag${i}`);
        rejects400(() => parseTags(tags), '21 tags');
        assert.equal(parseTags([...tags.slice(0, 20), 'TAG0', '', '  ']).length, 20);
    });
});

describe('selectThumbnails', () => {
    const THUMB = 'http://x/thumbnails';
    /* A node with a real thumbnail. */
    const node = (id: number) => ({ id, imageURL: `http://x/fixtures/${id}.png`, previewURL: `${THUMB}/${id}.webp` });
    /* A GIF or video: its preview is the file itself. */
    const noThumb = (id: number) => ({ id, imageURL: `http://x/fixtures/${id}.gif`, previewURL: `http://x/fixtures/${id}.gif` });
    /* Unmounted: no URLs at all. */
    const unmounted = (id: number) => ({ id, imageURL: null, previewURL: null });
    const url = (id: number) => `${THUMB}/${id}.webp`;
    /* A random() that always picks the first remaining item. */
    const first = () => 0;
    /* A random() that always picks the last remaining item. */
    const last = () => 0.999999;

    it('returns [] with no cover and no media', () => {
        assert.deepEqual(selectThumbnails(null, []), []);
    });

    it('puts the cover first', () => {
        const media = [node(1), node(2), node(3), node(4)];
        assert.equal(selectThumbnails(node(3), media, first)[0], url(3));
        assert.equal(selectThumbnails(node(3), media, last)[0], url(3));
    });

    it('returns at most 3', () => {
        const media = [1, 2, 3, 4, 5, 6].map(node);
        assert.equal(selectThumbnails(null, media).length, 3);
        assert.equal(selectThumbnails(node(1), media).length, 3);
    });

    it('returns fewer when fewer have a thumbnail', () => {
        assert.deepEqual(selectThumbnails(null, [node(1), node(2)], first), [url(1), url(2)]);
        assert.deepEqual(selectThumbnails(node(1), [node(1)], first), [url(1)]);
    });

    it('never repeats a URL, for any random sequence', () => {
        const media = [1, 2, 3, 4, 5, 6, 7].map(node);
        for (let seed = 0; seed < 50; seed++) {
            let state = seed + 1;
            const random = () => { state = (state * 16807) % 2147483647; return (state - 1) / 2147483646; };
            const urls = selectThumbnails(node(4), media, random);
            assert.equal(new Set(urls).size, urls.length);
            assert.equal(urls[0], url(4));
        }
    });

    it('skips GIFs, videos and unmounted media', () => {
        const media = [noThumb(1), unmounted(2), node(3), noThumb(4), node(5)];
        assert.deepEqual(selectThumbnails(null, media, first), [url(3), url(5)]);
    });

    it('leaves the cover out of the pool, so it appears once', () => {
        const media = [node(1), node(2), node(3)];
        assert.deepEqual(selectThumbnails(node(1), media, first), [url(1), url(2), url(3)]);
    });

    it('skips a cover that has no thumbnail, and fills from the pool', () => {
        const media = [noThumb(1), node(2), node(3), node(4)];
        assert.deepEqual(selectThumbnails(noThumb(1), media, first), [url(2), url(3), url(4)]);
        assert.deepEqual(selectThumbnails(unmounted(1), [unmounted(1), node(2)], first), [url(2)]);
    });

    it('is deterministic with an injected random, and the draw follows it', () => {
        const media = [1, 2, 3, 4, 5].map(node);
        assert.deepEqual(selectThumbnails(null, media, first), [url(1), url(2), url(3)]);
        assert.deepEqual(selectThumbnails(null, media, first), selectThumbnails(null, media, first));
        const fromEnd = selectThumbnails(null, media, last);
        assert.equal(fromEnd[0], url(5));
        assert.deepEqual(fromEnd, selectThumbnails(null, media, last));
        assert.notDeepEqual(fromEnd, selectThumbnails(null, media, first));
    });

    it('doesn\'t change the media it is given', () => {
        const media = [1, 2, 3, 4].map(node);
        const copy = media.map(item => ({ ...item }));
        selectThumbnails(null, media, last);
        assert.deepEqual(media, copy);
    });
});

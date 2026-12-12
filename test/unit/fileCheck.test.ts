import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { inspectFile } from '../../service/fileCheck';
import { FIXTURES_PATH } from '../helpers';

const fixture = (name: string) => path.join(FIXTURES_PATH, name);

describe('inspectFile', () => {
    const images: [string, string, number, number][] = [
        ['checker-b.jpg', 'jpg', 40, 40],
        ['gradient-c.jpeg', 'jpeg', 48, 32],
        ['scene-a.png', 'png', 256, 192],
        ['Roxanne.webp', 'webp', 700, 1124],
        ['2148362390_preview_success-small-flip.gif', 'gif', 160, 137],
        // header intact, body cut off: valid here, caught later by the perceptual hash job
        ['truncated.jpg', 'jpg', 96, 64],
    ];
    for (const [name, extension, width, height] of images) {
        it(`reads ${name} as a valid ${extension} with its dimensions`, async () => {
            assert.deepEqual(await inspectFile(fixture(name), extension), { status: 'valid', width, height });
        });
    }

    it('swaps the dimensions of an image rotated 90 degrees by EXIF', async () => {
        assert.deepEqual(await inspectFile(fixture('exif-rotated.jpg'), 'jpg'), { status: 'valid', width: 80, height: 120 });
    });

    it('accepts an mp4 by its signature, without dimensions', async () => {
        assert.deepEqual(await inspectFile(fixture('RsniFBN.mp4'), 'mp4'), { status: 'valid', width: null, height: null });
    });

    it('rejects files whose contents do not match their extension', async () => {
        for (const [name, extension] of [['not-an-image.png', 'png'], ['not-a-video.mp4', 'mp4'], ['not-a-video.mp4', 'webm'],
            ['checker-b.jpg', 'mp4'], ['RsniFBN.mp4', 'png']]) {
            const check = await inspectFile(fixture(name), extension);
            assert.equal(check.status, 'invalid', `${name} as ${extension}`);
        }
    });

    it('calls a file it cannot open unreadable, not invalid', async () => {
        const check = await inspectFile(fixture('no-such-file.png'), 'png');
        assert.equal(check.status, 'unreadable');
    });
});

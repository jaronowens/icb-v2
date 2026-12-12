import * as assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { absoluteURL, currentBase, requestBase } from '../../util/requestURL';
import { initializeLocalNode } from '../../service/localFileService';

describe('absoluteURL', () => {
    let savedPort: string | undefined;
    beforeEach(() => { savedPort = process.env.PORT; });
    afterEach(() => {
        if (savedPort === undefined) {
            delete process.env.PORT;
        } else {
            process.env.PORT = savedPort;
        }
    });

    it('uses localhost and PORT outside a request', () => {
        delete process.env.PORT;
        assert.equal(absoluteURL('/pics/a.png'), 'http://localhost:3000/pics/a.png');
        process.env.PORT = '8123';
        assert.equal(absoluteURL('/pics/a.png'), 'http://localhost:8123/pics/a.png');
    });

    it('keeps null', () => {
        assert.equal(absoluteURL(null), null);
    });

    it('uses the request\'s host inside a request, across awaits', async () => {
        const app = express();
        app.use(requestBase);
        app.get('/', async (req, res) => {
            await new Promise(resolve => setTimeout(resolve, 5));
            await Promise.resolve();
            res.json({ url: absoluteURL('/pics/a.png'), base: currentBase() });
        });
        const res = await request(app).get('/').set('Host', 'icb.local:9000').expect(200);
        assert.deepEqual(res.body, { url: 'http://icb.local:9000/pics/a.png', base: 'http://icb.local:9000' });
    });
});

describe('initializeLocalNode', () => {
    it('stores the URL path, with the directory and file names encoded', () => {
        const node = initializeLocalNode('pics', '/d', 'a b#1.png', 1, 0);
        assert.equal(node.imageURL, '/pics/a%20b%231.png');
        assert.equal(node.name, 'a b#1.png');
        assert.equal(node.source, '/d/a b#1.png');
    });
});

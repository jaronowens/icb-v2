import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import {
    createHydrusClient, HydrusAuthError, HydrusRequestError, HydrusUnreachableError,
} from '../../service/hydrusClient';

const KEY = 'a'.repeat(64);

type Seen = { method: string, path: string, query: URLSearchParams, headers: http.IncomingHttpHeaders, body: any };
type Handler = (req: Seen) => { status?: number, body?: unknown, delayMs?: number };

/* A stub Hydrus: records every request and answers with whatever `handler` returns. */
const startStub = async (handler: Handler) => {
    const seen: Seen[] = [];
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', chunk => { raw += chunk; });
        req.on('end', () => {
            const url = new URL(req.url, 'http://stub');
            const request: Seen = { method: req.method, path: url.pathname, query: url.searchParams, headers: req.headers, body: raw ? JSON.parse(raw) : null };
            seen.push(request);
            const { status = 200, body = null, delayMs = 0 } = handler(request);
            setTimeout(() => {
                res.writeHead(status, { 'Content-Type': typeof body === 'string' ? 'text/plain' : 'application/json' });
                res.end(body === null ? '' : typeof body === 'string' ? body : JSON.stringify(body));
            }, delayMs);
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { url, seen, close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

describe('hydrusClient', () => {
    let stub: Awaited<ReturnType<typeof startStub>>;
    afterEach(async () => { await stub?.close(); });

    it('sends the access key and reads /verify_access_key', async () => {
        stub = await startStub(() => ({
            body: { name: 'mimi', permits_everything: false, basic_permissions: [2, 3, 9], version: 96, hydrus_version: 693 },
        }));
        const client = createHydrusClient({ url: `${stub.url}/`, accessKey: KEY });
        assert.deepEqual(await client.verifyAccessKey(), {
            name: 'mimi', permitsEverything: false, permissions: [2, 3, 9], apiVersion: 96, hydrusVersion: 693,
        });
        assert.equal(stub.seen[0].path, '/verify_access_key', 'a trailing slash on the URL is dropped');
        assert.equal(stub.seen[0].headers['hydrus-client-api-access-key'], KEY);
    });

    it('reads services keyed by service key, including star settings', async () => {
        stub = await startStub(() => ({
            body: {
                services: {
                    '6c6f63616c2074616773': { name: 'my tags', type: 5, type_pretty: 'local tag domain' },
                    score: { name: 'score', type: 6, type_pretty: 'local numerical rating service', min_stars: 0, max_stars: 5, allows_zero: true },
                },
            },
        }));
        const services = await createHydrusClient({ url: stub.url, accessKey: KEY }).getServices();
        assert.deepEqual(services, [
            { key: '6c6f63616c2074616773', name: 'my tags', type: 5, typePretty: 'local tag domain' },
            { key: 'score', name: 'score', type: 6, typePretty: 'local numerical rating service', minStars: 0, maxStars: 5, allowsZero: true },
        ]);
    });

    it('reads services_v2, the array Hydrus 693 sends alongside the keyed object, in preference to it', async () => {
        // the shape the user's Hydrus (693, API 96) answers with, trimmed
        stub = await startStub(() => ({
            body: {
                services: { '6c6f63616c2074616773': { name: 'my tags', type: 5, type_pretty: 'local tag domain' } },
                services_v2: [
                    { name: 'my tags', service_key: '6c6f63616c2074616773', type: 5, type_pretty: 'local tag domain' },
                    { name: 'my files', service_key: '6c6f63616c2066696c6573', type: 2, type_pretty: 'local file domain' },
                    {
                        name: 'score', service_key: '870a', type: 6, type_pretty: 'local numerical rating service',
                        show_in_thumbnail: false, star_shape: 'heart', allows_zero: true, min_stars: 0, max_stars: 5,
                    },
                ],
                version: 96, hydrus_version: 693,
            },
        }));
        assert.deepEqual(await createHydrusClient({ url: stub.url, accessKey: KEY }).getServices(), [
            { key: '6c6f63616c2074616773', name: 'my tags', type: 5, typePretty: 'local tag domain' },
            { key: '6c6f63616c2066696c6573', name: 'my files', type: 2, typePretty: 'local file domain' },
            { key: '870a', name: 'score', type: 6, typePretty: 'local numerical rating service', minStars: 0, maxStars: 5, allowsZero: true },
        ]);
    });

    it('reads the older services format, grouped by type', async () => {
        stub = await startStub(() => ({
            body: { services: { local_tags: [{ name: 'my tags', service_key: 'k1', type: 5, type_pretty: 'local tag domain' }] } },
        }));
        assert.deepEqual(await createHydrusClient({ url: stub.url, accessKey: KEY }).getServices(),
            [{ key: 'k1', name: 'my tags', type: 5, typePretty: 'local tag domain' }]);
    });

    it('asks for metadata with JSON-encoded hashes and reads current tags, domains and ratings', async () => {
        stub = await startStub(() => ({
            body: {
                metadata: [
                    {
                        file_id: 53, hash: 'h1',
                        file_services: { current: { 'my-files': {}, 'all-local': {} }, deleted: { repo: {} } },
                        tags: {
                            'my-tags': {
                                storage_tags: { '0': ['cat', 'dog'], '2': ['gone'] },
                                display_tags: { '0': ['cat', 'dog', 'animal'] },
                            },
                            'dl-tags': {},
                        },
                        ratings: { score: 3, favorites: null },
                    },
                    { file_id: null, hash: 'h2' },
                ],
            },
        }));
        const metadata = await createHydrusClient({ url: stub.url, accessKey: KEY }).getMetadata(['h1', 'h2']);
        assert.equal(stub.seen[0].path, '/get_files/file_metadata');
        assert.deepEqual(JSON.parse(stub.seen[0].query.get('hashes')), ['h1', 'h2']);
        assert.equal(stub.seen[0].query.get('include_services_object'), 'false');
        assert.equal(metadata[0].known, true);
        assert.deepEqual(metadata[0].currentFileServices, ['my-files', 'all-local']);
        assert.deepEqual([...metadata[0].storageTags], [['my-tags', ['cat', 'dog']], ['dl-tags', []]]);
        assert.deepEqual(metadata[0].displayTags.get('my-tags'), ['cat', 'dog', 'animal']);
        assert.deepEqual(metadata[0].ratings, { score: 3, favorites: null });
        assert.deepEqual(metadata[1], { hash: 'h2', known: false, currentFileServices: [], storageTags: new Map(), displayTags: new Map(), ratings: {} });
    });

    it('makes no request for an empty list of hashes', async () => {
        stub = await startStub(() => ({ body: { metadata: [] } }));
        const client = createHydrusClient({ url: stub.url, accessKey: KEY });
        assert.deepEqual(await client.getMetadata([]), []);
        await client.setRating([], 'score', 3);
        await client.addTags('h1', { 'my-tags': {} });
        assert.equal(stub.seen.length, 0);
    });

    it('posts tag actions with string action codes, leaving out empty ones', async () => {
        stub = await startStub(() => ({}));
        await createHydrusClient({ url: stub.url, accessKey: KEY }).addTags('h1', {
            'my-tags': { add: ['cat'], delete: ['dog'] },
            'dl-tags': { delete: ['legs'] },
            empty: { add: [] },
        });
        assert.equal(stub.seen[0].method, 'POST');
        assert.equal(stub.seen[0].path, '/add_tags/add_tags');
        assert.equal(stub.seen[0].headers['content-type'], 'application/json');
        assert.deepEqual(stub.seen[0].body, {
            hash: 'h1',
            service_keys_to_actions_to_tags: { 'my-tags': { '0': ['cat'], '1': ['dog'] }, 'dl-tags': { '1': ['legs'] } },
        });
    });

    it('posts ratings for several files at once, including null to clear', async () => {
        stub = await startStub(() => ({}));
        const client = createHydrusClient({ url: stub.url, accessKey: KEY });
        await client.setRating(['h1', 'h2'], 'score', 0);
        await client.setRating(['h3'], 'favorites', null);
        assert.deepEqual(stub.seen.map(req => req.body), [
            { hashes: ['h1', 'h2'], rating_service_key: 'score', rating: 0 },
            { hashes: ['h3'], rating_service_key: 'favorites', rating: null },
        ]);
    });

    it('turns 401, 403 and 419 into auth errors', async () => {
        for (const status of [401, 403, 419]) {
            stub = await startStub(() => ({ status, body: { error: 'nope' } }));
            await assert.rejects(createHydrusClient({ url: stub.url, accessKey: KEY }).verifyAccessKey(), (err: any) => {
                assert.ok(err instanceof HydrusAuthError);
                assert.equal(err.status, status);
                assert.match(err.message, /nope/);
                return true;
            });
            await stub.close();
            stub = null;
        }
    });

    it('turns other error answers into request errors with Hydrus\'s message', async () => {
        stub = await startStub(() => ({ status: 400, body: 'bad hash' }));
        await assert.rejects(createHydrusClient({ url: stub.url, accessKey: KEY }).getMetadata(['x']), (err: any) => {
            assert.ok(err instanceof HydrusRequestError);
            assert.equal(err.status, 400);
            assert.match(err.message, /bad hash/);
            return true;
        });
    });

    it('treats a timeout or a refused connection as unreachable', async () => {
        stub = await startStub(() => ({ body: {}, delayMs: 500 }));
        await assert.rejects(createHydrusClient({ url: stub.url, accessKey: KEY }).verifyAccessKey({ timeoutMs: 50 }),
            (err: any) => err instanceof HydrusUnreachableError && /timed out/.test(err.message));
        const url = stub.url;
        await stub.close();
        stub = null;
        await assert.rejects(createHydrusClient({ url, accessKey: KEY }).getServices(), HydrusUnreachableError);
    });
});

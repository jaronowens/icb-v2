import * as assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { getJwtSecret } from '../../service/userService';
import { createTestApp, createFixtureUsers, loginAs, bearer, deferred, DEFAULT_TEST_PIN } from '../helpers';
import { FIXTURE_USERS } from '../fixtures/users';

const base64url = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
const nowSeconds = () => Math.floor(Date.now() / 1000);

/* Asserts a 401 with the Bearer challenge and a JSON error, and returns the response. */
const expectUnauthorized = async (test: request.Test) => {
    const res = await test.expect(401).expect('WWW-Authenticate', 'Bearer').expect('Content-Type', /json/);
    assert.equal(typeof res.body.error, 'string');
    return res;
};

describe('/user in single-user mode', () => {
    let app, db;
    beforeEach(async () => { ({ app, db } = await createTestApp({ sync: false })); });
    afterEach(async () => { await db.close(); });

    it('GET /user answers as the default user without any header', async () => {
        await request(app).get('/user').expect(200, { username: 'default', displayName: 'Default User', hasPin: false });
    });

    it('ignores a garbage Authorization header', async () => {
        for (const header of ['garbage', 'Bearer', 'Bearer not.a.token', 'Basic dXNlcjpwYXNz']) {
            await request(app).get('/user').set('Authorization', header)
                .expect(200, { username: 'default', displayName: 'Default User', hasPin: false });
        }
    });

    it('never exposes the id or the PIN hash', async () => {
        await request(app).put('/user').send({ pin: DEFAULT_TEST_PIN }).expect(204);
        const res = await request(app).get('/user').expect(200);
        assert.deepEqual(Object.keys(res.body).sort(), ['displayName', 'hasPin', 'username']);
        assert.ok(!JSON.stringify(res.body).includes('scrypt'));
        assert.ok(!JSON.stringify(res.body).includes(DEFAULT_TEST_PIN));
    });

    it('PUT /user works without a token, and the change shows on GET', async () => {
        await request(app).put('/user').send({ displayName: '  Household  ' }).expect(204);
        await request(app).get('/user').expect(200, { username: 'default', displayName: 'Household', hasPin: false });
    });

    it('PUT /user sets the PIN, which flips hasPin', async () => {
        await request(app).put('/user').send({ pin: DEFAULT_TEST_PIN }).expect(204);
        await request(app).get('/user').expect(200, { username: 'default', displayName: 'Default User', hasPin: true });
    });

    it('POST /user answers 409 before the default user has a PIN, and the server stays in single-user mode', async () => {
        const res = await request(app).post('/user').send({ username: 'lenny_face', pin: '6789012' }).expect(409);
        assert.match(res.body.error, /PIN for the default user/);
        // still single-user mode: no token needed, and still the default user
        await request(app).get('/user').expect(200, { username: 'default', displayName: 'Default User', hasPin: false });
        assert.equal((await db.get('SELECT COUNT(*) AS n FROM Users')).n, 1);
    });

    it('POST /user checks the body before the default-PIN rule', async () => {
        await request(app).post('/user').send({ username: 'x', pin: '6789012' }).expect(400);
    });

    it('POST /user works once the default user has a PIN, and the server is then in multi-user mode', async () => {
        await request(app).put('/user').send({ pin: DEFAULT_TEST_PIN }).expect(204);
        await request(app).post('/user').send({ username: 'lenny_face', pin: '6789012' }).expect(201);
        await expectUnauthorized(request(app).get('/user'));
    });

    it('POST /user/login as default answers 401 before the PIN is set, and 200 after', async () => {
        await expectUnauthorized(request(app).post('/user/login').send({ username: 'default', pin: DEFAULT_TEST_PIN }));
        await request(app).put('/user').send({ pin: DEFAULT_TEST_PIN }).expect(204);
        const res = await request(app).post('/user/login').send({ username: 'default', pin: DEFAULT_TEST_PIN }).expect(200);
        assert.equal(typeof res.body.token, 'string');
        assert.equal(res.body.username, 'default');
        assert.equal(res.body.displayName, 'Default User');
    });

    it('keeps the default user able to log in and act once others have signed up', async () => {
        await createFixtureUsers(app);
        const token = await loginAs(app, 'default');
        await request(app).get('/user').set('Authorization', bearer(token))
            .expect(200, { username: 'default', displayName: 'Default User', hasPin: true });
    });

    it('PUT /user with an empty body, or an invalid pin or name, answers 400 and changes nothing', async () => {
        await request(app).put('/user').send({}).expect(400);
        await request(app).put('/user').send({ pin: 1234 }).expect(400);
        await request(app).put('/user').send({ displayName: '', pin: '1234' }).expect(400);
        await request(app).get('/user').expect(200, { username: 'default', displayName: 'Default User', hasPin: false });
    });
});

describe('/user in multi-user mode', () => {
    let app, db;
    before(async () => {
        ({ app, db } = await createTestApp({ sync: false }));
        await createFixtureUsers(app);
    });
    after(async () => { await db.close(); });

    const profileOf = async (username: string, pin?: string) => {
        const token = await loginAs(app, username, pin);
        const res = await request(app).get('/user').set('Authorization', bearer(token)).expect(200);
        return res.body;
    };

    const idOf = async (username: string): Promise<number> => (await db.get('SELECT id FROM Users WHERE username = ?', [username])).id;

    describe('without a valid token', () => {
        it('answers 401 with WWW-Authenticate: Bearer for GET and PUT with no token', async () => {
            await expectUnauthorized(request(app).get('/user'));
            await expectUnauthorized(request(app).put('/user').send({ displayName: 'Nope' }));
        });

        it('answers 401 for a malformed Authorization header', async () => {
            const token = await loginAs(app, 'lenny_face');
            for (const header of ['Token x', 'Bearer', 'Bearer ', `Basic ${token}`, `Bearer ${token} extra`, token]) {
                await expectUnauthorized(request(app).get('/user').set('Authorization', header));
            }
        });

        it('answers 401 for a token that isn\'t a JWT', async () => {
            await expectUnauthorized(request(app).get('/user').set('Authorization', 'Bearer not.a.token'));
            await expectUnauthorized(request(app).get('/user').set('Authorization', 'Bearer abc'));
        });

        it('answers 401 for a token signed with another secret', async () => {
            const forged = jwt.sign({ sub: String(await idOf('lenny_face')), username: 'lenny_face' }, 'x'.repeat(64), { expiresIn: '1h' });
            await expectUnauthorized(request(app).get('/user').set('Authorization', bearer(forged)));
        });

        it('answers 401 for an expired token that was signed with the right secret', async () => {
            const secret = await getJwtSecret(db);
            const sub = String(await idOf('lenny_face'));
            const expired = jwt.sign({ sub, username: 'lenny_face', iat: nowSeconds() - 7200, exp: nowSeconds() - 3600 }, secret);
            await expectUnauthorized(request(app).get('/user').set('Authorization', bearer(expired)));
            // the same claims with a future expiry work: the expiry is the only thing wrong with the first one
            const valid = jwt.sign({ sub, username: 'lenny_face' }, secret, { expiresIn: '1h' });
            await request(app).get('/user').set('Authorization', bearer(valid)).expect(200);
        });

        it('answers 401 for an alg: none token', async () => {
            const payload = { sub: String(await idOf('lenny_face')), username: 'lenny_face', exp: nowSeconds() + 3600 };
            const unsigned = `${base64url({ alg: 'none', typ: 'JWT' })}.${base64url(payload)}.`;
            await expectUnauthorized(request(app).get('/user').set('Authorization', bearer(unsigned)));
        });

        it('answers 401 for a token signed with a different HMAC algorithm', async () => {
            const secret = await getJwtSecret(db);
            const hs512 = jwt.sign({ sub: String(await idOf('lenny_face')), username: 'lenny_face' }, secret, { algorithm: 'HS512', expiresIn: '1h' });
            await expectUnauthorized(request(app).get('/user').set('Authorization', bearer(hs512)));
        });

        it('answers 401 for a token whose user doesn\'t exist', async () => {
            const secret = await getJwtSecret(db);
            for (const sub of ['9999', '0', '-1', 'abc', '1.5']) {
                const token = jwt.sign({ sub, username: 'ghost' }, secret, { expiresIn: '1h' });
                await expectUnauthorized(request(app).get('/user').set('Authorization', bearer(token)));
            }
            const noSub = jwt.sign({ username: 'ghost' }, secret, { expiresIn: '1h' });
            await expectUnauthorized(request(app).get('/user').set('Authorization', bearer(noSub)));
        });

        it('changes nothing on a rejected PUT', async () => {
            await request(app).put('/user').set('Authorization', 'Bearer nope').send({ displayName: 'Hacked' }).expect(401);
            assert.equal((await profileOf('lenny_face')).displayName, '(づ｡◕‿‿◕｡)づ');
        });
    });

    describe('POST /user/login', () => {
        for (const { username, displayName, pin } of FIXTURE_USERS) {
            it(`logs in ${username}, and GET /user returns "${displayName}" exactly`, async () => {
                const res = await request(app).post('/user/login').send({ username, pin }).expect(200).expect('Content-Type', /json/);
                assert.equal(res.body.username, username);
                assert.equal(res.body.displayName, displayName);
                assert.equal(typeof res.body.token, 'string');
                assert.deepEqual(Object.keys(res.body).sort(), ['displayName', 'token', 'username']);
                const profile = await request(app).get('/user').set('Authorization', bearer(res.body.token)).expect(200);
                assert.deepEqual(profile.body, { username, displayName, hasPin: true });
            });
        }

        it('issues an HS256 token for the user that expires in 30 days', async () => {
            const token = await loginAs(app, 'photo_taker91');
            const decoded = jwt.decode(token, { complete: true }) as jwt.Jwt & { payload: jwt.JwtPayload };
            assert.equal(decoded.header.alg, 'HS256');
            assert.equal(decoded.payload.sub, String(await idOf('photo_taker91')));
            assert.equal(decoded.payload.username, 'photo_taker91');
            assert.equal(decoded.payload.exp - decoded.payload.iat, 30 * 24 * 60 * 60);
            assert.deepEqual(Object.keys(decoded.payload).sort(), ['exp', 'iat', 'sub', 'username']);
        });

        it('answers 401 with one identical body for a wrong PIN, an unknown user and a PIN missing its leading zero', async () => {
            const bodies: unknown[] = [];
            for (const credentials of [
                { username: 'hopeless_degen', pin: '999999' },   // wrong PIN
                { username: 'no_such_user', pin: '012345' },     // unknown user
                { username: 'hopeless_degen', pin: '12345' },    // 012345 without its zero
                { username: 'default', pin: '9999' },            // wrong PIN, default user
            ]) {
                const res = await expectUnauthorized(request(app).post('/user/login').send(credentials));
                bodies.push(res.body);
                assert.ok(!('token' in res.body));
            }
            for (const body of bodies) {
                assert.deepEqual(body, bodies[0]);
            }
        });

        it('ignores case in the username', async () => {
            const res = await request(app).post('/user/login').send({ username: 'LENNY_FACE', pin: '6789012' }).expect(200);
            // answers with the name as it was stored
            assert.equal(res.body.username, 'lenny_face');
            const profile = await request(app).get('/user').set('Authorization', bearer(res.body.token)).expect(200);
            assert.equal(profile.body.username, 'lenny_face');
        });

        it('answers 400 for a numeric pin', async () => {
            await request(app).post('/user/login').send({ username: 'hopeless_degen', pin: 12345 }).expect(400);
            await request(app).post('/user/login').send({ username: 'screenshot-lover', pin: 1234 }).expect(400);
        });

        it('answers 400 for a missing field, a malformed PIN or username, an unknown key, or a non-object body', async () => {
            for (const body of [
                {}, { username: 'lenny_face' }, { pin: '6789012' }, { username: null, pin: '6789012' },
                { username: 'lenny_face', pin: '123' }, { username: 'lenny_face', pin: '123456789' },
                { username: 'lenny_face', pin: 'abcd' }, { username: 'a b', pin: '1234' },
                { username: 'lenny_face', pin: '6789012', extra: 1 },
                [], 'lenny_face', 5, null,
            ]) {
                await request(app).post('/user/login').set('Content-Type', 'application/json').send(JSON.stringify(body)).expect(400);
            }
            await request(app).post('/user/login').expect(400);
        });

        it('answers 400 for malformed JSON', async () => {
            await request(app).post('/user/login').set('Content-Type', 'application/json').send('{"username":').expect(400);
        });
    });

    describe('POST /user validation', () => {
        const valid = { username: 'new_person', pin: '4321' };
        const expect400 = async (body: unknown, label: string) => {
            const res = await request(app).post('/user').set('Content-Type', 'application/json').send(JSON.stringify(body)).expect(400).expect('Content-Type', /json/);
            assert.equal(typeof res.body.error, 'string', label);
        };

        it('rejects a bad username', async () => {
            for (const username of ['has space', 'dot.name', 'naïve', 'ab', 'a'.repeat(33), '', 5, null, ['abc']]) {
                await expect400({ ...valid, username }, `username ${JSON.stringify(username)}`);
            }
        });

        it('rejects a bad PIN', async () => {
            for (const pin of ['123', '123456789', 'abcd', '12 34', '', 4321, null, ['4321']]) {
                await expect400({ ...valid, pin }, `pin ${JSON.stringify(pin)}`);
            }
            await expect400({ username: valid.username }, 'missing pin');
        });

        it('rejects a bad display name', async () => {
            for (const displayName of ['', '   ', 'x'.repeat(65), '😀'.repeat(65), 'a\u0000b', 'a\nb', 'a\tb', 5, null]) {
                await expect400({ ...valid, displayName }, `displayName ${JSON.stringify(displayName)}`);
            }
        });

        it('rejects an unknown key, naming it', async () => {
            const res = await request(app).post('/user').send({ ...valid, displayname: 'typo' }).expect(400);
            assert.match(res.body.error, /displayname/);
            await expect400({ ...valid, isAdmin: true }, 'isAdmin');
        });

        it('rejects a body that isn\'t an object', async () => {
            for (const body of [[], [valid], 'new_person', 5, true, null]) {
                await expect400(body, JSON.stringify(body));
            }
            await request(app).post('/user').expect(400);
        });

        it('rejects malformed JSON with 400', async () => {
            const res = await request(app).post('/user').set('Content-Type', 'application/json').send('{"username": "abc",')
                .expect(400).expect('Content-Type', /json/);
            assert.equal(typeof res.body.error, 'string');
        });

        it('creates nothing when validation fails', async () => {
            const before = (await db.get('SELECT COUNT(*) AS n FROM Users')).n;
            await request(app).post('/user').send({ ...valid, pin: '12' }).expect(400);
            assert.equal((await db.get('SELECT COUNT(*) AS n FROM Users')).n, before);
        });

        it('accepts the boundaries: 3 and 32 character names, 4 and 8 digit PINs, 64 character display names', async () => {
            const cases = [
                { username: 'abc', pin: '0000', displayName: 'x' },
                { username: 'b'.repeat(32), pin: '00000000', displayName: '😀'.repeat(64) },
            ];
            for (const body of cases) {
                await request(app).post('/user').send(body).expect(201);
                const token = await loginAs(app, body.username, body.pin);
                const profile = await request(app).get('/user').set('Authorization', bearer(token)).expect(200);
                assert.equal(profile.body.displayName, body.displayName);
            }
        });
    });

    describe('POST /user duplicates', () => {
        it('answers 409 for an exact duplicate', async () => {
            const res = await request(app).post('/user').send({ username: 'lenny_face', pin: '1111' }).expect(409);
            assert.match(res.body.error, /lenny_face/);
        });

        it('answers 409 for a duplicate that differs only in case', async () => {
            await request(app).post('/user').send({ username: 'Lenny_Face', pin: '1111' }).expect(409);
            await request(app).post('/user').send({ username: 'PHOTO_TAKER91', pin: '1111' }).expect(409);
        });

        it('answers 409 for DEFAULT, and default', async () => {
            await request(app).post('/user').send({ username: 'DEFAULT', pin: '1111' }).expect(409);
            await request(app).post('/user').send({ username: 'default', pin: '1111' }).expect(409);
        });

        it('doesn\'t change the existing user\'s PIN or name', async () => {
            await request(app).post('/user').send({ username: 'lenny_face', pin: '1111', displayName: 'Imposter' }).expect(409);
            assert.deepEqual(await profileOf('lenny_face'), { username: 'lenny_face', displayName: '(づ｡◕‿‿◕｡)づ', hasPin: true });
        });

        it('lets only one of two simultaneous sign-ups for a name succeed, and the other gets 409', async () => {
            const responses = await Promise.all([
                request(app).post('/user').send({ username: 'racer', pin: '1111' }),
                request(app).post('/user').send({ username: 'RACER', pin: '2222' }),
            ]);
            assert.deepEqual(responses.map(res => res.status).sort(), [201, 409]);
            assert.equal((await db.get("SELECT COUNT(*) AS n FROM Users WHERE username = 'racer'")).n, 1);
        });
    });

    describe('POST /user success', () => {
        it('answers 201 with Location: /user and the new profile, with no token', async () => {
            const res = await request(app).post('/user')
                .send({ username: 'brand_new', displayName: 'Brand New', pin: '2468' })
                .expect(201).expect('Location', '/user').expect('Content-Type', /json/);
            assert.deepEqual(res.body, { username: 'brand_new', displayName: 'Brand New' });
        });

        it('ignores an invalid token', async () => {
            for (const [username, header] of [['ignored_bad', 'Bearer nope'], ['ignored_junk', 'garbage'], ['ignored_empty', 'Bearer ']]) {
                const res = await request(app).post('/user').set('Authorization', header)
                    .send({ username, pin: '2468' }).expect(201);
                assert.equal(res.body.username, username);
            }
        });

        it('ignores a valid token too: it creates the user it was asked for', async () => {
            const token = await loginAs(app, 'lenny_face');
            await request(app).post('/user').set('Authorization', bearer(token)).send({ username: 'with_token', pin: '2468' })
                .expect(201, { username: 'with_token', displayName: 'with_token' });
        });

        it('defaults displayName to the username, and trims a given one', async () => {
            await request(app).post('/user').send({ username: 'no_display', pin: '2468' })
                .expect(201, { username: 'no_display', displayName: 'no_display' });
            await request(app).post('/user').send({ username: 'padded', pin: '2468', displayName: '  Padded  ' })
                .expect(201, { username: 'padded', displayName: 'Padded' });
        });

        it('doesn\'t log the new user in, but they can log in straight away', async () => {
            const res = await request(app).post('/user').send({ username: 'logs_in', pin: '0007' }).expect(201);
            assert.deepEqual(Object.keys(res.body).sort(), ['displayName', 'username']);
            const token = await loginAs(app, 'logs_in', '0007');
            await request(app).get('/user').set('Authorization', bearer(token))
                .expect(200, { username: 'logs_in', displayName: 'logs_in', hasPin: true });
        });
    });

    describe('GET /user', () => {
        it('returns only username, displayName and hasPin, never the id or pinHash', async () => {
            const token = await loginAs(app, 'screenshot-lover');
            const res = await request(app).get('/user').set('Authorization', bearer(token)).expect(200);
            assert.deepEqual(Object.keys(res.body).sort(), ['displayName', 'hasPin', 'username']);
            assert.ok(!/scrypt|pinHash|"id"/.test(JSON.stringify(res.body)));
        });

        it('returns the caller\'s own profile for each user', async () => {
            for (const { username, displayName } of FIXTURE_USERS) {
                assert.deepEqual(await profileOf(username), { username, displayName, hasPin: true });
            }
        });
    });

    describe('PUT /user', () => {
        // these tests change users, so each uses a user of its own
        const create = async (username: string, pin: string, displayName?: string) => {
            await request(app).post('/user').send({ username, pin, displayName }).expect(201);
            return loginAs(app, username, pin);
        };

        it('changes only the caller\'s display name', async () => {
            const token = await create('renamer', '1357');
            await request(app).put('/user').set('Authorization', bearer(token)).send({ displayName: '  Renamed ™  ' }).expect(204);
            assert.equal((await profileOf('renamer', '1357')).displayName, 'Renamed ™');
            for (const { username, displayName } of FIXTURE_USERS) {
                assert.equal((await profileOf(username)).displayName, displayName, username);
            }
            assert.equal((await profileOf('default')).displayName, 'Default User');
        });

        it('takes a PIN change: the old PIN gets 401 and the new one 200', async () => {
            const token = await create('pin_changer', '1357');
            await request(app).put('/user').set('Authorization', bearer(token)).send({ pin: '02468' }).expect(204);
            await expectUnauthorized(request(app).post('/user/login').send({ username: 'pin_changer', pin: '1357' }));
            await request(app).post('/user/login').send({ username: 'pin_changer', pin: '02468' }).expect(200);
            // a token issued before the change still works: tokens aren't tied to the PIN
            await request(app).get('/user').set('Authorization', bearer(token)).expect(200);
        });

        it('doesn\'t change other users\' PINs', async () => {
            const token = await create('pin_only_me', '1357');
            await request(app).put('/user').set('Authorization', bearer(token)).send({ pin: '97531' }).expect(204);
            for (const { username, pin } of FIXTURE_USERS) {
                await loginAs(app, username, pin);
            }
        });

        it('changes both at once', async () => {
            const token = await create('both_at_once', '1357');
            await request(app).put('/user').set('Authorization', bearer(token)).send({ displayName: 'Both', pin: '8642' }).expect(204);
            const newToken = await loginAs(app, 'both_at_once', '8642');
            const res = await request(app).get('/user').set('Authorization', bearer(newToken)).expect(200);
            assert.equal(res.body.displayName, 'Both');
        });

        it('answers 400 for an empty body, and changes nothing', async () => {
            const token = await create('empty_body', '1357', 'Before');
            await request(app).put('/user').set('Authorization', bearer(token)).send({}).expect(400);
            await request(app).put('/user').set('Authorization', bearer(token)).expect(400);
            assert.deepEqual(await profileOf('empty_body', '1357'), { username: 'empty_body', displayName: 'Before', hasPin: true });
        });

        it('answers 400 for an invalid field, and doesn\'t apply the valid one either', async () => {
            const token = await create('half_valid', '1357', 'Before');
            const put = (body: object) => request(app).put('/user').set('Authorization', bearer(token)).send(body);
            await put({ displayName: 'After', pin: '12' }).expect(400);
            await put({ displayName: '', pin: '2468' }).expect(400);
            await put({ pin: 2468 }).expect(400);
            await put({ displayName: 'x'.repeat(65) }).expect(400);
            await put({ displayName: 'a\u0000b' }).expect(400);
            await put({ displayName: 'After', extra: true }).expect(400);
            assert.equal((await profileOf('half_valid', '1357')).displayName, 'Before');
            await loginAs(app, 'half_valid', '1357');
        });

        it('can\'t name another user: the username can\'t be changed', async () => {
            const token = await create('no_rename', '1357');
            await request(app).put('/user').set('Authorization', bearer(token)).send({ username: 'lenny_face', displayName: 'x' }).expect(400);
            assert.equal((await profileOf('lenny_face')).displayName, '(づ｡◕‿‿◕｡)づ');
        });
    });
});

describe('/user while the database is starting', () => {
    it('answers 503 on GET /user, POST /user and POST /user/login until ready', async () => {
        const ready = deferred();
        const { app, db } = await createTestApp({ ready: ready.promise });
        try {
            for (const test of [
                request(app).get('/user'),
                request(app).post('/user').send({ username: 'abc', pin: '1234' }),
                request(app).post('/user/login').send({ username: 'default', pin: '1234' }),
                request(app).put('/user').send({ displayName: 'x' }),
            ]) {
                const res = await test.expect(503).expect('Retry-After', '5').expect('Content-Type', /json/);
                assert.match(res.body.error, /starting/);
            }
            ready.resolve();
            await ready.promise;
            await request(app).get('/user').expect(200);
        } finally {
            await db.close();
        }
    });

    it('answers 503 on /user once startup has failed', async () => {
        const ready = deferred();
        const { app, db } = await createTestApp({ ready: ready.promise });
        try {
            ready.reject(new Error('boom'));
            await ready.promise.catch(() => {});
            for (const test of [
                request(app).get('/user'),
                request(app).post('/user').send({ username: 'abc', pin: '1234' }),
                request(app).post('/user/login').send({ username: 'default', pin: '1234' }),
            ]) {
                const res = await test.expect(503);
                assert.match(res.body.error, /boom/);
            }
        } finally {
            await db.close();
        }
    });
});

import * as assert from 'node:assert/strict';
import { hashPin, verifyPin } from '../../service/pinService';
import {
    parseUsername, parsePin, parseDisplayName, createUser, getJwtSecret, isSingleUserMode, TOKEN_LIFETIME,
} from '../../service/userService';
import { createTestDb } from '../helpers';

/* Asserts the call throws an http-errors 400 whose message names the field. */
const rejects400 = (fn: () => unknown, field: string, label: string = field) => {
    assert.throws(fn, (err: any) => err.status === 400 && err.message.includes(field), label);
};

describe('parseUsername', () => {
    it('accepts 3 to 32 letters, digits, "_" and "-", as typed', () => {
        for (const name of ['abc', 'a-b', 'a_b', 'Lenny_Face', 'photo_taker91', 'screenshot-lover', 'a'.repeat(32), '123']) {
            assert.equal(parseUsername(name), name);
        }
    });

    it('rejects names outside the boundaries or with other characters', () => {
        for (const name of ['', 'ab', 'a'.repeat(33), 'has space', 'dot.name', 'naïve', 'emoji😀', 'tab\t', ' abc', 'abc ', 'a\nb']) {
            rejects400(() => parseUsername(name), 'username', JSON.stringify(name));
        }
    });

    it('rejects anything but a string', () => {
        for (const value of [undefined, null, 123, true, ['abc'], { a: 1 }]) {
            rejects400(() => parseUsername(value), 'username', String(value));
        }
    });
});

describe('parsePin', () => {
    it('accepts 4 to 8 digits and keeps them as a string, leading zeros included', () => {
        for (const pin of ['0000', '1234', '012345', '12345678', '00000000']) {
            assert.equal(parsePin(pin), pin);
        }
    });

    it('rejects 3 and 9 digits, letters and other characters', () => {
        for (const pin of ['', '123', '123456789', '12a4', '12 34', '１２３４', '-1234', '12.34', '1234\n']) {
            rejects400(() => parsePin(pin), 'pin', JSON.stringify(pin));
        }
    });

    it('rejects a number, because it would lose leading zeros', () => {
        for (const value of [1234, 12345, 0, undefined, null, ['1234']]) {
            rejects400(() => parsePin(value), 'pin', String(value));
        }
    });
});

describe('parseDisplayName', () => {
    it('trims, and accepts 1 to 64 code points', () => {
        assert.equal(parseDisplayName('  Thunder2.0  '), 'Thunder2.0');
        assert.equal(parseDisplayName('x'), 'x');
        assert.equal(parseDisplayName('x'.repeat(64)), 'x'.repeat(64));
        assert.equal(parseDisplayName('x y'), 'x y');
    });

    it('counts code points, not UTF-16 units', () => {
        const emoji64 = '😀'.repeat(64);
        assert.equal(emoji64.length, 128);
        assert.equal(parseDisplayName(emoji64), emoji64);
        rejects400(() => parseDisplayName('😀'.repeat(65)), 'displayName');
    });

    it('keeps other Unicode, like the fixtures', () => {
        for (const name of ['Holtzendorf™', '(づ｡◕‿‿◕｡)づ', 'ANimu!!>_<']) {
            assert.equal(parseDisplayName(name), name);
        }
    });

    it('rejects empty, whitespace-only and 65-character names', () => {
        for (const name of ['', '   ', ' ', 'x'.repeat(65), ` ${'x'.repeat(65)} `]) {
            rejects400(() => parseDisplayName(name), 'displayName', JSON.stringify(name));
        }
    });

    it('rejects control characters, and anything but a string', () => {
        for (const name of ['a\u0000b', 'a\nb', 'a\tb', 'a\u0007b', 'a\u007fb', 'a\u0085b']) {
            rejects400(() => parseDisplayName(name), 'displayName', JSON.stringify(name));
        }
        for (const value of [undefined, null, 5, ['x'], {}]) {
            rejects400(() => parseDisplayName(value), 'displayName', String(value));
        }
    });
});

describe('hashPin and verifyPin', () => {
    it('round-trips a PIN', async () => {
        const hash = await hashPin('012345');
        assert.equal(await verifyPin('012345', hash), true);
    });

    it('rejects a wrong PIN, including one that only differs by a leading zero', async () => {
        const hash = await hashPin('012345');
        assert.equal(await verifyPin('12345', hash), false);
        assert.equal(await verifyPin('012346', hash), false);
        assert.equal(await verifyPin('', hash), false);
    });

    it('returns false for a null hash', async () => {
        assert.equal(await verifyPin('0000', null), false);
    });

    it('returns false for a malformed hash instead of throwing', async () => {
        for (const bad of ['', 'plain', 'scrypt$', 'scrypt$abcd', 'bcrypt$ab$cd']) {
            assert.equal(await verifyPin('0000', bad), false, bad);
        }
    });

    it('stores scrypt$<salt hex>$<key hex>, with a fresh salt each time', async () => {
        const [a, b] = [await hashPin('1234'), await hashPin('1234')];
        assert.match(a, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
        assert.notEqual(a, b);
        assert.equal(await verifyPin('1234', a), true);
        assert.equal(await verifyPin('1234', b), true);
    });

    it('does not contain the PIN', async () => {
        for (const pin of ['12345678', '00000000']) {
            assert.ok(!(await hashPin(pin)).includes(pin));
        }
    });
});

describe('user storage', () => {
    let db;
    beforeEach(async () => { db = await createTestDb(); });
    afterEach(async () => { await db.close(); });

    it('keeps only a hash of the PIN in the Users table', async () => {
        await db.run("UPDATE Users SET pinHash = ? WHERE username = 'default'", [await hashPin('0000')]);
        await createUser(db, { username: 'lenny_face', pin: '6789012' });
        const rows = await db.all('SELECT * FROM Users WHERE username = ?', ['lenny_face']);
        assert.equal(rows.length, 1);
        assert.match(rows[0].pinHash, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
        assert.ok(!JSON.stringify(rows[0]).includes('6789012'));
        assert.equal(await verifyPin('6789012', rows[0].pinHash), true);
    });

    it('is in single-user mode until a second user exists', async () => {
        assert.equal(await isSingleUserMode(db), true);
        await db.run("UPDATE Users SET pinHash = ? WHERE username = 'default'", [await hashPin('0000')]);
        await createUser(db, { username: 'abc', pin: '1234' });
        assert.equal(await isSingleUserMode(db), false);
    });

    it('createUser rejects the default user\'s missing PIN with 409, and creates nothing', async () => {
        await assert.rejects(createUser(db, { username: 'abc', pin: '1234' }), (err: any) => err.status === 409);
        assert.equal(await isSingleUserMode(db), true);
    });

    it('createUser defaults displayName to the username, and trims a given one', async () => {
        await db.run("UPDATE Users SET pinHash = ? WHERE username = 'default'", [await hashPin('0000')]);
        assert.deepEqual(await createUser(db, { username: 'Abc', pin: '1234' }), { username: 'Abc', displayName: 'Abc' });
        assert.deepEqual(
            await createUser(db, { username: 'def', pin: '1234', displayName: '  Dee  ' }),
            { username: 'def', displayName: 'Dee' }
        );
    });

    it('reads jwtSecret once per connection and returns it again', async () => {
        const { value } = await db.get("SELECT value FROM Settings WHERE key = 'jwtSecret'");
        assert.equal(await getJwtSecret(db), value);
        // cached: changing the row doesn't change what this connection signs with
        await db.run("UPDATE Settings SET value = 'changed' WHERE key = 'jwtSecret'");
        assert.equal(await getJwtSecret(db), value);
    });

    it('writes a new jwtSecret if the row is missing', async () => {
        const { value } = await db.get("SELECT value FROM Settings WHERE key = 'jwtSecret'");
        await db.run("DELETE FROM Settings WHERE key = 'jwtSecret'");
        const secret = await getJwtSecret(db);
        assert.match(secret, /^[0-9a-f]{64}$/);
        assert.notEqual(secret, value);
        assert.equal((await db.get("SELECT value FROM Settings WHERE key = 'jwtSecret'")).value, secret);
    });

    it('gives each connection its own secret', async () => {
        const other = await createTestDb();
        try {
            assert.notEqual(await getJwtSecret(db), await getJwtSecret(other));
        } finally {
            await other.close();
        }
    });
});

describe('TOKEN_LIFETIME', () => {
    it('is 30 days', () => {
        assert.equal(TOKEN_LIFETIME, '30d');
    });
});

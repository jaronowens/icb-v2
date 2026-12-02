import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;

const SALT_BYTES = 16;
const KEY_BYTES = 32;

/* Hashes a PIN as `scrypt$<salt hex>$<key hex>`, with a fresh random salt. */
const hashPin = async (pin: string): Promise<string> => {
    const salt = randomBytes(SALT_BYTES);
    const key = await scryptAsync(pin, salt, KEY_BYTES);
    return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}

/* Hashed once, when the module loads, from a random PIN nobody is told. See verifyPin. */
const dummyHash: Promise<string> = hashPin(randomBytes(8).toString('hex'));

/**
 * True if `pin` matches `pinHash`. A null hash (a user with no PIN, or no such user) still runs one scrypt, against a
 * dummy hash, and returns false, so the response time doesn't reveal which usernames exist.
 */
const verifyPin = async (pin: string, pinHash: string | null): Promise<boolean> => {
    const hash = pinHash ?? await dummyHash;
    const [scheme, saltHex, keyHex] = hash.split('$');
    if (scheme !== 'scrypt' || !saltHex || !keyHex) {
        return false;
    }
    const expected = Buffer.from(keyHex, 'hex');
    const actual = await scryptAsync(pin, Buffer.from(saltHex, 'hex'), expected.length);
    // timingSafeEqual throws on buffers of different lengths, so compare lengths first
    const matches = expected.length === actual.length && timingSafeEqual(expected, actual);
    return pinHash !== null && matches;
}

export { hashPin, verifyPin };

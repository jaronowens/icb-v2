import { randomBytes } from 'node:crypto';
import createError from 'http-errors';
import jwt from 'jsonwebtoken';
import { CurrentUser, UserProfile, UserRow } from '../entity/user';
import { getSetting, setSetting } from '../repository/settings';
import {
    DEFAULT_USERNAME, countUsers, getUserByID, getUserByUsername, insertUser, updateDisplayName, updatePinHash,
} from '../repository/users';
import { withTransaction } from '../util/transaction';
import { hashPin, verifyPin } from './pinService';

const TOKEN_LIFETIME = '30d';
const JWT_SECRET_KEY = 'jwtSecret';
const USERNAME_PATTERN = /^[A-Za-z0-9_-]{3,32}$/;
const PIN_PATTERN = /^\d{4,8}$/;
const DISPLAY_NAME_MAX_LENGTH = 64;

/* Sent with every 401 so clients know to log in. */
const unauthorized = (message: string) => createError(401, message, { headers: { 'WWW-Authenticate': 'Bearer' } });

/* Validators. Each returns the cleaned value, or throws a 400 that names the field. */

const parseUsername = (raw: unknown): string => {
    if (typeof raw !== 'string') {
        throw createError(400, 'username must be a string');
    }
    if (!USERNAME_PATTERN.test(raw)) {
        throw createError(400, 'username must be 3 to 32 characters: letters, digits, "_" and "-"');
    }
    return raw;
}

/* A string, not a number: a number would lose leading zeros ("012345"). */
const parsePin = (raw: unknown): string => {
    if (typeof raw !== 'string') {
        throw createError(400, 'pin must be a string of 4 to 8 digits');
    }
    if (!PIN_PATTERN.test(raw)) {
        throw createError(400, 'pin must be 4 to 8 digits');
    }
    return raw;
}

/* Trimmed, 1 to 64 code points, no control characters. Any other Unicode is allowed. */
const parseDisplayName = (raw: unknown): string => {
    if (typeof raw !== 'string') {
        throw createError(400, 'displayName must be a string');
    }
    const name = raw.trim();
    const length = [...name].length;
    if (length < 1 || length > DISPLAY_NAME_MAX_LENGTH) {
        throw createError(400, `displayName must be 1 to ${DISPLAY_NAME_MAX_LENGTH} characters`);
    }
    if (/\p{Cc}/u.test(name)) {
        throw createError(400, 'displayName can\'t contain control characters');
    }
    return name;
}

/* The body as an object. Throws a 400 for anything else (arrays and null included), or for a key not in `allowed`. */
const parseBody = (raw: unknown, allowed: string[]): Record<string, unknown> => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        throw createError(400, `The request body must be a JSON object with the fields: ${allowed.join(', ')}`);
    }
    for (const key of Object.keys(raw)) {
        if (!allowed.includes(key)) {
            throw createError(400, `Unknown field "${key}"; allowed fields: ${allowed.join(', ')}`);
        }
    }
    return raw as Record<string, unknown>;
}

const toProfile = (user: UserRow): UserProfile => ({
    username: user.username,
    displayName: user.displayName,
    hasPin: user.pinHash !== null,
});

const toCurrentUser = (user: UserRow): CurrentUser => ({ id: user.id, ...toProfile(user) });

/**
 * Single-user mode: only the default user exists, which is true until someone signs up (there's no way to delete users).
 * Checked on every call, not cached.
 */
const isSingleUserMode = async (db): Promise<boolean> => (await countUsers(db)) === 1;

/* Secrets are cached per connection, as a promise so two first calls can't each write a new one. */
const secrets = new WeakMap<object, Promise<string>>();

const loadJwtSecret = async (db): Promise<string> => {
    const existing = await getSetting(db, JWT_SECRET_KEY);
    if (existing) {
        return existing;
    }
    // the migration writes one; this only runs if the row was deleted to log everyone out
    const secret = randomBytes(32).toString('hex');
    await setSetting(db, JWT_SECRET_KEY, secret);
    return secret;
}

/* The key tokens are signed with, stored in Settings. Delete the row and restart to log everyone out. */
const getJwtSecret = (db): Promise<string> => {
    let secret = secrets.get(db);
    if (!secret) {
        secret = loadJwtSecret(db);
        secrets.set(db, secret);
        // a failed load isn't kept, so the next call tries again
        secret.catch(() => secrets.delete(db));
    }
    return secret;
}

/* Checks the username and PIN, and returns a token with the user's profile. Every failure is the same 401. */
const login = async (db, body: unknown): Promise<{ token: string } & Omit<UserProfile, 'hasPin'>> => {
    const fields = parseBody(body, ['username', 'pin']);
    const username = parseUsername(fields.username);
    const pin = parsePin(fields.pin);
    const user = await getUserByUsername(db, username);
    // runs a hash even for an unknown user or one with no PIN
    const valid = await verifyPin(pin, user?.pinHash ?? null);
    if (!user || !valid) {
        throw unauthorized('Invalid username or PIN');
    }
    const token = jwt.sign(
        { sub: String(user.id), username: user.username },
        await getJwtSecret(db),
        { expiresIn: TOKEN_LIFETIME, algorithm: 'HS256' }
    );
    return { token, username: user.username, displayName: user.displayName };
}

/* The user a request acts as. In single-user mode that's the default user, whatever the header says. */
const resolveUser = async (db, authorizationHeader: string | undefined): Promise<CurrentUser> => {
    if (await isSingleUserMode(db)) {
        const user = await getUserByUsername(db, DEFAULT_USERNAME);
        if (!user) {
            throw createError(500, 'The default user is missing');
        }
        return toCurrentUser(user);
    }
    const match = /^Bearer +(\S+)$/i.exec(authorizationHeader ?? '');
    if (!match) {
        throw unauthorized('Missing or malformed Authorization header: expected "Bearer <token>"');
    }
    let payload: string | jwt.JwtPayload;
    try {
        payload = jwt.verify(match[1], await getJwtSecret(db), { algorithms: ['HS256'] });
    } catch (err) {
        throw unauthorized('Invalid or expired token');
    }
    const sub = typeof payload === 'object' ? payload.sub : undefined;
    const id = typeof sub === 'string' && /^\d+$/.test(sub) ? Number(sub) : NaN;
    if (!Number.isSafeInteger(id) || id <= 0) {
        throw unauthorized('Invalid or expired token');
    }
    const user = await getUserByID(db, id);
    if (!user) {
        throw unauthorized('Invalid or expired token');
    }
    return toCurrentUser(user);
}

const getProfile = (user: CurrentUser): UserProfile => ({
    username: user.username,
    displayName: user.displayName,
    hasPin: user.hasPin,
});

const isConstraintError = (err: unknown): boolean => (err as { code?: string })?.code === 'SQLITE_CONSTRAINT';

/**
 * Signs up a user. Needs no token in either mode. Checks, in order: the body (400), the default user's PIN (409), then
 * whether the username is taken (409). In single-user mode, signing up would lock the default user out unless it
 * has a PIN to log in with, so that's required first.
 */
const createUser = async (db, body: unknown): Promise<Omit<UserProfile, 'hasPin'>> => {
    const fields = parseBody(body, ['username', 'pin', 'displayName']);
    const username = parseUsername(fields.username);
    const pin = parsePin(fields.pin);
    const displayName = fields.displayName === undefined ? username : parseDisplayName(fields.displayName);
    // before the transaction, so a slow hash doesn't hold up other requests
    const pinHash = await hashPin(pin);
    try {
        await withTransaction(db, async () => {
            if (await isSingleUserMode(db)) {
                const defaultUser = await getUserByUsername(db, DEFAULT_USERNAME);
                if (defaultUser?.pinHash === null) {
                    throw createError(409, 'Set a PIN for the default user before creating another user');
                }
            }
            if (await getUserByUsername(db, username)) {
                throw createError(409, `Username "${username}" is already taken`);
            }
            await insertUser(db, { username, displayName, pinHash });
        });
    } catch (err) {
        // two sign-ups for the same name at once: the unique index catches the second
        if (isConstraintError(err)) {
            throw createError(409, `Username "${username}" is already taken`);
        }
        throw err;
    }
    return { username, displayName };
}

/* Changes the caller's display name and/or PIN. Both are checked before either is written. */
const updateUser = async (db, user: CurrentUser, body: unknown): Promise<void> => {
    const fields = parseBody(body, ['displayName', 'pin']);
    if (fields.displayName === undefined && fields.pin === undefined) {
        throw createError(400, 'Provide displayName, pin or both');
    }
    const displayName = fields.displayName === undefined ? undefined : parseDisplayName(fields.displayName);
    const pin = fields.pin === undefined ? undefined : parsePin(fields.pin);
    const pinHash = pin === undefined ? undefined : await hashPin(pin);
    await withTransaction(db, async () => {
        if (displayName !== undefined) {
            await updateDisplayName(db, user.id, displayName);
        }
        if (pinHash !== undefined) {
            await updatePinHash(db, user.id, pinHash);
        }
    });
}

export {
    TOKEN_LIFETIME,
    isSingleUserMode,
    login,
    resolveUser,
    getProfile,
    createUser,
    updateUser,
    getJwtSecret,
    parseUsername,
    parsePin,
    parseDisplayName,
};

# Implementation Plan: User Profiles

Implements `specs/11-user-profiles/spec.md`. This adds a `Users` table, a `default` user, single-user mode, and the `/user` route with JWT login. The auth middleware built here is what Collections and User Data will use to protect their routes.

## Decisions

| Topic | Decision |
| --- | --- |
| Default user's PIN | `default` is created with no PIN (`pinHash` is `NULL`). `PUT /user` accepts `pin` as well as `displayName`, so any user, default included, can set or change their PIN. In single-user mode, `POST /user` answers `409` ("Set a PIN for the default user before creating another user") until `default` has a PIN. Without this rule, anyone signing up would switch the server to multi-user mode and lock `default` out: it would need a token, and couldn't log in. The rule matters more now that `POST /user` needs no token. _Decided while planning: the spec gives `default` no PIN and lets only the display name change._ |
| Single-user mode | Single-user mode is `SELECT COUNT(*) FROM Users` = 1. There's no delete endpoint, so "no one has ever created a user" and "only `default` exists" are the same thing. **If a delete endpoint is added later**, replace this with a stored flag in `Settings`. The check runs on every protected request (it's one indexed count), so there's no cached state to keep in sync. |
| Status codes | `401` with `WWW-Authenticate: Bearer` covers a missing, malformed, badly signed or expired token, a token for a user that no longer exists, and a failed login. `403` is reserved for "authenticated, but not the owner of this data", which Collections will need. _Decided while planning: the spec says 403 for a missing token._ |
| Tokens | Add the `jsonwebtoken` dependency (and `@types/jsonwebtoken`). Tokens are HS256 and expire after 30 days. The payload is `{ sub: <user id as string>, username }`. `verify` pins `algorithms: ['HS256']`. The client sends `Authorization: Bearer <token>`. There's no refresh endpoint: the client logs in again after 30 days. |
| Signing secret | Migration 6 creates a `Settings` table (`key TEXT PRIMARY KEY, value TEXT NOT NULL`) and stores `jwtSecret`: 32 random bytes from `node:crypto`, hex-encoded. Tokens therefore survive restarts, and each database (each test database too) has its own secret. `getJwtSecret(db)` reads it once and caches it per connection in a `WeakMap`, the same pattern as `util/transaction.ts`. To log everyone out, delete the row and restart: the service writes a new secret if the row is missing. |
| PIN format | A JSON **string** matching `^\d{4,8}$`. A JSON number gets `400`, because it would lose leading zeros: `hopeless_degen`'s PIN is `012345`. |
| PIN storage | `scrypt` from `node:crypto`, with a 16-byte random salt and a 32-byte key, stored as `scrypt$<salt hex>$<key hex>`. Checked with `timingSafeEqual`. Login against an unknown username, or a user with no PIN, still runs one scrypt against a dummy hash, so response time doesn't reveal which usernames exist. **Note:** a 4–8 digit PIN is only 10⁴–10⁸ possibilities. Hashing keeps PINs out of plaintext, but it won't stop an offline attack on a stolen DB. That's fine for a local household app (see "Out of scope"). |
| Usernames | `^[A-Za-z0-9_-]{3,32}$`. Stored as typed. The column is `UNIQUE COLLATE NOCASE`, so `Lenny_Face` conflicts with `lenny_face` (`409`), and login and lookups ignore case. `default` is just a row, so creating `DEFAULT` gets `409` from the same constraint. The username can't be changed (no endpoint), so the `username` claim in the token can't go stale. |
| Display names | A string, trimmed, 1–64 code points (`[...s].length`), and no control characters (`\p{Cc}`). Any other Unicode is allowed: the fixtures include `™` and `(づ｡◕‿‿◕｡)づ`. Optional on `POST /user`, where it defaults to the username. `default`'s display name is `Default User`. |
| Fixture display name `Holtzendorf&trade;` | `test/fixtures/README.md` is Markdown, where `&trade;` renders as `™`. The test fixture stores `Holtzendorf™`. _If the literal 18-character string was intended, change `test/fixtures/users.ts`: it's accepted either way._ |
| Body validation | Bodies must be JSON objects. Unknown keys get `400`, as `/media`'s strict query parsing does, so a typo like `displayname` isn't silently ignored. Each error message names the bad field. |
| `POST /user/login` | Body `{ username, pin }`. On success, `200 { token, username, displayName }`: the spec only asks for the token, but returning the profile too saves the client a call. Malformed body: `400`. Wrong credentials: `401` with one generic message for every case. Works in single-user mode too, for `default` once it has a PIN. |
| `GET /user` | `200 { username, displayName, hasPin }`. `hasPin` lets a client prompt the single-user owner to set a PIN before adding someone. Nothing else is exposed (no id, no hash). |
| `POST /user` | Body `{ username, pin, displayName? }`. Success: `201` with `Location: /user` and body `{ username, displayName }`. **It never needs a token, in either mode:** anyone who can reach the server can sign up (open registration). Any `Authorization` header is ignored. It does **not** log the new user in: the client calls `POST /user/login` next. _Decided after planning: the spec required a token outside single-user mode, which meant a logged-out person couldn't create their own account._ Order of checks: body (`400`), then the default-PIN rule (`409`), then the insert (`409` on a duplicate). The insert runs in `withTransaction`, and a `SQLITE_CONSTRAINT` from the unique index is also turned into `409`, in case of a race. |
| `PUT /user` | Body `{ displayName?, pin? }`, at least one of them. Success: `204`. It always edits the caller, so there's no way to name another user. |
| Single-user mode and tokens | In single-user mode, the `Authorization` header is ignored entirely, even a bad one, and the request acts as `default`, as the spec says. |
| Who the caller is | `authenticate` middleware sets `res.locals.user` (`{ id, username, displayName, hasPin }`). Using `res.locals` avoids augmenting Express's `Request` type. Collections will read the same thing. |
| Unauthenticated endpoints | `POST /user/login` and `POST /user`. `GET /user` and `PUT /user` need a token outside single-user mode. |
| Gating | `/user` is mounted behind `requireDatabase`, like `/media` and `/tags`, because the `Users` table only exists once the migration has run. |
| Migration 6 | Creates `Users` and `Settings`, inserts `default` and the JWT secret, and bumps `CURRENT_VERSION` to 6. Existing databases get the default user on their next start, which matches the spec's "on database creation" for every DB that exists today. |

### Schema (migration 6)

```sql
CREATE TABLE Users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    displayName TEXT NOT NULL,
    pinHash TEXT,                      -- NULL: no PIN set (only possible for default)
    createdAt INTEGER NOT NULL         -- ms since epoch
);
INSERT INTO Users (username, displayName, pinHash, createdAt) VALUES ('default', 'Default User', NULL, <now>);

CREATE TABLE Settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO Settings (key, value) VALUES ('jwtSecret', <64 hex chars>);
```

`default` gets id 1. Code finds it by `username = 'default'`, not by id.

---

## Steps

Steps 1 and 2 touch different files and run in parallel against the shared interfaces below. Steps 3 and 4 run in parallel once both are merged. Step 5 is the final check.

### Shared interfaces (fixed before any step starts)

```ts
// entity/user.ts
export type UserRow = { id: number, username: string, displayName: string, pinHash: string | null };
export type UserProfile = { username: string, displayName: string, hasPin: boolean };
export type CurrentUser = { id: number } & UserProfile;    // what authenticate puts on res.locals.user

// repository/users.ts (no transactions opened here: the caller uses withTransaction)
export const DEFAULT_USERNAME = 'default';
export const countUsers: (db) => Promise<number>;
export const getUserByID: (db, id: number) => Promise<UserRow | undefined>;
export const getUserByUsername: (db, username: string) => Promise<UserRow | undefined>;   // NOCASE match
export const insertUser: (db, user: { username: string, displayName: string, pinHash: string }) => Promise<number>;
export const updateDisplayName: (db, id: number, displayName: string) => Promise<void>;
export const updatePinHash: (db, id: number, pinHash: string) => Promise<void>;

// repository/settings.ts
export const getSetting: (db, key: string) => Promise<string | undefined>;
export const setSetting: (db, key: string, value: string) => Promise<void>;

// service/pinService.ts
export const hashPin: (pin: string) => Promise<string>;
export const verifyPin: (pin: string, pinHash: string | null) => Promise<boolean>;   // null runs the dummy hash and returns false

// service/userService.ts: every function throws http-errors with the statuses in Decisions
export const isSingleUserMode: (db) => Promise<boolean>;
export const login: (db, body: unknown) => Promise<{ token: string } & Omit<UserProfile, 'hasPin'>>;
export const resolveUser: (db, authorizationHeader: string | undefined) => Promise<CurrentUser>;  // used by authenticate
export const getProfile: (user: CurrentUser) => UserProfile;
export const createUser: (db, body: unknown) => Promise<Omit<UserProfile, 'hasPin'>>;
export const updateUser: (db, user: CurrentUser, body: unknown) => Promise<void>;
export const getJwtSecret: (db) => Promise<string>;
export const TOKEN_LIFETIME = '30d';
// validators, exported for unit tests
export const parseUsername, parsePin, parseDisplayName: (raw: unknown) => string;

// routes/middleware.ts (added)
export const authenticate: RequestHandler;   // sets res.locals.user, or throws 401 with WWW-Authenticate: Bearer
```

### Step 1: Schema, repository and services

**Files:** `repository/schema.ts`, `repository/users.ts` (new), `repository/settings.ts` (new), `entity/user.ts` (new), `service/pinService.ts` (new), `service/userService.ts` (new), `package.json` / `package-lock.json`.

1. `npm install jsonwebtoken` and `npm install -D @types/jsonwebtoken`.
2. Migration 6, as in the schema above, with a comment in the style of the existing ones. Bump `CURRENT_VERSION` to 6.
3. The repository functions. They're plain SQL, as in `repository/tags.ts`.
4. `pinService`: scrypt via `util.promisify(crypto.scrypt)`. The dummy hash is computed once at module load.
5. `userService`:
   - Validators and body parsing (reject non-objects and unknown keys).
   - `getJwtSecret` with its `WeakMap` cache, writing a new secret if the row is missing.
   - `resolveUser`:
     - Single-user mode: return `default` and ignore the header.
     - Otherwise: parse `Bearer <token>`, `jwt.verify` with pinned algorithms, then load the user by `Number(sub)`.
     - Any failure: `createError(401, ..., { headers: { 'WWW-Authenticate': 'Bearer' } })`. Check that the app's error handler sends `err.headers`. It doesn't today, so it needs `res.set(err.headers)` when they're present. That one-line change in `app.ts` belongs to Step 2.
   - `createUser` and `updateUser` with the rules in Decisions. Hash the PIN outside the transaction, so a slow scrypt doesn't hold the queue.

### Step 2: Routes, middleware and wiring

**Files:** `routes/user.ts` (new), `routes/middleware.ts`, `app.ts`.

1. `authenticate` in `routes/middleware.ts`: `res.locals.user = await resolveUser(await req.app.locals.db, req.get('Authorization'))`.
2. `routes/user.ts`:
   - `POST /login` and `POST /` (`res.location('/user').status(201).json(...)`) take no `authenticate`.
   - `GET /` and `PUT /` (`sendStatus(204)`) take `authenticate` as per-route middleware, not `router.use`, so a later route can't become protected or open by accident because of where it sits.
   - Leave a header comment listing which routes are open and why.
3. `app.ts`:
   - `app.use('/user', requireDatabase, userRouter)`.
   - In the error handler, apply `err.headers` when present, so `WWW-Authenticate` and similar headers are sent.
   - `express.json()` answers malformed JSON with a 400 already. Check that this still holds for `/user`.

### Step 3: Tests and fixtures

**Files:** `test/fixtures/users.ts` (new), `test/helpers/index.ts`, `test/unit/schema.test.ts`, `test/unit/userService.test.ts` (new), `test/integration/user.test.ts` (new).

1. `test/fixtures/users.ts`: the four users from `test/fixtures/README.md`, as `{ username, displayName, pin }`, with the PINs as strings.
2. Helpers:
   - `createFixtureUsers(app)`:
     1. `PUT /user { pin: DEFAULT_TEST_PIN }` (`'0000'`, exported) while still in single-user mode.
     2. `POST` each fixture user with no token. After the first one the server is in multi-user mode, so the later ones check that sign-up stays open.
   - `loginAs(app, username)`: returns the token.
   - `bearer(token)`: returns the header value.
   - Integration tests use `createTestApp({ sync: false })`: no images are needed.
3. **Unit tests:**
   - Migration 6 creates `default` with a `NULL` PIN and a 64-hex `jwtSecret`. A DB migrated to 5 and then to 6 gets the same.
   - Validators: the boundaries of each rule, and `012345` kept as a string.
   - `hashPin`/`verifyPin` round-trip, a wrong PIN, and `null`.
   - The stored `pinHash` never contains the PIN.
4. **Integration tests, single-user mode:**
   - `GET /user` with no header gives `default` / `Default User` / `hasPin: false`. So does a garbage `Authorization` header.
   - `PUT /user { displayName }` gives `204`, and the change shows up on `GET`.
   - `POST /user` before `default` has a PIN gives `409`, and the server stays in single-user mode.
   - `POST /user/login` as `default` gives `401` before the PIN is set and `200` after.
5. **Integration tests, multi-user mode** (after `createFixtureUsers`):
   - **No or bad token:** these all give `401` and `WWW-Authenticate: Bearer`.
     - `GET` and `PUT /user` with no token.
     - A malformed header (`Token x`, `Bearer`).
     - A token signed with another secret.
     - An expired token, signed in the test with the DB's secret and `expiresIn: -1`.
     - An `alg: none` token.
   - **Login:** each fixture user logs in, and `GET /user` returns their exact `displayName`, which checks Unicode round-trips (`™`, the kaomoji, `ANimu!!>_<`).
   - Login with a wrong PIN, an unknown user, or `12345` for `012345` gives `401`. All three have the same body.
   - Login with `LENNY_FACE` works.
   - A numeric `pin` gives `400`. A missing field gives `400`.
   - **`POST /user` validation:** these all give `400`.
     - A username with a space, `.` or non-ASCII character, or with 2 or 33 characters.
     - A PIN with 3 or 9 digits, or with letters.
     - An empty display name, a whitespace-only one, or one with 65 code points.
     - A control character in the display name.
     - An unknown key.
     - A non-object body.
   - **Duplicates:** an exact duplicate, a different-case duplicate, and `DEFAULT` give `409`.
   - **`POST /user` success:** with no token, and also with an invalid one (which is ignored), it gives `201`, `Location: /user`, and the body. `displayName` defaults to the username when omitted. The new user can log in straight away.
   - **`PUT /user`:**
     - Changes only the caller's display name; the other fixture users are unchanged.
     - A PIN change takes effect: the old PIN gets `401` and the new one `200`.
     - An empty body gives `400`.
   - **Gating:** while `ready` is pending (`deferred()`), `GET /user`, `POST /user` and `POST /user/login` give `503`.
6. `npm test` passes in full, three runs in a row.

### Step 4: Documentation

**Files:** `README.md`.

1. Replace the `#### /profile` stub with `#### /user`, covering:
   - Single-user mode and the default-PIN rule.
   - The `Authorization: Bearer` header.
   - The four endpoints with their bodies and status codes.
   - 30-day token expiry.
   - Which endpoints are open (`POST /user`, `POST /user/login`), and the note that registration is open to anyone who can reach the server.
2. Add the `/user` rows to the "All Endpoints" table.
3. In "Planned Features", mark User profiles ✅ and link the spec.

### Step 5: Verification (main session)

1. Run `npx tsc -p tsconfig.json --noEmit` and the test tsconfig check, then `npm test` (three runs).
2. Review the auth code by hand for:
   - Pinned JWT algorithms.
   - `timingSafeEqual` on equal-length buffers.
   - No PIN or hash in any response or log line.
   - The single-user check running per request, not cached.
3. Start the real server once against a copy of `db/media.sqlite3` to confirm migration 6 applies to an existing database and `GET /user` answers.
4. Write `summary.md`.

---

## Subagents

Progress is tracked live in `specs/11-user-profiles/progress.md`: model and effort, start and finish times, duration and tokens per task, then totals. The final write-up goes to `specs/11-user-profiles/summary.md`.

| Step | Model / effort | Runs | Why |
| --- | --- | --- | --- |
| 1: Schema, repository, services | Sonnet / high | parallel with 2 | Security-sensitive details (scrypt, constant-time compare, JWT verification), but well specified above. |
| 2: Routes, middleware, wiring | Sonnet / medium | parallel with 1 | Small and mechanical against the fixed interfaces. |
| 3: Tests and fixtures | Sonnet / high | after 1 and 2, parallel with 4 | The most code, and the step most likely to find bugs. |
| 4: README | Haiku / low | after 1 and 2, parallel with 3 | Documentation only. |
| 5: Verification and review | Main session (Opus) | last | Needs the full context, and does the auth review. |

---

## Out of scope / follow-ups

- **Brute-force throttling on `/user/login`.** A 4-digit PIN falls to 10,000 requests. Recommended follow-up: an in-memory lockout, for example 5 failures per username, then 30 seconds of `429`. It isn't in the spec, so it isn't built here.
- **Open registration.** Anyone who can reach the server can create an account. That's acceptable for local use. If ICB is ever deployed somewhere it matters, gate sign-up behind an admin role (an `isAdmin` flag, with `default` as admin) or an invite code. Sign-up also needs throttling then, like login.
- **Network exposure.** The server listens on all interfaces with open CORS and plain HTTP, so PINs and tokens cross the LAN unencrypted. That's acceptable for local use. Bind to `127.0.0.1` if that's the only intended client.
- **Deleting users**, and with it switching single-user detection to a stored flag (see Decisions).
- **Ownership checks (`403`)** arrive with Collections, using `res.locals.user`.

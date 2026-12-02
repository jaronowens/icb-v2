# Summary: User Profiles

Implements `specs/11-user-profiles/spec.md`, following `implementation.md`. The per-task log is in `progress.md`.

## What was built

- **Migration 6** (`repository/schema.ts`, `CURRENT_VERSION` 6):
  - A `Users` table (`username` is `UNIQUE COLLATE NOCASE`, PINs are stored as `pinHash`).
  - The `default` user: no PIN, display name `Default User`.
  - A `Settings` key/value table, holding a random 64-hex `jwtSecret` per database.
- **Services:**
  - `service/pinService.ts`: scrypt PIN hashing with a random salt, and a constant-time compare. A dummy hash runs for unknown users and for users with no PIN, so response times don't reveal which usernames exist.
  - `service/userService.ts`:
    - Validation, and single-user detection (exactly one user), checked on every request.
    - JWTs: HS256, 30-day expiry, verified with the algorithm pinned.
    - `login`, `resolveUser`, `createUser` and `updateUser`.
- **Repositories:** `repository/users.ts` and `repository/settings.ts`.
- **Routes** (`routes/user.ts`, mounted behind `requireDatabase`):
  - `POST /user/login`: open.
  - `POST /user`: open in both modes, as decided after planning.
  - `GET /user` and `PUT /user`: protected by the new `authenticate` middleware (`routes/middleware.ts`). It puts the caller on `res.locals.user` for Collections to use later.
- **`app.ts`:** the error handler now sends headers attached to an error, such as `WWW-Authenticate: Bearer` on a 401.
- **Dependencies:** `jsonwebtoken` ^9.0.3 and `@types/jsonwebtoken` (dev).
- **README:** a `/user` section, rows in the endpoints table, and User profiles marked ✅.

### Where it differs from the spec (all agreed during planning)

| Spec | Built | Why |
| --- | --- | --- |
| `default` has no PIN; `PUT /user` changes only the display name | `PUT /user` also sets `pin`. In single-user mode, `POST /user` answers `409` until `default` has a PIN. | Otherwise the first sign-up would lock `default` out for good. |
| `403` without a valid token | `401` with `WWW-Authenticate: Bearer` | HTTP convention. `403` is kept for Collections' ownership checks. |
| `POST /user` needs a token outside single-user mode | Open in both modes | Changed by you after planning: a logged-out person couldn't otherwise create an account. |
| Login responds with the token | `{ token, username, displayName }` | Saves the client a `GET /user`. |
| `GET /user` returns username and display name | It also returns `hasPin` | Lets a client prompt the single-user owner to set a PIN. |

## Tests

- 88 new tests, for 365 in total. All pass, three runs in a row, and `tsc` is clean for the app and the tests.
  - `test/integration/user.test.ts` (59 tests):
    - Single-user mode and the switch to multi-user mode.
    - Every 401 path: no token, a malformed header, a foreign secret, an expired token, `alg: none`, HS512, and a user that doesn't exist.
    - Login with each fixture user, including exact Unicode display names and the leading-zero PIN `012345`.
    - Validation boundaries, and case-insensitive duplicates.
    - Concurrent duplicate sign-ups (one 201, one 409).
    - `PUT` that is all-or-nothing, and 503 while the database is starting or has failed.
  - `test/unit/userService.test.ts` (25 tests): the validators, PIN hashing, and caching and regenerating the secret.
  - `test/unit/schema.test.ts`: 4 migration-6 tests, and the table list updated.
- The fixture users from `test/fixtures/README.md` are in `test/fixtures/users.ts`. `createFixtureUsers(app)` sets the default PIN (`'0000'`) and then signs up all four. `photo_taker91`'s display name is stored as `Holtzendorf™`.
- Migration 6 was also run against a **copy** of `db/media.sqlite3`. It went from version 5 to 6 and kept all 699 Media rows, and setting a PIN, signing up, logging in and resolving a token all worked. The real database hasn't been touched; it migrates on the next `npm start`.

## Bugs found and fixed

- **No bugs in the app code.** Main session reviews after each step needed no changes.
- **One expected test break:** `schema.test.ts` hard-coded the table list, and migration 6 added two tables. Fixed in Step 3.
- **Documentation fix:** the first draft of the README section said collections already belong to users. It was reworded.

## Follow-ups (not built)

- **Login and sign-up throttling.** A 4-digit PIN falls to 10,000 requests.
- **Revoking tokens.** Changing a PIN doesn't invalidate existing tokens, which stay valid until they expire. To log everyone out, delete the `jwtSecret` row in `Settings`, then restart.
- **Open registration.** Before any non-local deployment, add an admin role or invite codes. The same applies to binding to `127.0.0.1` and to CORS: the server listens on all interfaces with open CORS over plain HTTP.
- **Deleting users.** If a delete endpoint is added, single-user detection must move to a stored flag.
- **Ownership checks (`403`)** come with Collections, using `res.locals.user`.

## Effort

| Step | Model / effort | Duration | Tokens |
| --- | --- | --- | --- |
| 1: Schema, repository, services | Sonnet / high | 2m 39s | 65,376 |
| 2: Routes, middleware, wiring | Sonnet / medium | 30s | 43,797 |
| 3: Tests and fixtures | Sonnet / high | 5m 47s | 101,678 |
| 4: README | Haiku / low | 20s | 50,966 |
| 5: Verification and review | Main session (Opus 5.5) | ~9m, alongside Steps 3–4 | not reported separately |
| **Total (subagents)** | | **9m 16s** | **261,817** |

Wall-clock time: about 12 minutes (21:09–21:21).

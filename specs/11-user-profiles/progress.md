# Progress: User Profiles

Plan: `specs/11-user-profiles/implementation.md`. Times are local.

| Task | Model / effort | Status | Started | Finished | Duration | Tokens |
| --- | --- | --- | --- | --- | --- | --- |
| Step 1: schema, repository, services | Sonnet / high | done | 2026-12-01 21:09 | 2026-12-01 21:12 | 2m 39s | 65,376 |
| Step 2: routes, middleware, wiring | Sonnet / medium | done | 2026-12-01 21:09 | 2026-12-01 21:10 | 30s | 43,797 |
| Step 3: tests and fixtures | Sonnet / high | done | 2026-12-01 21:13 | 2026-12-01 21:18 | 5m 47s | 101,678 |
| Step 4: README | Haiku / low | done | 2026-12-01 21:13 | 2026-12-01 21:13 | 20s | 50,966 |
| Step 5: verification and review | Main session (Opus 5.5) | done | 2026-12-01 21:12 | 2026-12-01 21:21 | ~9m (alongside Steps 3 and 4) | not reported separately: part of the main session |

**Total, Steps 1–4 (subagents):** 9m 16s of agent time, 261,817 tokens. Wall-clock time from 21:09 to 21:21 was about 12 minutes, including the main session's reviews and Step 5.

## Log
- 21:09: Steps 1 and 2 started in parallel.
- 21:10: Step 2 done.
  - Added `authenticate` in `routes/middleware.ts` and `routes/user.ts`: `POST /login` and `POST /` are open, `GET /` and `PUT /` use per-route `authenticate`.
  - `app.ts` mounts `/user` behind `requireDatabase`, and the error handler now sends `err.headers`.
  - `tsc` shows only the expected "cannot find module `../service/userService`" errors until Step 1 lands. No deviations.
- 21:12: Step 1 done.
  - Added migration 6 (`Users`, `Settings`, the default user, `jwtSecret`), `repository/users.ts`, `repository/settings.ts`, `entity/user.ts`, `service/pinService.ts` and `service/userService.ts`, and the `jsonwebtoken` dependency.
  - `tsc` is clean, including Step 2's files. Tests: 276 passing, 1 failing.
  - The failure is `schema.test.ts`, which hard-codes the table list without `Settings` and `Users`. It's expected, and Step 3 owns it.
  - **Deviations:**
    - `createUser` hashes the PIN before the 409 checks: the hash stays outside the transaction, and a request that gets a 409 costs one scrypt.
    - Login also checks the PIN's format (400 for a malformed PIN); a well-formed wrong PIN gets 401.
    - The JWT secret is cached as a promise, so two concurrent first calls can't write two secrets.
    - The `Bearer` scheme matches case-insensitively.
- 21:12: Main session review of Steps 1 and 2:
  - Checked: JWT algorithms pinned to HS256; `timingSafeEqual` runs only on equal-length buffers; a dummy scrypt runs for unknown users; the single-user check runs on every request; no PIN or hash reaches a response.
  - No changes needed.
- 21:13: Steps 3 and 4 started in parallel.
- 21:13: Step 4 done.
  - Added the `/user` section and four rows to the endpoints table, and marked User profiles ✅.
  - Main session reworded the section's first paragraph, which claimed collections already belong to users.
- 21:15: Main session check (Step 5, item 3): ran migration 6 on a copy of `db/media.sqlite3` (scratchpad; the real DB wasn't touched).
  - The schema went from 5 to 6 and all 699 Media rows were kept.
  - `default` was created with a `NULL` PIN, and `jwtSecret` is 64 hex characters.
  - The full flow worked against the copy: set the default PIN, sign up `Someone`, log in as `someone` (case-insensitive), and resolve the token.
- 21:18: Step 3 done.
  - Added `test/fixtures/users.ts` and the helpers `DEFAULT_TEST_PIN`, `createFixtureUsers`, `loginAs` and `bearer`.
  - Fixed the `schema.test.ts` table list and added 4 migration-6 tests, plus `unit/userService.test.ts` (25 tests) and `integration/user.test.ts` (59 tests).
  - 88 new tests in all, and no app bugs found.
- 21:19: Main session verification:
  - `tsc` is clean for both the app and the tests.
  - `npm test` passed three runs in a row (365 passing, 0 failing, about 21s each).
  - Skimmed the test list against the plan: every case in Step 3 is covered.
- 21:21: `summary.md` written.

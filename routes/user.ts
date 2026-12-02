import { Router } from 'express';
import { authenticate } from './middleware';
import { login, createUser, getProfile, updateUser } from '../service/userService';

// Behind requireDatabase (see app.ts). Authentication is per-route (not router.use), so a route can't become
// protected or open by accident because of where it sits.
//
// Open routes (no authenticate):
// - POST /login: it is how a client gets a token.
// - POST /: sign-up stays open, so new users can register without already having an account.
// Protected routes (authenticate): GET / and PUT /, which act on the current user.
const router = Router();

/* Log in with { username, pin }: answers 200 { token, username, displayName }. */
router.post('/login', async (req, res) => {
    const db = await req.app.locals.db;
    res.json(await login(db, req.body));
});

/* Sign up with { username, displayName, pin }: 201 { username, displayName }. */
router.post('/', async (req, res) => {
    const db = await req.app.locals.db;
    // req.body is undefined without a JSON body; the service rejects it with a 400
    const result = await createUser(db, req.body);
    res.location('/user').status(201).json(result);
});

/* GET the current user's profile: { username, displayName, hasPin }. */
router.get('/', authenticate, (req, res) => {
    res.json(getProfile(res.locals.user));
});

/* Update the current user's displayName and/or pin. */
router.put('/', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    await updateUser(db, res.locals.user, req.body);
    res.sendStatus(204);
});

export default router;

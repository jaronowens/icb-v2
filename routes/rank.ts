import { Router } from 'express';
import { authenticate, parseId } from './middleware';
import {
    getMatchup, recordComparison, listComparisons, undoLatest, listTagAffinities,
    getRankExclusions, putRankExclusions, rebuild, getAgreement,
} from '../service/rankService';
import { getNodesWithIncludes } from '../service/mediaService';
import { mergedSearchQuery } from '../service/savedSearchService';
import type { Matchup } from '../api-types/rank';

// Behind requireDatabase (see app.ts). Authentication is per-route (not router.use), so a route can't become
// protected or open by accident because of where it sits. Tag ranking (specs/trueskill): all data is the caller's own.
//
// Open routes: none.
// Protected routes (authenticate): all of them.
// - GET /matchup: two media to compare, from a pool narrowed by GET /media filters or ?search=<saved search id>.
// - POST /comparisons, GET /comparisons, DELETE /comparisons/latest: record, list and undo answers.
// - GET /tags: the caller's tag affinities.
// - GET /exclusions, PUT /exclusions: the tags and namespaces left out of ranking.
// - POST /rebuild: replay every comparison now.
// - GET /agreement: how well rank scores follow the caller's star ratings.
// None of them change views, chances or picks: the comparison app sends those through PATCH /user/media.
const router = Router();

/*
 * GET a matchup: { left, right, winProbability }. The query takes the GET /media filters, `search` (a saved search,
 * with the other filters laid over it), and `include` / `apps` for the two nodes. 409 if no pair can be made.
 */
router.get('/matchup', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    const user = res.locals.user;
    const { include, apps, search, ...filters } = req.query as Record<string, unknown>;
    const rawIncludes = Object.fromEntries(Object.entries({ include, apps }).filter(([, value]) => value !== undefined));
    const pool = search === undefined ? filters : await mergedSearchQuery(db, user, parseId(String(search)), filters);
    const matchup = await getMatchup(db, user, pool);
    const [left, right] = await getNodesWithIncludes(db, user, [matchup.left, matchup.right], rawIncludes);
    res.json({ left, right, winProbability: matchup.winProbability } satisfies Matchup);
});

/* Record an answer: { left, right, result }. 201 with the stored comparison. */
router.post('/comparisons', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    res.status(201).json(await recordComparison(db, res.locals.user, req.body));
});

/* GET the caller's comparisons, newest first: ?count=<n> (default 50). */
router.get('/comparisons', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    res.json(await listComparisons(db, res.locals.user, req.query));
});

/* Undo the caller's newest comparison. 200 with the removed comparison, 404 if there's none. */
router.delete('/comparisons/latest', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    res.json(await undoLatest(db, res.locals.user));
});

/* GET tag affinities: ?count=<n>&order=confident|affinity|uncertain&reverse=true|false. */
router.get('/tags', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    res.json(await listTagAffinities(db, res.locals.user, req.query));
});

/* GET the caller's exclusions: { patterns }. */
router.get('/exclusions', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    res.json(await getRankExclusions(db, res.locals.user));
});

/* Replace the caller's exclusions with { patterns } and rebuild. 204. */
router.put('/exclusions', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    await putRankExclusions(db, res.locals.user, req.body);
    res.sendStatus(204);
});

/* Replay every comparison of the caller now. 204. */
router.post('/rebuild', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    await rebuild(db, res.locals.user);
    res.sendStatus(204);
});

/* GET how well rank scores agree with the caller's star ratings: ?count=<n> (default 10). */
router.get('/agreement', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    res.json(await getAgreement(db, res.locals.user, req.query));
});

export default router;

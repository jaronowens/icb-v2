/*
 * UserMedia: a user's rating, reaction, views, chances and picks per media (specs/13-user-data, specs/14-chances).
 * A pair with no row reads as unrated, no reaction and 0 for every counter, so callers fill the gaps. Only
 * service/userMediaService.ts writes here.
 * None of these open a transaction: the caller runs writes inside withTransaction.
 */
import { chunk } from '../util/chunk';
import { Reaction } from '../entity/userData';

type UserMediaRow = {
    userID: number,
    mediaID: number,
    rating: number | null,
    reaction: Reaction | null,
    views: number,
    chances: number,
    picks: number,
    createdAt: number,
    updatedAt: number,
};

/**
 * What one write changes. `rating` and `reaction` are set when present (null clears them); `incViews`, `incChances`
 * and `incPicks` are added to the stored counters. A field that's left out is unchanged.
 */
type UserMediaFields = {
    rating?: number | null,
    reaction?: Reaction | null,
    incViews?: number,
    incChances?: number,
    incPicks?: number,
};

/* The rows `userID` has for `mediaIDs`, in no particular order. Media with no row are left out. */
const getUserMediaRows = async (db, userID: number, mediaIDs: number[]): Promise<UserMediaRow[]> => {
    const rows: UserMediaRow[] = [];
    for (const ids of chunk(mediaIDs)) {
        rows.push(...await db.all(
            `SELECT userID, mediaID, rating, reaction, views, chances, picks, createdAt, updatedAt
             FROM UserMedia
             WHERE userID = ? AND mediaID IN (${ids.map(() => '?').join(', ')})`,
            [userID, ...ids]
        ));
    }
    return rows;
}

/**
 * Creates the row or changes the fields present in `fields`, in one statement. Counters are added in SQL
 * (`views = views + n`), so they never depend on a value read earlier. `createdAt` keeps the first write's time.
 * Only fixed SQL text is interpolated: every value is bound.
 */
const upsertUserMedia = async (db, userID: number, mediaID: number, fields: UserMediaFields, now: number): Promise<void> => {
    // the inserted row doubles as the carrier for the new values: a counter's insert value is its increment
    const insertValues = [
        userID, mediaID, fields.rating ?? null, fields.reaction ?? null, fields.incViews ?? 0, fields.incChances ?? 0,
        fields.incPicks ?? 0, now, now,
    ];
    const updates: string[] = ['updatedAt = excluded.updatedAt'];
    if (fields.rating !== undefined) {
        updates.push('rating = excluded.rating');
    }
    if (fields.reaction !== undefined) {
        updates.push('reaction = excluded.reaction');
    }
    if (fields.incViews !== undefined) {
        updates.push('views = UserMedia.views + excluded.views');
    }
    if (fields.incChances !== undefined) {
        updates.push('chances = UserMedia.chances + excluded.chances');
    }
    if (fields.incPicks !== undefined) {
        updates.push('picks = UserMedia.picks + excluded.picks');
    }
    await db.run(
        `INSERT INTO UserMedia (userID, mediaID, rating, reaction, views, chances, picks, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (userID, mediaID) DO UPDATE SET ${updates.join(', ')}`,
        insertValues
    );
}

/* Removes every user's rows for a media node. For when the Media row is deleted. */
const deleteUserMediaForMedia = async (db, mediaID: number): Promise<void> => {
    await db.run('DELETE FROM UserMedia WHERE mediaID = ?', [mediaID]);
}

/* Removes all of one user's rows. For when the user is deleted. */
const deleteUserMediaForUser = async (db, userID: number): Promise<void> => {
    await db.run('DELETE FROM UserMedia WHERE userID = ?', [userID]);
}

export {
    UserMediaRow,
    UserMediaFields,
    getUserMediaRows,
    upsertUserMedia,
    deleteUserMediaForMedia,
    deleteUserMediaForUser,
};

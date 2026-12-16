/* UserProfile (GET /user: what a user may see of themselves) is a wire type, in api-types/user.ts. */
import type { UserProfile } from '../api-types/user';

/* A row of the Users table. pinHash is null until a PIN is set (only the default user can lack one). */
type UserRow = {
    id: number;
    username: string;
    displayName: string;
    pinHash: string | null;
};

/* The caller, as the authenticate middleware puts it on res.locals.user. */
type CurrentUser = { id: number } & UserProfile;

export { UserRow, UserProfile, CurrentUser };

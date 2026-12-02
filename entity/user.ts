/* A row of the Users table. pinHash is null until a PIN is set (only the default user can lack one). */
type UserRow = {
    id: number;
    username: string;
    displayName: string;
    pinHash: string | null;
};

/* GET /user: what a user may see of themselves. hasPin lets a client prompt for one. */
type UserProfile = {
    username: string;
    displayName: string;
    hasPin: boolean;
};

/* The caller, as the authenticate middleware puts it on res.locals.user. */
type CurrentUser = { id: number } & UserProfile;

export { UserRow, UserProfile, CurrentUser };

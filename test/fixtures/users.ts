/*
 * The users from "Test Users" in test/fixtures/README.md, for the /user tests. PINs are strings: a number would lose
 * hopeless_degen's leading zero. `createFixtureUsers` (see test/helpers/index.ts) signs them up.
 * Holtzendorf's display name is written as ™ here: the README's `&trade;` is Markdown for the same character.
 */
type FixtureUser = { username: string, displayName: string, pin: string };

const FIXTURE_USERS: FixtureUser[] = [
    { username: 'screenshot-lover', displayName: 'Thunder2.0', pin: '1234' },
    { username: 'photo_taker91', displayName: 'Holtzendorf™', pin: '56789' },
    { username: 'hopeless_degen', displayName: 'ANimu!!>_<', pin: '012345' },
    { username: 'lenny_face', displayName: '(づ｡◕‿‿◕｡)づ', pin: '6789012' },
];

export { FIXTURE_USERS, FixtureUser };

Before we add Collections, it makes sense to first add user profiles, so that collections can be connected to specific users. ICB is currently envisioned as a single-user application, but it makes sense to set up a profile system to associate that user with in case people want to do multi-user setups on the same computer.

Login will be managed client-side via a simple JSON web token stored in `localStorage`. Routes that allow a user to modify protected user data will need to have a token that matches the owner of the data that's being modified. (To date, none of the routes we've written have needed protection.)

### The Default User
On database creation, the database should be initialized with one user, `default`. If no one has ever created a user in the database, ICB should be considered as being used in "single user" mode. In this mode, no tokens are required, and requests that come to protected nodes should be considered as being made by the default user.

## Spec

Add a new table, `Users`, which houses user information.
- username (alphanumeric string + underscores and hyphens), unique
- display name (string)
- PIN (numeric, at least 4 digits but not more than 8)

Add a new route, `/user`, that allows for login and creation of new users. If the server is not in "single user" mode, all endpoints under this route except `POST /user/login` require a successful authentication header token, or they respond `403`.

- `POST /user/login` expects a JSON body with a valid username/PIN combo. If the credentials match a user in the database, the endpoint should respond with the token.
- `GET /user` when logged in returns information on the user you are logged in as (or the default user when in single-user mode).
    - username
    - display name
    - *This will return more information once collections and user data are implemented.*
- `POST /user` creates a new user in the database and returns `201` if the user was successfully created. Responds `400` for invalid data and `409` for a duplicate username.
- `PUT /user` allows the logged-in user to change their display name. Returns `204` on a successful edit.

## Acceptance

- A new table, Users, is in the database and the default user is in place.
- The routes listed in the spec all function as outlined.
- Test cases are written that use the new test users in test/fixtures/README.md.
# Chess.xox

A real-time two-player chess game. The server validates moves and clocks, shows captured material and material advantage, and stores Elo ratings for registered players.

## Run locally

```sh
npm install
npm start
```

## Account and deployment setup

Accounts use email and password for sign-up and login. The display name is separate from the email and is only the name shown on the account profile; it is not used to log in. Only logged-in accounts can create or join games. New accounts start at 800 Elo, and ratings and game counts are stored in PostgreSQL.

Configure these server environment variables before deploying:

- `DATABASE_URL` — PostgreSQL connection string. The server creates the accounts table on startup.
- `SESSION_SECRET` — a long, stable random secret used to sign login sessions. Keep it private; changing it invalidates existing sessions.
- `DATABASE_SSL=true` — optional, enable if your PostgreSQL provider requires SSL.
- `PUBLIC_SERVER_URL` — optional backend URL when the web page is hosted on another origin, without a trailing slash.
- `FRONTEND_ORIGIN` — optional exact origin of a separately hosted frontend when using `PUBLIC_SERVER_URL`; this origin is allowed to call the account API.

The signup endpoint hashes passwords with bcrypt before storing them. Email is normalized to lowercase. Passwords must be 10–72 characters, and display names may be 1–32 characters. Keep `SESSION_SECRET` configured in production so account sessions remain valid after server restarts.

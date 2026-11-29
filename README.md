# Chess.xox

A real-time two-player chess game. The server validates moves and clocks, shows captured material and material advantage, and can save player usernames and Elo ratings with Google sign-in.

## Run locally

```sh
npm install
npm start
```

The game works for guest play without account configuration. To enable Google accounts and persistent ratings, configure a PostgreSQL database and the following server environment variables:

- `DATABASE_URL` — PostgreSQL connection string.
- `GOOGLE_CLIENT_ID` — OAuth 2.0 Web client ID from Google Cloud Console. Add the website origin to the OAuth client's Authorized JavaScript origins.
- `SESSION_SECRET` — a long, stable random secret used to sign login sessions; keep it private and do not change it unless you want to invalidate all sessions.
- `PUBLIC_SERVER_URL` — optional public URL of this game server if the web page is hosted on a different origin (for example, GitHub Pages); do not include a trailing slash.
- `DATABASE_SSL=true` — optional, enable if your PostgreSQL provider requires SSL.

The server creates the player table and unique username index on startup. A new Google account starts at 800 Elo and chooses a username before playing. Elo and game counts are updated when a game ends. Existing guests can still play, but their ratings are temporary and reset when the server restarts.

In Google Cloud Console, configure the OAuth consent screen and create a Web application OAuth client. Set the exact hosted-site origin as an authorized JavaScript origin. Add the server's environment variables in the hosting provider before deploying.

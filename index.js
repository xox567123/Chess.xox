const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const { Chess } = require('chess.js');
const { OAuth2Client } = require('google-auth-library');
const { Pool } = require('pg');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
  transports: ['websocket', 'polling']
});
const PORT = process.env.PORT || 3000;
const rooms = new Map();
const guestRatings = new Map();
const pool = process.env.DATABASE_URL ? new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined
}) : null;
const oauthClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);
const sessionSecret = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';

async function initializeDatabase() {
  if (!pool) return;
  await pool.query(`CREATE TABLE IF NOT EXISTS chess_players (
    google_sub TEXT PRIMARY KEY,
    username TEXT NOT NULL DEFAULT '',
    rating INTEGER NOT NULL DEFAULT 800,
    games INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS chess_players_username_lower_idx ON chess_players (LOWER(username)) WHERE username <> \'\'');
}

function signSession(sub) {
  const payload = Buffer.from(JSON.stringify({ sub, exp: Date.now() + 30 * 24 * 60 * 60 * 1000 })).toString('base64url');
  const signature = crypto.createHmac('sha256', sessionSecret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function verifySession(token) {
  if (typeof token !== 'string') return null;
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra) return null;
  const expected = crypto.createHmac('sha256', sessionSecret).update(payload).digest();
  let supplied;
  try { supplied = Buffer.from(signature, 'base64url'); } catch (_error) { return null; }
  if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return data.sub && data.exp > Date.now() ? String(data.sub) : null;
  } catch (_error) { return null; }
}

async function getAccount(sub) {
  if (!pool) return null;
  const result = await pool.query('SELECT google_sub, username, rating, games FROM chess_players WHERE google_sub = $1', [sub]);
  return result.rows[0] || null;
}

app.use(express.json({ limit: '32kb' }));
app.post('/auth/google', async (req, res) => {
  if (!pool || !GOOGLE_CLIENT_ID) return res.status(503).json({ error: 'Google sign-in is not configured on the game server yet.' });
  try {
    const ticket = await oauthClient.verifyIdToken({ idToken: String(req.body.credential || ''), audience: GOOGLE_CLIENT_ID });
    const profile = ticket.getPayload();
    if (!profile || !profile.sub) return res.status(401).json({ error: 'Google could not verify this sign-in.' });
    await pool.query('INSERT INTO chess_players (google_sub) VALUES ($1) ON CONFLICT (google_sub) DO NOTHING', [profile.sub]);
    const account = await getAccount(profile.sub);
    res.json({ token: signSession(profile.sub), needsUsername: !account.username, username: account.username || null, rating: account.rating, games: account.games });
  } catch (error) {
    console.error('Google sign-in failed:', error.message);
    res.status(401).json({ error: 'Google sign-in failed. Please try again.' });
  }
});

app.post('/auth/username', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Account storage is not configured on the game server yet.' });
  const sub = verifySession(req.body.token);
  if (!sub) return res.status(401).json({ error: 'Please sign in with Google again.' });
  const username = String(req.body.username || '').trim();
  if (!/^[A-Za-z0-9_]{3,16}$/.test(username)) return res.status(400).json({ error: 'Choose a username with 3–16 letters, numbers, or underscores.' });
  try {
    const account = await getAccount(sub);
    if (!account) return res.status(401).json({ error: 'Please sign in with Google again.' });
    if (account.username) return res.status(409).json({ error: 'Your username has already been set.' });
    await pool.query('UPDATE chess_players SET username = $1 WHERE google_sub = $2 AND username = \'\'', [username, sub]);
    const updated = await getAccount(sub);
    res.json({ token: signSession(sub), username: updated.username, rating: updated.rating, games: updated.games });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'That username is already taken. Try another one.' });
    console.error('Saving username failed:', error.message);
    res.status(500).json({ error: 'Could not save your username. Please try again.' });
  }
});

app.get('/auth/me', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Account storage is not configured.' });
  const sub = verifySession(req.get('Authorization')?.replace(/^Bearer\s+/i, ''));
  if (!sub) return res.status(401).json({ error: 'Your sign-in has expired.' });
  try {
    const account = await getAccount(sub);
    if (!account) return res.status(401).json({ error: 'Your account could not be found.' });
    res.json({ username: account.username, rating: account.rating, games: account.games });
  } catch (_error) { res.status(500).json({ error: 'Could not load your profile.' }); }
});

// The game UI is served with an account panel and a live captured-material summary.
app.get(['/', '/index.html'], (_req, res) => {
  let html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const featureMarkup = `
    <section class="card home account-card" aria-label="Player account">
      <h2>Player account</h2>
      <p class="hint">Sign in with Google to choose a username and keep your Elo between visits.</p>
      <div id="google-signin-button"></div>
      <p id="account-status" class="hint" role="status" aria-live="polite">Google sign-in is available when the game server is configured.</p>
      <form id="username-form" hidden>
        <label for="username-input">Choose a username (3–16 letters, numbers, or underscores)</label>
        <input id="username-input" maxlength="16" autocomplete="username" pattern="[A-Za-z0-9_]{3,16}" required>
        <button class="button primary wide" type="submit">Save username</button>
      </form>
      <div id="account-profile" class="account-profile" hidden></div>
      <button id="sign-out" class="button secondary" type="button" hidden>Sign out</button>
    </section>`;
  const featureStyle = `
    .account-card { max-width: 560px; margin: 0 auto 14px; }
    .account-profile { padding: 10px 12px; border-radius: 9px; background: #101a21; font-weight: 700; }
    #google-signin-button { margin: 12px 0; }
    .material-display { grid-column: 1; display: grid; gap: 7px; padding: 10px 12px; border: 1px solid #344653; border-radius: 10px; background: #101a21; }
    .material-row { display: flex; justify-content: space-between; align-items: center; gap: 10px; min-height: 25px; }
    .material-captured { color: #d3e1e9; letter-spacing: .12em; overflow-wrap: anywhere; }
    .material-advantage { color: #8be0b2; font-weight: 800; white-space: nowrap; }
    @media (max-width: 760px) { .material-display { grid-column: 1; } }
  `;
  const featureScript = `
    <script>
      (() => {
        const clientId = document.querySelector('meta[name="google-client-id"]')?.content || '';
        const api = '${process.env.PUBLIC_SERVER_URL || ''}';
        const endpoint = (path) => (api || window.location.origin) + path;
        const status = document.getElementById('account-status');
        const usernameForm = document.getElementById('username-form');
        const profile = document.getElementById('account-profile');
        const signOut = document.getElementById('sign-out');
        let pendingToken = '';
        function setProfile(data) {
          profile.textContent = data.username ? data.username + ' · ' + data.rating + ' Elo · ' + data.games + ' games' : '';
          profile.hidden = !data.username;
          signOut.hidden = !data.username;
          document.getElementById('google-signin-button').hidden = Boolean(data.username);
          usernameForm.hidden = Boolean(data.username);
          status.textContent = data.username ? 'Signed in. Your account Elo is saved.' : 'Choose your username to finish setting up your account.';
        }
        async function send(path, body) {
          const response = await fetch(endpoint(path), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
          const data = await response.json();
          if (!response.ok) throw new Error(data.error || 'Request failed.');
          return data;
        }
        window.onGoogleChessCredential = async (response) => {
          status.textContent = 'Signing in with Google…';
          try {
            const data = await send('/auth/google', { credential: response.credential });
            pendingToken = data.token;
            if (data.needsUsername) { localStorage.setItem('chess-xox-pending-account', pendingToken); setProfile({}); }
            else { localStorage.setItem('chess-xox-player-id', pendingToken); localStorage.removeItem('chess-xox-pending-account'); setProfile(data); }
          } catch (error) { status.textContent = error.message; }
        };
        usernameForm.addEventListener('submit', async (event) => {
          event.preventDefault();
          status.textContent = 'Saving username…';
          try {
            const data = await send('/auth/username', { token: pendingToken || localStorage.getItem('chess-xox-pending-account'), username: document.getElementById('username-input').value });
            localStorage.setItem('chess-xox-player-id', data.token);
            localStorage.removeItem('chess-xox-pending-account');
            setProfile(data);
            status.textContent = 'Username saved. Your Elo will be saved after each game.';
          } catch (error) { status.textContent = error.message; }
        });
        signOut.addEventListener('click', () => {
          localStorage.removeItem('chess-xox-player-id');
          localStorage.removeItem('chess-xox-pending-account');
          window.location.reload();
        });
        const existing = localStorage.getItem('chess-xox-player-id');
        const pending = localStorage.getItem('chess-xox-pending-account');
        if (pending) { pendingToken = pending; setProfile({}); }
        if (existing && existing.includes('.')) {
          fetch(endpoint('/auth/me'), { headers: { Authorization: 'Bearer ' + existing } }).then(async response => {
            if (!response.ok) throw new Error('expired');
            setProfile(await response.json());
          }).catch(() => { localStorage.removeItem('chess-xox-player-id'); status.textContent = 'Your sign-in expired. Please sign in again.'; });
        }
        if (!clientId) status.textContent = 'Google sign-in needs GOOGLE_CLIENT_ID configured on the game server.';
        else {
          const googleScript = document.createElement('script');
          googleScript.src = 'https://accounts.google.com/gsi/client';
          googleScript.async = true;
          googleScript.onload = () => {
            window.google.accounts.id.initialize({ client_id: clientId, callback: window.onGoogleChessCredential });
            window.google.accounts.id.renderButton(document.getElementById('google-signin-button'), { theme: 'outline', size: 'large', text: 'signin_with' });
          };
          googleScript.onerror = () => { status.textContent = 'Could not load Google sign-in.'; };
          document.head.appendChild(googleScript);
        }

        const glyphs = { p: '♟', n: '♞', b: '♝', r: '♜', q: '♛' };
        const board = document.getElementById('board');
        function renderMaterial(state) {
          const display = document.getElementById('material-display');
          if (!display || !state || !state.material) return;
          display.replaceChildren();
          for (const side of ['white', 'black']) {
            const row = document.createElement('div'); row.className = 'material-row';
            const label = document.createElement('strong'); label.textContent = side === 'white' ? 'White' : 'Black';
            const captured = document.createElement('span'); captured.className = 'material-captured';
            captured.textContent = state.material[side].pieces.map(type => glyphs[type]).join('') || '—';
            captured.setAttribute('aria-label', side + ' captured material');
            const advantage = document.createElement('span'); advantage.className = 'material-advantage';
            const amount = state.material.advantage[side];
            advantage.textContent = amount > 0 ? '+' + amount : '';
            advantage.setAttribute('aria-label', amount > 0 ? amount + ' material points ahead' : 'not ahead');
            row.append(label, captured, advantage); display.appendChild(row);
          }
        }
        window.addEventListener('chess-xox-state', event => renderMaterial(event.detail));
        new MutationObserver(() => {
          // The server provides state updates through the event; this observer only keeps the panel
          // visible if the board is re-rendered by the existing game client.
          const display = document.getElementById('material-display');
          if (display && board && board.children.length) display.hidden = false;
        }).observe(board, { childList: true });
      })();
    </script>`;
  html = html.replace('</style>', `${featureStyle}\n  </style>`);
  html = html.replace('<meta name="theme-color" content="#101820">', `<meta name="theme-color" content="#101820"><meta name="google-client-id" content="${GOOGLE_CLIENT_ID.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}">`);
  html = html.replace('<section id="home" class="card home">', `${featureMarkup}\n    <section id="home" class="card home">`);
  html = html.replace('<aside class="side-panel">', '<div id="material-display" class="material-display" aria-label="Captured material and advantage"></div><aside class="side-panel">');
  html = html.replace('showGame();\n          renderBoard();', 'showGame();\n          window.dispatchEvent(new CustomEvent("chess-xox-state", { detail: state }));\n          renderBoard();');
  html = html.replace('</body>', `${featureScript}\n</body>`);
  res.type('html').send(html.replace("black: { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' }", "black: { k: '♚', q: '♛', r: '♜', b: '♞', n: '♟', p: '♙' }"));
});
app.use(express.static(__dirname));
app.get('/health', (_req, res) => res.json({ ok: true }));
app.get('*', (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));

function makeCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do { code = Array.from({ length: 6 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join(''); }
  while (rooms.has(code));
  return code;
}

async function resolvePlayerId(rawId) {
  const value = String(rawId || '');
  if (!value) return { error: 'Could not identify your player profile. Refresh and try again.' };
  if (value.includes('.')) {
    const sub = verifySession(value);
    if (!sub || !pool) return { error: 'Your Google sign-in is invalid or expired. Sign in again.' };
    const account = await getAccount(sub);
    if (!account || !account.username) return { error: 'Finish choosing your username before joining a game.' };
    return { id: `user:${sub}` };
  }
  if (value.length > 100) return { error: 'Could not identify your player profile. Refresh and try again.' };
  return { id: value };
}

async function getRating(playerId) {
  if (playerId && playerId.startsWith('user:') && pool) {
    const account = await getAccount(playerId.slice(5));
    if (account) return { rating: Number(account.rating), games: Number(account.games) };
  }
  if (!guestRatings.has(playerId)) guestRatings.set(playerId, { rating: 800, games: 0 });
  return guestRatings.get(playerId);
}

async function saveRating(playerId, stats) {
  if (playerId && playerId.startsWith('user:') && pool) {
    await pool.query('UPDATE chess_players SET rating = $1, games = $2 WHERE google_sub = $3', [stats.rating, stats.games, playerId.slice(5)]);
  } else guestRatings.set(playerId, stats);
}

function ratingChange(gamesPlayed) {
  if (gamesPlayed < 5) return 50;
  if (gamesPlayed < 10) return 25;
  if (gamesPlayed < 20) return 12;
  return 6;
}

function clockSnapshot(room, now = Date.now()) {
  const clocksMs = { ...room.clocksMs };
  if (room.started && !room.finished && room.turnStartedAt) {
    const side = room.game.turn() === 'w' ? 'white' : 'black';
    clocksMs[side] = Math.max(0, clocksMs[side] - (now - room.turnStartedAt));
  }
  return clocksMs;
}

function materialSummary(room) {
  const values = { p: 1, n: 3, b: 3, r: 5, q: 9 };
  const captured = { white: [], black: [] };
  for (const move of room.game.history({ verbose: true })) {
    if (move.captured) captured[move.color === 'w' ? 'white' : 'black'].push(move.captured);
  }
  const totals = { white: 0, black: 0 };
  room.game.board().forEach(rank => rank.forEach(piece => {
    if (piece && values[piece.type]) totals[piece.color === 'w' ? 'white' : 'black'] += values[piece.type];
  }));
  return {
    white: { pieces: captured.white, score: captured.white.reduce((sum, type) => sum + values[type], 0) },
    black: { pieces: captured.black, score: captured.black.reduce((sum, type) => sum + values[type], 0) },
    advantage: { white: Math.max(0, totals.white - totals.black), black: Math.max(0, totals.black - totals.white) }
  };
}

function getState(room, side) {
  const board = room.game.board();
  const pieces = [];
  board.forEach((rank, row) => rank.forEach((piece, col) => {
    if (piece) pieces.push({ square: `${'abcdefgh'[col]}${8 - row}`, color: piece.color === 'w' ? 'white' : 'black', type: piece.type });
  }));
  const color = side === 'white' ? 'w' : 'b';
  const legalMoves = room.game.turn() === color ? room.game.moves({ verbose: true }).map(move => ({ from: move.from, to: move.to, promotion: move.promotion || null })) : [];
  const history = room.game.history({ verbose: true });
  const lastMove = history.length ? { from: history[history.length - 1].from, to: history[history.length - 1].to } : null;
  return {
    code: room.code, side, pieces, legalMoves,
    turn: room.game.turn() === 'w' ? 'white' : 'black',
    check: room.game.isCheck(), lastMove,
    opponentConnected: Boolean(room.players[side === 'white' ? 'black' : 'white']),
    clockSeconds: room.clockSeconds, clocksMs: clockSnapshot(room),
    clockRunning: room.started && !room.finished,
    material: materialSummary(room)
  };
}

function sendStates(room) {
  for (const side of ['white', 'black']) {
    const id = room.players[side];
    if (id) io.to(id).emit('game:state', getState(room, side));
  }
}

async function finishGame(room, winner, reason) {
  if (!room || room.finished) return;
  room.finished = true;
  if (room.clockInterval) clearInterval(room.clockInterval);
  room.clockInterval = null;
  rooms.delete(room.code);
  try {
    const whiteStats = await getRating(room.playerIds.white);
    const blackStats = await getRating(room.playerIds.black);
    let ratingPoints = 0;
    if (winner) {
      const winnerStats = winner === 'white' ? whiteStats : blackStats;
      const loserStats = winner === 'white' ? blackStats : whiteStats;
      ratingPoints = Math.min(ratingChange(loserStats.games), loserStats.rating);
      loserStats.rating -= ratingPoints;
      winnerStats.rating += ratingPoints;
    }
    whiteStats.games += 1;
    blackStats.games += 1;
    await Promise.all([saveRating(room.playerIds.white, whiteStats), saveRating(room.playerIds.black, blackStats)]);
    const winnerRating = winner === 'white' ? whiteStats.rating : winner === 'black' ? blackStats.rating : null;
    const winnerName = winner ? `${winner[0].toUpperCase()}${winner.slice(1)}` : null;
    for (const side of ['white', 'black']) {
      const id = room.players[side];
      if (!id) continue;
      const ownStats = side === 'white' ? whiteStats : blackStats;
      const ratingDelta = !winner ? 0 : (side === winner ? ratingPoints : -ratingPoints);
      const changeText = ratingDelta > 0 ? `+${ratingDelta}` : `${ratingDelta}`;
      const message = winner ? `${winnerName} wins ${reason}. Elo change: ${changeText} · Your Elo: ${ownStats.rating}` : `Draw. No Elo change · Your Elo: ${ownStats.rating}`;
      io.to(id).emit('game:over', { winner, reason, message, ownRating: ownStats.rating, winnerRating, ratingDelta, gamesPlayed: ownStats.games });
    }
  } catch (error) { console.error('Could not save game ratings:', error); }
}

function updateClock(room, now = Date.now()) {
  if (!room.started || room.finished || !room.turnStartedAt) return false;
  const side = room.game.turn() === 'w' ? 'white' : 'black';
  room.clocksMs[side] -= now - room.turnStartedAt;
  room.turnStartedAt = now;
  if (room.clocksMs[side] <= 0) {
    room.clocksMs[side] = 0;
    void finishGame(room, side === 'white' ? 'black' : 'white', 'on time');
    return true;
  }
  return false;
}

function leaveGame(socket, notify = true) {
  const code = socket.data.roomCode;
  const side = socket.data.side;
  if (!code || !side) return;
  const room = rooms.get(code);
  socket.data.roomCode = null;
  socket.data.side = null;
  if (!room || room.players[side] !== socket.id) return;
  room.players[side] = null;
  socket.leave(code);
  const otherSide = side === 'white' ? 'black' : 'white';
  const other = room.players[otherSide];
  if (notify && room.started && other) { void finishGame(room, otherSide, 'because the opponent disconnected'); return; }
  if (notify && other) io.to(other).emit('opponent:left');
  if (!room.players.white && !room.players.black) {
    if (room.clockInterval) clearInterval(room.clockInterval);
    rooms.delete(code);
  } else sendStates(room);
}

io.on('connection', socket => {
  socket.data.roomCode = null;
  socket.data.side = null;

  socket.on('game:create', async (payload = {}, reply = () => {}) => {
    if (socket.data.roomCode) leaveGame(socket);
    const player = await resolvePlayerId(payload.playerId);
    const seconds = Number(payload.clockSeconds);
    if (player.error) return reply({ ok: false, error: player.error });
    if (!Number.isInteger(seconds) || seconds < 60 || seconds > 3600) return reply({ ok: false, error: 'Choose a clock between 1 and 60 minutes.' });
    const code = makeCode();
    const room = {
      code, game: new Chess(), players: { white: socket.id, black: null },
      playerIds: { white: player.id, black: null }, clockSeconds: seconds,
      clocksMs: { white: seconds * 1000, black: seconds * 1000 }, started: false,
      finished: false, turnStartedAt: null, clockInterval: null
    };
    await getRating(player.id);
    rooms.set(code, room);
    socket.data.roomCode = code;
    socket.data.side = 'white';
    socket.join(code);
    reply({ ok: true, code, side: 'white', clockSeconds: seconds });
    sendStates(room);
  });

  socket.on('game:join', async (payload, reply = () => {}) => {
    const rawCode = typeof payload === 'string' ? payload : payload && payload.code;
    const code = String(rawCode || '').trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) return reply({ ok: false, error: 'That game code was not found. Ask the host for a new code.' });
    const player = await resolvePlayerId(payload && payload.playerId);
    if (player.error) return reply({ ok: false, error: player.error });
    const side = !room.players.white ? 'white' : !room.players.black ? 'black' : null;
    if (!side) return reply({ ok: false, error: 'That game already has two players.' });
    if (socket.data.roomCode) leaveGame(socket);
    room.players[side] = socket.id;
    room.playerIds[side] = player.id;
    await getRating(player.id);
    socket.data.roomCode = code;
    socket.data.side = side;
    socket.join(code);
    if (room.players.white && room.players.black && !room.started) {
      room.started = true;
      room.turnStartedAt = Date.now();
      room.clockInterval = setInterval(() => {
        if (updateClock(room)) return;
        io.to(room.code).emit('game:clock', { clocksMs: clockSnapshot(room), turn: room.game.turn() === 'w' ? 'white' : 'black' });
      }, 1000);
    }
    reply({ ok: true, code, side, clockSeconds: room.clockSeconds });
    sendStates(room);
  });

  socket.on('game:move', (move, reply = () => {}) => {
    const room = rooms.get(socket.data.roomCode);
    const side = socket.data.side;
    if (!room || !side || room.finished) return reply({ ok: false, error: 'You are not in an active game.' });
    if (!room.started) return reply({ ok: false, error: 'The clock and game start when both players join.' });
    if (updateClock(room)) return reply({ ok: false, error: 'Your clock ran out.' });
    const expectedColor = side === 'white' ? 'w' : 'b';
    if (room.game.turn() !== expectedColor) return reply({ ok: false, error: 'It is not your turn.' });
    try {
      const result = room.game.move({ from: String(move && move.from || ''), to: String(move && move.to || ''), promotion: String(move && move.promotion || 'q').toLowerCase() });
      if (!result) return reply({ ok: false, error: 'That move is not legal.' });
      room.turnStartedAt = Date.now();
      reply({ ok: true });
      if (room.game.isCheckmate()) { void finishGame(room, room.game.turn() === 'w' ? 'black' : 'white', 'by checkmate'); return; }
      if (room.game.isDraw()) { void finishGame(room, null, 'by draw'); return; }
      sendStates(room);
    } catch (_error) { reply({ ok: false, error: 'That move is not legal.' }); }
  });

  socket.on('game:exit', () => leaveGame(socket));
  socket.on('disconnect', () => leaveGame(socket));
});

initializeDatabase().then(() => {
  server.listen(PORT, '0.0.0.0', () => console.log(`Chess server listening on port ${PORT}`));
}).catch(error => {
  console.error('Could not initialize player database:', error);
  process.exit(1);
});

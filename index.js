const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const { Chess } = require('chess.js');
const bcrypt = require('bcryptjs');
const { Pool } = require('pg');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' }, transports: ['websocket', 'polling'] });
const PORT = process.env.PORT || 3000;
const rooms = new Map();
const pool = process.env.DATABASE_URL ? new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined
}) : null;
const sessionSecret = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.SESSION_SECRET) console.warn('SESSION_SECRET is unset; active logins will expire after a server restart.');

async function initializeDatabase() {
  if (!pool) return;
  await pool.query(`CREATE TABLE IF NOT EXISTS chess_accounts (
    id UUID PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    display_name TEXT NOT NULL,
    rating INTEGER NOT NULL DEFAULT 800,
    games INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
}

function signSession(accountId) {
  const payload = Buffer.from(JSON.stringify({ sub: accountId, exp: Date.now() + 30 * 24 * 60 * 60 * 1000 })).toString('base64url');
  const signature = crypto.createHmac('sha256', sessionSecret).update(payload).digest('base64url');
  return payload + '.' + signature;
}

function verifySession(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const expected = crypto.createHmac('sha256', sessionSecret).update(parts[0]).digest();
  let supplied;
  try { supplied = Buffer.from(parts[1], 'base64url'); } catch (_error) { return null; }
  if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) return null;
  try {
    const data = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    return data.sub && data.exp > Date.now() ? String(data.sub) : null;
  } catch (_error) { return null; }
}

async function getAccount(accountId) {
  if (!pool) return null;
  const result = await pool.query('SELECT id, email, display_name, rating, games FROM chess_accounts WHERE id = $1', [accountId]);
  return result.rows[0] || null;
}

// A small per-process limiter protects password endpoints from rapid guessing.
const authAttempts = new Map();
function limitAuthAttempts(req, res, next) {
  const now = Date.now();
  const key = req.ip || req.socket.remoteAddress || 'unknown';
  let entry = authAttempts.get(key);
  if (!entry || entry.resetAt <= now) entry = { count: 0, resetAt: now + 15 * 60 * 1000 };
  entry.count += 1;
  authAttempts.set(key, entry);
  if (authAttempts.size > 10000) {
    for (const [ip, item] of authAttempts) if (item.resetAt <= now) authAttempts.delete(ip);
  }
  if (entry.count > 30) return res.status(429).json({ error: 'Too many account attempts. Wait 15 minutes and try again.' });
  next();
}

const allowedFrontend = process.env.FRONTEND_ORIGIN;
app.use((req, res, next) => {
  const origin = req.get('Origin');
  if (origin && allowedFrontend && origin === allowedFrontend) {
    res.set('Access-Control-Allow-Origin', allowedFrontend);
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(origin && allowedFrontend && origin !== allowedFrontend ? 403 : 204);
  next();
});
app.use(express.json({ limit: '16kb' }));

app.post('/auth/signup', limitAuthAttempts, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Account sign-up is unavailable until the server database is configured.' });
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const displayName = String(req.body.displayName || '').trim();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
  if (password.length < 10 || password.length > 72) return res.status(400).json({ error: 'Password must be 10–72 characters long.' });
  if (displayName.length < 1 || displayName.length > 32 || /[\u0000-\u001f\u007f]/.test(displayName)) return res.status(400).json({ error: 'Display name must be 1–32 characters.' });
  try {
    const passwordHash = await bcrypt.hash(password, 12);
    const accountId = crypto.randomUUID();
    const result = await pool.query(
      'INSERT INTO chess_accounts (id, email, password_hash, display_name) VALUES ($1, $2, $3, $4) ON CONFLICT (email) DO NOTHING RETURNING id, email, display_name, rating, games',
      [accountId, email, passwordHash, displayName]
    );
    if (!result.rows[0]) return res.status(409).json({ error: 'An account with that email already exists. Log in instead.' });
    res.status(201).json({ token: signSession(accountId), account: result.rows[0] });
  } catch (error) {
    console.error('Account sign-up failed:', error.message);
    res.status(500).json({ error: 'Could not create your account. Please try again.' });
  }
});

app.post('/auth/login', limitAuthAttempts, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Log in is unavailable until the server database is configured.' });
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  if (email.length > 254 || !password || password.length > 72) return res.status(400).json({ error: 'Enter your email and password.' });
  try {
    const result = await pool.query('SELECT id, email, password_hash, display_name, rating, games FROM chess_accounts WHERE email = $1', [email]);
    const account = result.rows[0];
    const passwordMatches = account ? await bcrypt.compare(password, account.password_hash) : false;
    if (!passwordMatches) return res.status(401).json({ error: 'Email or password is incorrect.' });
    const { password_hash: _passwordHash, ...publicAccount } = account;
    res.json({ token: signSession(account.id), account: publicAccount });
  } catch (error) {
    console.error('Account log in failed:', error.message);
    res.status(500).json({ error: 'Could not log in. Please try again.' });
  }
});

app.get('/auth/me', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Account storage is not configured.' });
  const accountId = verifySession(req.get('Authorization')?.replace(/^Bearer\s+/i, ''));
  if (!accountId) return res.status(401).json({ error: 'Your login has expired. Log in again.' });
  try {
    const account = await getAccount(accountId);
    if (!account) return res.status(401).json({ error: 'Your account could not be found. Log in again.' });
    res.json(account);
  } catch (_error) { res.status(500).json({ error: 'Could not load your account.' }); }
});

// Add account and captured-material UI to the server-served page.
app.get(['/', '/index.html'], (_req, res) => {
  let html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const accountMarkup = `
    <section class="card home account-card" aria-label="Player account">
      <h2>Account</h2>
      <p class="hint">Create an account or log in to play. Your email is for login; your display name is shown in your profile.</p>
      <div id="account-forms">
        <form id="signup-form">
          <label for="signup-display-name">Display name</label>
          <input id="signup-display-name" name="displayName" maxlength="32" autocomplete="nickname" required>
          <label for="signup-email">Email</label>
          <input id="signup-email" name="email" type="email" maxlength="254" autocomplete="email" required>
          <label for="signup-password">Password (10–72 characters)</label>
          <input id="signup-password" name="password" type="password" minlength="10" maxlength="72" autocomplete="new-password" required>
          <button class="button primary wide" type="submit">Create account</button>
        </form>
        <details>
          <summary>Already have an account? Log in</summary>
          <form id="login-form">
            <label for="login-email">Email</label>
            <input id="login-email" name="email" type="email" maxlength="254" autocomplete="email" required>
            <label for="login-password">Password</label>
            <input id="login-password" name="password" type="password" maxlength="72" autocomplete="current-password" required>
            <button class="button secondary wide" type="submit">Log in</button>
          </form>
        </details>
      </div>
      <p id="account-status" class="hint" role="status" aria-live="polite"></p>
      <div id="account-profile" class="account-profile" hidden></div>
      <button id="sign-out" class="button secondary" type="button" hidden>Log out</button>
    </section>`;
  const accountStyle = `
    .account-card { max-width: 560px; margin: 0 auto 14px; }
    .account-card input { width: 100%; color: #f3f5f7; background: #101a21; border: 1px solid #405461; border-radius: 9px; padding: 12px; }
    .account-card form { margin: 10px 0; }
    .account-card details { margin-top: 16px; }
    .account-card summary { color: #8be0b2; cursor: pointer; }
    .account-profile { padding: 10px 12px; border-radius: 9px; background: #101a21; font-weight: 700; }
    .material-display { grid-column: 1; display: grid; gap: 7px; padding: 10px 12px; border: 1px solid #344653; border-radius: 10px; background: #101a21; }
    .material-row { display: flex; justify-content: space-between; align-items: center; gap: 10px; min-height: 25px; }
    .material-captured { color: #d3e1e9; letter-spacing: .12em; overflow-wrap: anywhere; }
    .material-advantage { color: #8be0b2; font-weight: 800; white-space: nowrap; }
    @media (max-width: 760px) { .material-display { grid-column: 1; } }
  `;
  const accountScript = `
    <script>
      (() => {
        const api = '${(process.env.PUBLIC_SERVER_URL || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'")}';
        const endpoint = (path) => (api || window.location.origin) + path;
        const status = document.getElementById('account-status');
        const forms = document.getElementById('account-forms');
        const profile = document.getElementById('account-profile');
        const signOut = document.getElementById('sign-out');
        function showAccount(account) {
          profile.textContent = account.display_name + ' · ' + account.rating + ' Elo · ' + account.games + ' games';
          profile.hidden = false;
          forms.hidden = true;
          signOut.hidden = false;
          status.textContent = 'Logged in. You can now create or join a game.';
        }
        async function post(path, form) {
          const response = await fetch(endpoint(path), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.fromEntries(new FormData(form))) });
          const data = await response.json();
          if (!response.ok) throw new Error(data.error || 'Request failed.');
          return data;
        }
        async function submit(form, path) {
          status.textContent = 'Please wait…';
          try {
            const data = await post(path, form);
            localStorage.setItem('chess-xox-player-id', data.token);
            window.location.reload();
          } catch (error) { status.textContent = error.message; }
        }
        document.getElementById('signup-form').addEventListener('submit', event => { event.preventDefault(); submit(event.currentTarget, '/auth/signup'); });
        document.getElementById('login-form').addEventListener('submit', event => { event.preventDefault(); submit(event.currentTarget, '/auth/login'); });
        signOut.addEventListener('click', () => { localStorage.removeItem('chess-xox-player-id'); window.location.reload(); });
        const token = localStorage.getItem('chess-xox-player-id') || '';
        if (token.includes('.')) {
          status.textContent = 'Checking your login…';
          fetch(endpoint('/auth/me'), { headers: { Authorization: 'Bearer ' + token } }).then(async response => {
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || 'Please log in again.');
            showAccount(data);
          }).catch(error => { localStorage.removeItem('chess-xox-player-id'); status.textContent = error.message; });
        } else {
          status.textContent = 'Log in or create an account before playing.';
        }
        const glyphs = { p: '♟', n: '♞', b: '♝', r: '♜', q: '♛' };
        window.addEventListener('chess-xox-state', event => {
          const display = document.getElementById('material-display');
          const state = event.detail;
          if (!display || !state || !state.material) return;
          display.replaceChildren();
          ['white', 'black'].forEach(side => {
            const row = document.createElement('div'); row.className = 'material-row';
            const label = document.createElement('strong'); label.textContent = side === 'white' ? 'White' : 'Black';
            const captured = document.createElement('span'); captured.className = 'material-captured';
            captured.textContent = state.material[side].pieces.map(type => glyphs[type]).join('') || '—';
            const advantage = document.createElement('span'); advantage.className = 'material-advantage';
            const amount = state.material.advantage[side]; advantage.textContent = amount > 0 ? '+' + amount : '';
            row.append(label, captured, advantage); display.appendChild(row);
          });
        });
      })();
    </script>`;
  html = html.replace('</style>', accountStyle + '\n  </style>');
  html = html.replace('<section id="home" class="card home">', accountMarkup + '\n    <section id="home" class="card home">');
  html = html.replace('<aside class="side-panel">', '<div id="material-display" class="material-display" aria-label="Captured material and material advantage"></div><aside class="side-panel">');
  html = html.replace('showGame();\n          renderBoard();', 'showGame();\n          window.dispatchEvent(new CustomEvent("chess-xox-state", { detail: state }));\n          renderBoard();');
  html = html.replace('</body>', accountScript + '\n</body>');
  html = html.replace("black: { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' }", "black: { k: '♚', q: '♛', r: '♜', b: '♞', n: '♟', p: '♙' }");
  res.type('html').send(html);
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

async function resolvePlayerId(token) {
  const accountId = verifySession(token);
  if (!accountId || !pool) return { error: 'Log in with your email and password before playing.' };
  const account = await getAccount(accountId);
  if (!account) return { error: 'Your login has expired. Log in again.' };
  return { id: account.id };
}

async function getRating(accountId) {
  const account = await getAccount(accountId);
  if (!account) throw new Error('Player account not found.');
  return { rating: Number(account.rating), games: Number(account.games) };
}

async function saveRating(accountId, stats) {
  await pool.query('UPDATE chess_accounts SET rating = $1, games = $2 WHERE id = $3', [stats.rating, stats.games, accountId]);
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
    white: { pieces: captured.white },
    black: { pieces: captured.black },
    advantage: { white: Math.max(0, totals.white - totals.black), black: Math.max(0, totals.black - totals.white) }
  };
}

function getState(room, side) {
  const pieces = [];
  room.game.board().forEach((rank, row) => rank.forEach((piece, col) => {
    if (piece) pieces.push({ square: `${'abcdefgh'[col]}${8 - row}`, color: piece.color === 'w' ? 'white' : 'black', type: piece.type });
  }));
  const color = side === 'white' ? 'w' : 'b';
  const legalMoves = room.game.turn() === color ? room.game.moves({ verbose: true }).map(move => ({ from: move.from, to: move.to, promotion: move.promotion || null })) : [];
  const history = room.game.history({ verbose: true });
  const lastMove = history.length ? { from: history[history.length - 1].from, to: history[history.length - 1].to } : null;
  return {
    code: room.code, side, pieces, legalMoves,
    turn: room.game.turn() === 'w' ? 'white' : 'black', check: room.game.isCheck(), lastMove,
    opponentConnected: Boolean(room.players[side === 'white' ? 'black' : 'white']),
    clockSeconds: room.clockSeconds, clocksMs: clockSnapshot(room),
    clockRunning: room.started && !room.finished, material: materialSummary(room)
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
    const winnerName = winner ? winner[0].toUpperCase() + winner.slice(1) : null;
    for (const side of ['white', 'black']) {
      const id = room.players[side];
      if (!id) continue;
      const ownStats = side === 'white' ? whiteStats : blackStats;
      const ratingDelta = !winner ? 0 : (side === winner ? ratingPoints : -ratingPoints);
      const changeText = ratingDelta > 0 ? '+' + ratingDelta : String(ratingDelta);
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
    try {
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
    } catch (error) { console.error('Could not create game:', error); reply({ ok: false, error: 'Could not create a game. Please try again.' }); }
  });

  socket.on('game:join', async (payload, reply = () => {}) => {
    try {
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
    } catch (error) { console.error('Could not join game:', error); reply({ ok: false, error: 'Could not join that game. Please try again.' }); }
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

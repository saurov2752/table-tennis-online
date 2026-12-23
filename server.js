// Express serves the static frontend; Socket.IO runs rooms and the authoritative match loop.
// No database: rooms live in memory and are removed when empty.
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Server } from 'socket.io';
import { HIT_PLANE, PADDLE_PHYS, HIT_ASSIST } from './shared/constants.js';
import {
  createGame, stepGame, gameSnapshot, TICK_DT, matchConfig, GUIDED,
} from './shared/physics.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const BROADCAST_EVERY = 2;                 // 60 Hz physics -> 30 Hz state
const READY_DELAY_MS = 2500;               // "Ready?" screen before the countdown
const ROOM_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no O/0/I/1
const ROOM_CODE_LEN = 6;
const MAX_INPUTS_PER_SEC = 90;
// Optional shorter matches for testing: TT_POINTS=3 TT_BEST_OF=3 npm start
const MATCH_OVERRIDES = {};
if (Number(process.env.TT_POINTS) >= 2) MATCH_OVERRIDES.pointsToWin = Number(process.env.TT_POINTS);
if (Number(process.env.TT_BEST_OF) >= 1) MATCH_OVERRIDES.bestOf = Number(process.env.TT_BEST_OF);
const DISCONNECT_GRACE_MS = Number(process.env.DISCONNECT_GRACE_MS) || 30000;

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.use('/shared', express.static(path.join(__dirname, 'shared')));
app.use('/vendor/three', express.static(path.join(__dirname, 'node_modules/three/build')));
app.get('/healthz', (_req, res) => res.json({ ok: true, rooms: rooms.size }));

const server = http.createServer(app);
const io = new Server(server, { serveClient: true, pingInterval: 10000, pingTimeout: 20000 });

/** @type {Map<string, Room>} */
const rooms = new Map();

// ---------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------
function newRoomCode() {
  for (;;) {
    let code = '';
    const bytes = crypto.randomBytes(ROOM_CODE_LEN);
    for (let i = 0; i < ROOM_CODE_LEN; i++) code += ROOM_CODE_CHARS[bytes[i] % ROOM_CODE_CHARS.length];
    if (!rooms.has(code)) return code;
  }
}
const cleanName = (n, i) => (typeof n === 'string' ? n.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 16) : '') || `Player ${i + 1}`;
const cleanCode = (c) => (typeof c === 'string' ? c.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) : '');
const num = (v, lo, hi, dflt) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : dflt);
const STROKES = new Set(['normal', 'top', 'slice']);
const ack = (cb, payload) => { if (typeof cb === 'function') cb(payload); };

// ---------------------------------------------------------------------------------------
// Room
// ---------------------------------------------------------------------------------------
class Room {
  constructor(code) {
    this.code = code;
    this.players = [];          // [{ socketId, name, token, connected }]
    this.status = 'waiting';    // waiting | ready | playing | matchOver
    this.game = null;
    this.inputs = [this.blankInput(), this.blankInput()];
    this.timer = null;
    this.readyTimeout = null;
    this.rematchVotes = new Set();
    this.tickCount = 0;
    this.pendingEvents = [];
    this.lastTime = 0;
    this.acc = 0;
    this.manualPause = false;
  }

  /** Paused when either player asked for it or anyone is disconnected. */
  updatePause() {
    if (!this.game) return;
    const was = this.game.paused;
    this.game.paused = this.manualPause || this.players.some((p) => !p.connected);
    if (was !== this.game.paused) this.broadcast();
  }

  blankInput() {
    return { x: 0, y: HIT_PLANE.DEFAULT_Y, angle: PADDLE_PHYS.DEFAULT_ANGLE, swingType: 'normal', swing: false, toss: false, serve: false, seq: 0, recvT: 0, swingAt: 0, serveAt: 0, assist: true, easy: false, count: 0, windowStart: 0 };
  }

  publicState() {
    return { players: this.players.map((p) => ({ name: p.name, connected: p.connected })), status: this.status };
  }

  emitRoomState() { io.to(this.code).emit('roomState', this.publicState()); }

  playerIndexOf(socketId) { return this.players.findIndex((p) => p.socketId === socketId); }

  scheduleStart() {
    this.status = 'ready';
    this.emitRoomState();
    clearTimeout(this.readyTimeout);
    this.readyTimeout = setTimeout(() => this.startMatch(), READY_DELAY_MS);
  }

  startMatch() {
    if (this.players.length < 2) return;
    this.game = createGame(MATCH_OVERRIDES, crypto.randomInt(1, 2 ** 31));
    this.inputs = [this.blankInput(), this.blankInput()];
    this.rematchVotes.clear();
    this.manualPause = false;
    this.status = 'playing';
    this.emitRoomState();
    const config = matchConfig(MATCH_OVERRIDES);
    this.players.forEach((p, i) => {
      io.to(p.socketId).emit('matchStart', { youAre: this.game.ends[i], playerIndex: i, names: this.players.map((q) => q.name), config });
    });
    this.updatePause();
    this.startLoop();
  }

  /** Returns everything a reconnecting client needs to rebuild the match view. */
  resumePayload(i) {
    return {
      youAre: this.game.ends[i], playerIndex: i, names: this.players.map((q) => q.name),
      config: matchConfig(MATCH_OVERRIDES), resumed: true, status: this.status, games: [...this.game.games],
    };
  }

  /** Removes a player for good and tells whoever is left. */
  dropPlayer(p) {
    const i = this.players.indexOf(p);
    if (i < 0) return;
    clearTimeout(p.leaveTimer);
    this.players.splice(i, 1);
    this.stopLoop();
    clearTimeout(this.readyTimeout);
    if (this.players.length === 0) { this.destroy(); return; }
    // The remaining player becomes slot 0 and waits for a new opponent.
    this.status = 'waiting';
    this.game = null;
    this.manualPause = false;
    this.rematchVotes.clear();
    io.to(this.code).emit('opponentLeft', { permanent: true });
    this.emitRoomState();
  }

  startLoop() {
    this.stopLoop();
    this.lastTime = performance.now();
    this.acc = 0;
    this.timer = setInterval(() => this.loop(), 1000 / 60);
  }

  stopLoop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  loop() {
    const now = performance.now();
    this.acc += Math.min(0.25, (now - this.lastTime) / 1000);
    this.lastTime = now;
    let steps = 0;
    while (this.acc >= TICK_DT && steps < 5) {
      this.tick();
      this.acc -= TICK_DT;
      steps++;
    }
    if (steps === 5) this.acc = 0;
  }

  tick() {
    const g = this.game;
    // A swing is applied on the tick the client aimed it at (its ball was drawn that far
    // ahead), or at once if it arrived late. This removes network jitter from hit timing.
    const due = (inp) => inp.swing && g.time + TICK_DT >= inp.swingAt - 1e-6;
    const serveDue = (inp) => inp.serve && g.time + TICK_DT >= inp.serveAt - 1e-6;
    const inputs = this.inputs.map((inp) => ({
      x: inp.x, y: inp.y, angle: inp.angle, swingType: inp.swingType, swing: due(inp), toss: inp.toss, serve: serveDue(inp),
    }));
    // Return assist / Easy mode is each player's own setting and only affects their own hits.
    this.inputs.forEach((inp, i) => { g.paddles[g.ends[i]].assist = inp.easy ? GUIDED : inp.assist ? HIT_ASSIST.STRENGTH : 0; });
    this.inputs.forEach((inp) => {
      if (due(inp)) inp.swing = false;
      if (serveDue(inp) || g.phase !== 'toss') inp.serve = false;
      inp.toss = false;
    });
    const events = stepGame(g, inputs, TICK_DT);
    for (const e of events) {
      switch (e.type) {
        case 'pointScored': io.to(this.code).emit('pointScored', { scorer: e.scorer, reason: e.reason, scores: e.scores, nextServer: e.nextServer }); break;
        case 'letServe': io.to(this.code).emit('letServe', {}); break;
        case 'gameOver': io.to(this.code).emit('gameOver', { gameWinner: e.gameWinner, games: e.games, switchEnds: e.switchEnds }); break;
        case 'matchOver':
          this.status = 'matchOver';
          io.to(this.code).emit('matchOver', { winner: e.winner, games: e.games });
          this.emitRoomState();
          break;
        default:
          // Sound/animation cues ride along with the next state packet.
          this.pendingEvents.push(e);
      }
    }
    this.tickCount++;
    if (this.tickCount % BROADCAST_EVERY === 0) this.broadcast();
  }

  broadcast() {
    const snap = gameSnapshot(this.game);
    snap.paused = this.game.paused;
    snap.phaseT = this.game.phaseT;
    snap.ev = this.pendingEvents;
    snap.acks = this.inputs.map((i) => i.seq);
    snap.ackT = this.inputs.map((i) => i.recvT || 0); // lets each client measure its input delay
    this.pendingEvents = [];
    io.to(this.code).volatile.emit('state', snap);
  }

  destroy() {
    this.stopLoop();
    clearTimeout(this.readyTimeout);
    this.players.forEach((p) => clearTimeout(p.leaveTimer));
    rooms.delete(this.code);
  }
}

// ---------------------------------------------------------------------------------------
// Socket handlers
// ---------------------------------------------------------------------------------------
io.on('connection', (socket) => {
  let room = null;
  // Slot index is looked up each time: slots shift when the other player leaves.
  const myIdx = () => (room ? room.playerIndexOf(socket.id) : -1);

  function attach(r) {
    room = r;
    socket.join(r.code);
  }

  socket.on('createRoom', (data = {}, cb) => {
    if (room) leave();
    const r = new Room(newRoomCode());
    rooms.set(r.code, r);
    const token = crypto.randomBytes(16).toString('hex');
    r.players.push({ socketId: socket.id, name: cleanName(data.name, 0), token, connected: true });
    attach(r);
    ack(cb, { roomCode: r.code, playerIndex: 0, token });
    r.emitRoomState();
  });

  socket.on('joinRoom', (data = {}, cb) => {
    const code = cleanCode(data.roomCode);
    const r = rooms.get(code);
    if (!r) { ack(cb, { ok: false, error: 'Room not found. Check the code, or create a new match.' }); return; }
    if (room === r) { ack(cb, { ok: true, playerIndex: myIdx(), roomCode: r.code }); return; }
    if (room) leave();
    // Reclaiming a slot after a refresh or a network drop (within the 30 s grace period).
    const tok = typeof data.token === 'string' ? data.token : '';
    const back = tok ? r.players.findIndex((p) => p.token === tok) : -1;
    if (back >= 0) {
      const p = r.players[back];
      const oldSocket = p.connected ? io.sockets.sockets.get(p.socketId) : null;
      if (oldSocket && oldSocket.id !== socket.id) oldSocket.disconnect(true); // a stale tab of the same player
      p.socketId = socket.id;
      p.connected = true;
      clearTimeout(p.leaveTimer);
      p.leaveTimer = null;
      r.inputs[back] = r.blankInput(); // the new page counts its input seq from 1 again
      attach(r);
      ack(cb, { ok: true, playerIndex: back, roomCode: r.code, token: p.token, resumed: !!r.game });
      r.emitRoomState();
      if (r.game && (r.status === 'playing' || r.status === 'matchOver')) {
        socket.emit('matchStart', r.resumePayload(back));
        socket.to(r.code).emit('opponentReconnected', { name: p.name });
        r.updatePause();
        r.broadcast();
      }
      return;
    }
    if (r.players.length >= 2) { ack(cb, { ok: false, error: 'Room is full' }); return; }
    const token = crypto.randomBytes(16).toString('hex');
    r.players.push({ socketId: socket.id, name: cleanName(data.name, 1), token, connected: true });
    attach(r);
    ack(cb, { ok: true, playerIndex: myIdx(), roomCode: r.code, token });
    r.scheduleStart();
  });

  socket.on('input', (d = {}) => {
    const me = myIdx();
    if (me < 0 || room.status !== 'playing') return;
    const inp = room.inputs[me];
    // Rate limit (a well-behaved client sends ~30/s plus a few extra on swings).
    const now = Date.now();
    if (now - inp.windowStart > 1000) { inp.windowStart = now; inp.count = 0; }
    if (++inp.count > MAX_INPUTS_PER_SEC) return;
    const seq = num(d.seq, 0, Number.MAX_SAFE_INTEGER, inp.seq);
    if (seq < inp.seq) return; // stale / out of order
    if (seq > inp.seq) inp.recvT = room.game ? room.game.time + TICK_DT : 0; // tick that will apply it
    inp.seq = seq;
    // Clamp to the legal box; updatePaddle also caps the speed per tick.
    inp.x = num(d.paddleX, HIT_PLANE.MIN_X, HIT_PLANE.MAX_X, inp.x);
    inp.y = num(d.paddleY, HIT_PLANE.MIN_Y, HIT_PLANE.MAX_Y, inp.y);
    inp.angle = num(d.faceAngle, PADDLE_PHYS.ANGLE_MIN, PADDLE_PHYS.ANGLE_MAX, inp.angle);
    if (typeof d.assist === 'boolean') inp.assist = d.assist;
    if (typeof d.easy === 'boolean') inp.easy = d.easy;
    if (d.swing) {
      inp.swing = true;
      // Never more than 0.3 s into the future.
      inp.swingAt = room.game ? num(d.swingAt, 0, room.game.time + 0.3, 0) : 0;
      inp.swingType = STROKES.has(d.swing) ? d.swing : 'normal';
    } else if (STROKES.has(d.stroke)) {
      inp.swingType = d.stroke;
    }
  });

  socket.on('serveToss', () => {
    const me = myIdx();
    if (me >= 0 && room.status === 'playing') room.inputs[me].toss = true;
  });
  socket.on('serveHit', (d = {}) => {
    const me = myIdx();
    if (me < 0 || room.status !== 'playing') return;
    const inp = room.inputs[me];
    inp.serve = true;
    inp.serveAt = room.game ? num(d.at, 0, room.game.time + 0.3, 0) : 0;
    if (STROKES.has(d.stroke)) inp.swingType = d.stroke;
  });

  socket.on('pauseToggle', () => {
    if (!room || !room.game || room.status !== 'playing' || myIdx() < 0) return;
    room.manualPause = !room.manualPause;
    room.updatePause();
  });

  socket.on('rematch', () => {
    const me = myIdx();
    if (me < 0 || room.status !== 'matchOver') return;
    room.rematchVotes.add(me);
    io.to(room.code).emit('roomState', { ...room.publicState(), rematchVotes: [...room.rematchVotes] });
    if (room.rematchVotes.size === 2 && room.players.length === 2) room.scheduleStart();
  });

  socket.on('ping', (d = {}, cb) => ack(cb, { t: d.t }));

  function leave() {
    if (!room) return;
    const r = room;
    const p = r.players[myIdx()];
    socket.leave(r.code);
    room = null;
    if (p) r.dropPlayer(p);
  }

  socket.on('leaveRoom', () => leave());

  socket.on('disconnect', () => {
    if (!room) return;
    const r = room;
    room = null;
    const p = r.players[r.playerIndexOf(socket.id)];
    if (!p) return;
    // Keep the slot for 30 s so a refresh or a network blip can reclaim it.
    p.connected = false;
    r.rematchVotes.clear();
    r.updatePause();
    socket.to(r.code).emit('opponentLeft', { graceSeconds: DISCONNECT_GRACE_MS / 1000 });
    r.emitRoomState();
    clearTimeout(p.leaveTimer);
    p.leaveTimer = setTimeout(() => { if (!p.connected) r.dropPlayer(p); }, DISCONNECT_GRACE_MS);
  });
});

server.listen(PORT, () => {
  console.log(`Table tennis server listening on http://localhost:${PORT}`);
});

export { app, server, io, rooms };

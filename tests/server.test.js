// Starts the real server on a spare port and drives it with socket.io clients.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { io } from 'socket.io-client';
import { HIT_PLANE } from '../shared/constants.js';

const PORT = 39000 + Math.floor(Math.random() * 500);
const URL = `http://localhost:${PORT}`;
let proc;

test.before(async () => {
  proc = spawn(process.execPath, ['server.js'], { env: { ...process.env, PORT: String(PORT), DISCONNECT_GRACE_MS: '1500' }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((res) => proc.stdout.on('data', (d) => { if (String(d).includes('listening')) res(); }));
});
test.after(() => proc.kill());

const connect = () => new Promise((res) => { const s = io(URL, { transports: ['websocket'], forceNew: true }); s.on('connect', () => res(s)); });
const emit = (s, ev, data) => new Promise((res) => s.emit(ev, data, res));
const once = (s, ev) => new Promise((res) => s.once(ev, res));

test('create, join, match starts, state streams, third player gets "Room is full"', async () => {
  const a = await connect();
  const b = await connect();
  const c = await connect();
  const created = await emit(a, 'createRoom', { name: 'Ann' });
  assert.match(created.roomCode, /^[A-HJ-NP-Z2-9]{6}$/);
  assert.equal(created.playerIndex, 0);
  const startA = once(a, 'matchStart');
  const startB = once(b, 'matchStart');
  const joined = await emit(b, 'joinRoom', { roomCode: created.roomCode.toLowerCase(), name: 'Bob' });
  assert.equal(joined.ok, true);
  assert.equal(joined.playerIndex, 1);
  const full = await emit(c, 'joinRoom', { roomCode: created.roomCode, name: 'Cat' });
  assert.deepEqual([full.ok, full.error], [false, 'Room is full']);
  const [ma, mb] = await Promise.all([startA, startB]);
  assert.equal(ma.youAre, 'A');
  assert.equal(mb.youAre, 'B');
  assert.deepEqual(ma.names, ['Ann', 'Bob']);

  // State at ~30 Hz.
  const states = [];
  a.on('state', (s) => states.push(s));
  await new Promise((r) => setTimeout(r, 1000));
  assert.ok(states.length >= 20 && states.length <= 40, `${states.length} states/s`);
  assert.ok(states.at(-1).ball && states.at(-1).paddles.length === 2);

  // Inputs are clamped server-side.
  a.emit('input', { seq: 1, paddleX: 50, paddleY: -3, faceAngle: 9, swing: false });
  await new Promise((r) => setTimeout(r, 800));
  const padA = states.at(-1).paddles[0];
  assert.ok(padA.p.x <= 1.05 + 1e-9 && padA.p.y >= HIT_PLANE.MIN_Y - 1e-9, JSON.stringify(padA));

  // Latency ping.
  const pong = await emit(a, 'ping', { t: 123 });
  assert.equal(pong.t, 123);

  // Leaving notifies the opponent for good.
  const left = once(a, 'opponentLeft');
  b.emit('leaveRoom', {});
  assert.equal((await left).permanent, true);
  [a, b, c].forEach((s) => s.close());
});

test('unknown room gives a clear error', async () => {
  const s = await connect();
  const r = await emit(s, 'joinRoom', { roomCode: 'ZZZZZZ' });
  assert.equal(r.ok, false);
  assert.match(r.error, /not found/);
  s.close();
});

async function startedMatch() {
  const a = await connect();
  const b = await connect();
  const created = await emit(a, 'createRoom', { name: 'Ann' });
  const startB = once(b, 'matchStart');
  const joined = await emit(b, 'joinRoom', { roomCode: created.roomCode, name: 'Bob' });
  await startB;
  return { a, b, code: created.roomCode, tokenB: joined.token };
}
const nextState = (s, pred) => new Promise((res) => { const f = (st) => { if (pred(st)) { s.off('state', f); res(st); } }; s.on('state', f); });

test('a dropped player can reclaim the same slot and end; the match pauses meanwhile', async () => {
  const { a, b, code, tokenB } = await startedMatch();
  b.emit('input', { seq: 500, paddleX: -0.5, paddleY: 1.0, faceAngle: 0.1 });
  await nextState(a, (s) => Math.abs(s.paddles[1].p.x + 0.5) < 1e-6);
  const left = once(a, 'opponentLeft');
  b.disconnect();
  const info = await left;
  assert.equal(info.graceSeconds, 1.5);
  await nextState(a, (s) => s.paused === true);

  const b2 = await connect();
  const resumed = once(b2, 'matchStart');
  const back = once(a, 'opponentReconnected');
  const r = await emit(b2, 'joinRoom', { roomCode: code, token: tokenB });
  assert.deepEqual([r.ok, r.playerIndex], [true, 1]);
  const m = await resumed;
  assert.deepEqual([m.resumed, m.youAre, m.playerIndex], [true, 'B', 1]);
  await back;
  await nextState(a, (s) => s.paused === false);
  // The reclaimed player's inputs drive paddle B again.
  b2.emit('input', { seq: 1, paddleX: 0.5, paddleY: 1.0, faceAngle: 0.1 });
  await nextState(a, (s) => Math.abs(s.paddles[1].p.x - 0.5) < 1e-6);
  [a, b2].forEach((s) => s.close());
});

test('after the grace period the opponent is told they left for good', async () => {
  const { a, b, code, tokenB } = await startedMatch();
  const first = once(a, 'opponentLeft');
  b.disconnect();
  assert.equal((await first).permanent, undefined);
  const final = await once(a, 'opponentLeft');
  assert.equal(final.permanent, true);
  const late = await connect();
  const r = await emit(late, 'joinRoom', { roomCode: code, token: tokenB });
  // The slot is gone; the token no longer reclaims it, but the free seat can be taken.
  assert.equal(r.ok, true);
  [a, late].forEach((s) => s.close());
});

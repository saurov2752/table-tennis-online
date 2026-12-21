// Run with: npm test   (Node's built-in test runner, no extra dependencies)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBall, makeLaunch, stepBall, vec, TICK_DT, isDead, predictLanding } from '../shared/physics.js';
import { TABLE, BALL } from '../shared/constants.js';

function run(b, secs = 3) {
  const all = [];
  for (let t = 0; t < secs && !isDead(b); t += TICK_DT) { const ev = []; stepBall(b, TICK_DT, ev); all.push(...ev); }
  return all;
}
const firstTable = (ev) => ev.find((e) => e.type === 'table');

test('drop bounce keeps ~80% of vertical speed', () => {
  const b = createBall(vec(0, TABLE.HEIGHT + 0.3 + BALL.RADIUS, -0.6));
  const ev = [];
  let vBefore = 0;
  while (!ev.length) { vBefore = b.v.y; stepBall(b, TICK_DT, ev); }
  const ratio = b.v.y / -vBefore;
  assert.ok(ratio > 0.75 && ratio < 0.86, `ratio ${ratio}`);
});

test('A and B launches are mirror images', () => {
  const o = { speed: 12, elevation: 10, topspin: 400, sidespin: 150, x: 0.2, aimX: -0.3 };
  const a = firstTable(run(makeLaunch({ from: 'A', ...o, x: -o.x, aimX: -o.aimX })));
  const b = firstTable(run(makeLaunch({ from: 'B', ...o })));
  assert.equal(a.side, 'B'); assert.equal(b.side, 'A');
  assert.ok(Math.abs(a.p.z + b.p.z) < 1e-6 && Math.abs(a.p.x + b.p.x) < 1e-6);
});

test('topspin dips the ball sooner than backspin', () => {
  const base = { from: 'A', speed: 7, elevation: 8 };
  const top = firstTable(run(makeLaunch({ ...base, topspin: 500 })));
  const back = firstTable(run(makeLaunch({ ...base, topspin: -500 })));
  assert.ok(top.p.z < back.p.z, `top ${top.p.z} back ${back.p.z}`);
});

test('topspin kicks forward on the bounce, backspin checks up', () => {
  // Steep-ish impact so friction can grip (a very shallow impact slides the whole time,
  // and sliding friction removes the same speed whatever the spin).
  const mk = (w) => createBall(vec(0, TABLE.HEIGHT + 0.06, -0.5), vec(0, -4, 3), vec(w, 0, 0));
  const after = (b) => { const ev = []; while (!ev.some((e) => e.type === 'table')) { ev.length = 0; stepBall(b, TICK_DT, ev); } return b.v.z; };
  assert.ok(after(mk(300)) > after(mk(0)));
  assert.ok(after(mk(-300)) < after(mk(0)));
});

test('a 40 m/s ball cannot tunnel through the net', () => {
  const b = createBall(vec(0, TABLE.HEIGHT + 0.08, -1), vec(0, 0, 40));
  const ev = run(b, 1);
  assert.ok(ev.some((e) => e.type === 'net'));
  assert.ok(!ev.some((e) => e.type === 'crossNet'));
  assert.ok(b.p.z < 0.05);
});

test('a 40 m/s ball cannot tunnel through the table', () => {
  const b = createBall(vec(0.1, TABLE.HEIGHT + 0.3, 0.5), vec(0, -40, 0));
  const ev = run(b, 0.2);
  assert.equal(ev[0].type, 'table');
  assert.ok(b.p.y > TABLE.HEIGHT);
});

test('landing prediction matches the simulated bounce', () => {
  const b = makeLaunch({ from: 'B', speed: 11, elevation: 8, topspin: 300 });
  const pred = predictLanding(b, 'A');
  const real = firstTable(run(b));
  assert.ok(pred && Math.abs(pred.z - real.p.z) < 1e-9 && Math.abs(pred.x - real.p.x) < 1e-9);
});

test('a stationary paddle blocks the ball back toward the opponent', async () => {
  const { createPaddle } = await import('../shared/physics.js');
  const pad = createPaddle('A');
  pad.assist = 0;
  const b2 = createBall(vec(pad.p.x, pad.p.y, pad.p.z + 0.5), vec(0, 0, -15));
  const ev2 = [];
  for (let i = 0; i < 12; i++) stepBall(b2, TICK_DT, ev2, [pad]);
  assert.ok(ev2.some((e) => e.type === 'paddle'), 'no paddle contact');
  assert.ok(b2.v.z > 5, `rebound vz ${b2.v.z}`);
});

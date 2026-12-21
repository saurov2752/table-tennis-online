import test from 'node:test';
import assert from 'node:assert/strict';
import {
  serverFor, gameWinner, matchConfig, createGame, stepGame, forcePoint, TICK_DT,
} from '../shared/physics.js';

const cfg = matchConfig();

test('serve changes every 2 points, every point from 10-10', () => {
  const seq = [[0, 0, 0], [1, 0, 0], [1, 1, 1], [2, 1, 1], [2, 2, 0], [9, 9, 1], [10, 9, 1],
    [10, 10, 0], [11, 10, 1], [11, 11, 0], [12, 11, 1]];
  for (const [a, b, want] of seq) assert.equal(serverFor(0, [a, b], cfg), want, `${a}-${b}`);
});

test('games go to 11, win by 2', () => {
  assert.equal(gameWinner([11, 9], cfg), 0);
  assert.equal(gameWinner([11, 10], cfg), null);
  assert.equal(gameWinner([10, 12], cfg), 1);
  assert.equal(gameWinner([15, 13], cfg), 0);
});

test('best of 5: ends switch after each game and at 5 in the decider; first server alternates', () => {
  const g = createGame();
  const win = (p) => { for (let i = 0; i < 11; i++) forcePoint(g, p); };
  assert.deepEqual(g.ends, ['A', 'B']);
  win(0);
  assert.deepEqual(g.games, [1, 0]);
  assert.deepEqual(g.ends, ['B', 'A']);
  win(1); win(0); win(1);
  assert.deepEqual(g.games, [2, 2]);
  forcePoint(g, 0); // starts game 5
  assert.equal(g.gameNumber, 5);
  assert.equal(g.firstServer, 0);
  const endsBefore = [...g.ends];
  for (let i = 0; i < 3; i++) forcePoint(g, 0); // 4-0
  assert.deepEqual(g.ends, endsBefore);
  const out = forcePoint(g, 0); // 5 points -> switch
  assert.ok(out.some((e) => e.type === 'endsSwitched'));
  assert.notDeepEqual(g.ends, endsBefore);
  for (let i = 0; i < 6; i++) forcePoint(g, 0); // 11-0
  assert.equal(g.phase, 'matchOver');
  assert.equal(g.winner, 0);
  assert.deepEqual(g.games, [3, 2]);
});

function serveAndWait(g, { angle = 0.15, swingType = 'normal', secs = 4 } = {}) {
  const events = [];
  let pressed = 0;
  for (let t = 0; t < secs; t += TICK_DT) {
    const inp = { x: 0.2, y: 1.0, angle, swingType };
    if (g.phase === 'serveReady' && pressed === 0) { inp.toss = true; pressed = 1; }
    else if (g.phase === 'toss' && pressed === 1) { inp.serve = true; pressed = 2; }
    const inputs = [{ x: 1.0, y: 0.8 }, { x: 1.0, y: 0.8 }]; // receiver's paddle out of the way
    inputs[g.server] = inp;
    events.push(...stepGame(g, inputs, TICK_DT));
    if (events.some((e) => e.type === 'pointScored' || e.type === 'letServe')) break;
  }
  return events;
}

test('a good serve that nobody returns is a point to the server ("Missed")', () => {
  const g = createGame({ countdown: 0.05 }, 7);
  const ev = serveAndWait(g);
  const p = ev.find((e) => e.type === 'pointScored');
  assert.ok(p, 'no point');
  assert.equal(p.scorer, 0);
  assert.equal(p.reason, 'Missed');
  assert.ok(ev.filter((e) => e.type === 'bounce').length >= 2);
});

test('a badly closed slice serve goes into the net -> point to receiver', () => {
  const g = createGame({ countdown: 0.05 }, 3);
  const ev = serveAndWait(g, { swingType: 'slice', angle: -0.2 });
  const p = ev.find((e) => e.type === 'pointScored');
  assert.ok(p && p.scorer === 1, JSON.stringify(p));
});

test('not striking the toss loses the point', () => {
  const g = createGame({ countdown: 0.05 }, 3);
  const events = [];
  let tossed = false;
  for (let t = 0; t < 3 && !events.some((e) => e.type === 'pointScored'); t += TICK_DT) {
    const inp = {};
    if (g.phase === 'serveReady' && !tossed) { inp.toss = true; tossed = true; }
    events.push(...stepGame(g, [inp, {}], TICK_DT));
  }
  const p = events.find((e) => e.type === 'pointScored');
  assert.equal(p.scorer, 1);
  assert.match(p.reason, /toss/);
});

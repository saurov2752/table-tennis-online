// Hitting test bench. Run: node tools/hit-bench.mjs [shots]
// Hitting test bench: fires random valid shots at Player A, places A's paddle where the ball
// crosses the hit plane (plus a little position error), plays a stroke, and reports how often
// the return lands on B's half. Run: node tools/hit-bench.mjs
import { makeLaunch, stepBall, createPaddle, updatePaddle, cloneBall, TICK_DT, isDead } from '../shared/physics.js';
import { HALF_LENGTH, HIT_PLANE, TABLE, PADDLE_PHYS } from '../shared/constants.js';

let seed = 12345;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
const lerp = (a, b, t) => a + (b - a) * t;

export function incomingShots(count) {
  const shots = [];
  while (shots.length < count) {
    const o = {
      from: 'B', speed: lerp(6, 13, rnd()), elevation: lerp(3, 16, rnd()), topspin: lerp(-300, 600, rnd()),
      aimX: lerp(-0.5, 0.5, rnd()), x: lerp(-0.4, 0.4, rnd()), y: lerp(0.85, 1.1, rnd()), back: 0.18,
    };
    const b = makeLaunch(o);
    // Valid: first table touch on A's half, then reaches the hit plane at a playable height.
    let landed = false; let cross = null;
    for (let t = 0; t < 2.5 && !cross; t += TICK_DT) {
      const ev = []; const prevZ = b.p.z; stepBall(b, TICK_DT, ev);
      for (const e of ev) { if (!landed && e.type === 'table') landed = e.side === 'A' ? 'ok' : 'bad'; if (e.type === 'net' || e.type === 'floor') landed = 'bad'; }
      const zPlane = -(HALF_LENGTH + HIT_PLANE.BACK) + 0.1;
      if (landed === 'ok' && prevZ > zPlane && b.p.z <= zPlane) cross = { x: b.p.x, y: b.p.y, t };
    }
    if (landed === 'ok' && cross && cross.y < HIT_PLANE.MAX_Y && cross.y > HIT_PLANE.MIN_Y) shots.push({ o, cross });
  }
  return shots;
}

export function play(shot, { stroke, angle, posErr = 0.02, timing = 0, assist }) {
  const b = makeLaunch(shot.o);
  const pad = createPaddle('A'); if (assist !== undefined) pad.assist = assist;
  const tx = shot.cross.x + lerp(-posErr, posErr, rnd());
  const ty = shot.cross.y + lerp(-posErr, posErr, rnd());
  pad.base = { x: tx, y: ty }; pad.p.x = tx; pad.p.y = ty; pad.prevP = { ...pad.p };
  // Start the stroke so its peak (25% of TIME) is near the crossing time, plus timing error.
  const swingAt = stroke ? shot.cross.t - 0.075 + timing : Infinity;
  let outSpin = 0; let outSpeed = 0; let hit = false; let t = 0; let verdict = 'miss'; let afterNet = false;
  while (t < 4 && !isDead(b)) {
    const swing = t >= swingAt && t < swingAt + TICK_DT * 1.5;
    updatePaddle(pad, { x: tx, y: ty, angle, swing, swingType: stroke || 'normal' }, TICK_DT);
    const ev = []; stepBall(b, TICK_DT, ev, [pad]); t += TICK_DT;
    for (const e of ev) {
      if (e.type === 'paddle') { hit = true; verdict = 'pending'; outSpin = b.spin.x; outSpeed = Math.hypot(b.v.x,b.v.y,b.v.z); }
      else if (hit && verdict === 'pending') {
        if (e.type === 'net') afterNet = true;
        else if (e.type === 'table') { verdict = e.side === 'B' ? 'in' : (afterNet ? 'net' : 'own'); }
        else if (e.type === 'floor' || e.type === 'tableSide') verdict = afterNet ? 'net' : 'out';
      }
    }
    if (verdict !== 'pending' && verdict !== 'miss') break;
  }
  return { v: verdict, spin: outSpin, speed: outSpeed };
}


// ---- report ----
const shots = incomingShots(Number(process.argv[2] || 60));
const pct = (stroke, o) => { let ok = 0; for (const s of shots) if (play(s, { stroke, angle: PADDLE_PHYS.DEFAULT_ANGLE, ...o }).v === 'in') ok++; return `${Math.round((100 * ok) / shots.length)}%`; };
console.log(`${shots.length} valid incoming shots, paddle placed within 2 cm of the ball. % of returns landing in:`);
for (const [stroke, name] of [[null, 'block'], ['normal', 'drive'], ['top', 'topspin'], ['slice', 'slice']]) {
  console.log(`${name.padEnd(8)} assist on ${pct(stroke, {})}, off ${pct(stroke, { assist: 0 })} | `
    + `timing ${[-0.08, -0.04, 0, 0.04, 0.08].map((t) => `${Math.round(t * 1000)}ms:${pct(stroke, { timing: t })}`).join(' ')} | `
    + `angle ${[-0.1, 0.15, 0.4].map((a) => `${a}:${pct(stroke, { angle: a })}`).join(' ')} | `
    + `pos error ${[0.05, 0.1].map((e) => `${e * 100}cm:${pct(stroke, { posErr: e })}`).join(' ')}`);
}

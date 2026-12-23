// Easy mode: helps a new player hit the ball.
//   - finds where the incoming ball will reach your paddle (after it bounces on your side,
//     as the rules require),
//   - sets the bat's height for you (you only move it left-right),
//   - when your bat is close to the ball's line, slides it onto the ball.
// It never swings for you: the bat blocks the ball back on contact, and a quick upward
// flick of the mouse (or a click / tap / Space) adds a stroke.
// It only produces normal inputs (a paddle target and a swing), so the server treats an easy
// player exactly like anyone else.
import { HALF_LENGTH, HIT_PLANE, SIDE_SIGN } from '/shared/constants.js';
import { stepBall, cloneBall, TICK_DT } from '/shared/physics.js';

// The player moves the bat left-right. Inside NEAR (m, sideways) of the ball's line the bat
// slides onto the ball; past FAR it gets no help.
export const EASY = {
  NEAR: Number(globalThis.__TT_NEAR ?? 0.3),  // m: full help inside this distance
  FAR: Number(globalThis.__TT_FAR ?? 0.5),     // m: no help beyond this distance
};
const REPLAN = 0.05;        // s between trajectory predictions
const HOLD_TIME = 0.2;      // s before contact when the bat stops sliding (so it meets the ball still)
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export class EasyAssist {
  constructor() { this.reset(); }

  reset() {
    this.plan = null;       // { x, y, tta } where/when the ball reaches my paddle plane
    this.replanIn = 0;
    this.flightKey = null;
    this.valid = false;
    this.hold = null;
  }

  /**
   * ball: the ball as drawn now; side: my end; incoming: the ball is flying to me in a rally.
   * flightKey changes for each new shot.
   */
  update(dt, ball, side, incoming, flightKey) {
    if (!incoming || !ball) { this.plan = null; this.hold = null; return; }
    if (flightKey !== this.flightKey) { this.flightKey = flightKey; this.replanIn = 0; this.valid = false; this.hold = null; }
    this.replanIn -= dt;
    if (this.plan) this.plan.tta -= dt;
    if (this.replanIn > 0 && !(this.plan && this.plan.tta < 0.4)) return;
    this.replanIn = REPLAN;
    this.plan = intercept(ball, side, this.valid);
    if (this.plan) this.valid = true;
  }

  /**
   * Paddle target. The player only moves the bat left-right; its height is set for them
   * (to the ball's height when it is on its way, else a ready height). When the bat is close
   * to the ball's line, it slides onto it.
   */
  target(px) {
    if (!this.plan) return { x: px, y: HIT_PLANE.DEFAULT_Y };
    if (this.hold) return this.hold;
    const d = Math.abs(this.plan.x - px);
    const k = clamp((EASY.FAR - d) / (EASY.FAR - EASY.NEAR), 0, 1);
    const t = {
      x: clamp(px + (this.plan.x - px) * k, HIT_PLANE.MIN_X, HIT_PLANE.MAX_X),
      y: clamp(this.plan.y, HIT_PLANE.MIN_Y, HIT_PLANE.MAX_Y),
    };
    if (this.plan.tta < HOLD_TIME && k > 0) this.hold = t;
    return t;
  }
}

/** Where (x, y) and when the ball reaches my paddle plane after bouncing on my side. */
export function intercept(ball, side, alreadyBounced = false) {
  const s = SIDE_SIGN[side];
  // Contact happens partway into the swing's forward reach.
  const planeZ = HALF_LENGTH + HIT_PLANE.BACK - HIT_PLANE.REACH * Number(globalThis.__TT_PR ?? 0);  // the bat at rest: hits are blocks unless the player adds a stroke
  const sim = cloneBall(ball);
  const ev = [];
  let bounced = alreadyBounced;
  for (let k = 1; k <= 120; k++) {
    const pz = sim.p.z * s;
    ev.length = 0;
    stepBall(sim, TICK_DT, ev);
    for (const e of ev) {
      if (e.type === 'table' && e.side === side) bounced = true;
      if (e.type === 'floor') return null;
    }
    const z = sim.p.z * s;
    if (z >= planeZ && pz < planeZ) {
      // A ball that never bounced on my side is going out: let it go (it is your point).
      if (!bounced) return null;
      return { x: sim.p.x, y: sim.p.y, tta: k * TICK_DT };
    }
    if (z > planeZ + 0.5) return null;
  }
  return null;
}

// Easy mode: helps a new player hit the ball.
//   - finds where the incoming ball will reach your paddle (after it bounces on your side,
//     as the rules require),
//   - pulls your paddle toward that point (you only need to be roughly in place),
//   - swings for you at the right moment.
// It only produces normal inputs (a paddle target and a swing), so the server treats an easy
// player exactly like anyone else.
import { HALF_LENGTH, HIT_PLANE, SIDE_SIGN } from '/shared/constants.js';
import { stepBall, cloneBall, TICK_DT } from '/shared/physics.js';

const MAGNET = 0.85;        // how strongly the paddle is pulled to the ball (0..1)
export const EASY = { SWING_LEAD: 0.135 };    // s before the ball reaches the paddle plane to start the swing
const REPLAN = 0.05;
const HOLD_TIME = 0.25;     // s before contact when the paddle target stops moving        // s between trajectory predictions
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export class EasyAssist {
  constructor() { this.reset(); }

  reset() {
    this.plan = null;       // { x, y, tta } where/when the ball reaches my paddle plane
    this.replanIn = 0;
    this.swung = false;
    this.flightKey = null;
    this.valid = false;
    this.lastDt = 0;
    this.hold = null;
  }

  /**
   * ball: the ball as drawn now; side: my end; incoming: the ball is flying to me in a rally.
   * flightKey changes for each new shot, so each shot gets one auto-swing.
   */
  update(dt, ball, side, incoming, flightKey, ballT = 0) {
    if (!incoming || !ball) { this.plan = null; this.hold = null; return; }
    if (flightKey !== this.flightKey) { this.flightKey = flightKey; this.swung = false; this.replanIn = 0; this.valid = false; this.hold = null; }
    this.replanIn -= dt;
    this.lastDt = dt;
    if (this.plan) this.plan.tta -= dt;
    // Close to contact, re-plan every frame so the swing timing is exact.
    if (this.replanIn > 0 && !(this.plan && this.plan.tta < 0.4)) return;
    this.replanIn = REPLAN;
    // Once a plan has shown the ball bouncing on my side, later plans (after the bounce has
    // happened) don't need to see the bounce again.
    this.plan = intercept(ball, side, this.valid);
    if (this.plan) { this.valid = true; this.plan.at = ballT + this.plan.tta; }
  }

  /** Paddle target: the player's own position pulled toward the ball. */
  target(px, py) {
    if (!this.plan) return { x: px, y: py };
    // Just before contact the target stops moving, so the paddle is still when it meets the
    // ball (a paddle still sliding sideways would knock the ball off the table).
    if (this.hold) return this.hold;
    const t = {
      x: clamp(px + (this.plan.x - px) * MAGNET, HIT_PLANE.MIN_X, HIT_PLANE.MAX_X),
      y: clamp(py + (this.plan.y - py) * MAGNET, HIT_PLANE.MIN_Y, HIT_PLANE.MAX_Y),
    };
    if (this.plan.tta < HOLD_TIME) this.hold = t;
    return t;
  }

  /**
   * Online: once per shot, a little ahead of time, the exact ball time to start the swing.
   * The server holds the swing until that tick, so frame timing doesn't matter.
   */
  scheduleSwing() {
    if (!this.plan || this.swung || this.plan.tta > 0.3) return null;
    this.swung = true;
    return this.plan.at - EASY.SWING_LEAD;
  }

  /** True once per shot, when it is time to swing (fixed-step local games). */
  shouldSwing() {
    if (!this.plan || this.swung || this.plan.tta > EASY.SWING_LEAD + this.lastDt / 2) return false;
    this.swung = true;
    return true;
  }
}

/** Where (x, y) and when the ball reaches my paddle plane after bouncing on my side. */
export function intercept(ball, side, alreadyBounced = false) {
  const s = SIDE_SIGN[side];
  // Contact happens partway into the swing's forward reach.
  const planeZ = HALF_LENGTH + HIT_PLANE.BACK - HIT_PLANE.REACH * 0.5;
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

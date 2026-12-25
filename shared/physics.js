// Pure 3D ball physics shared by the server and the client. No DOM, no Three.js.
//
// Ball state: { p:{x,y,z}, v:{x,y,z}, spin:{x,y,z} }   (meters, m/s, rad/s)
//   spin is the angular velocity vector. For a ball travelling along direction d,
//   topspin is spin along (up x d), backspin the opposite, and sidespin is along Y.
//
// Functions take state objects and mutate them in place (no allocation in the hot path
// beyond small temporaries); they never touch anything outside their arguments.
// Every collision is reported as an event so the rules engine can referee the point
// without trusting anything a client says.
import {
  TABLE, HALF_LENGTH, HALF_WIDTH, NET, BALL, PHYSICS, PADDLE, PADDLE_PHYS, SWING, HIT_PLANE, SIDE_SIGN, HIT_ASSIST, MATCH, SERVE,
} from './constants.js';

const R = BALL.RADIUS;
export const TICK_DT = 1 / PHYSICS.TICK_RATE;

// ---------- tiny vector helpers ----------
export const vec = (x = 0, y = 0, z = 0) => ({ x, y, z });
const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
const len = (a) => Math.sqrt(dot(a, a));
const cross = (a, b) => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

export function createBall(p = vec(0, TABLE.HEIGHT + 0.3, 0), v = vec(), spin = vec()) {
  return { p: { ...p }, v: { ...v }, spin: { ...spin } };
}

export function cloneBall(b) {
  return { p: { ...b.p }, v: { ...b.v }, spin: { ...b.spin } };
}

/** Which half a world Z belongs to. */
export const sideOfZ = (z) => (z < 0 ? 'A' : 'B');

// ---------- static collision boxes (axis aligned) ----------
export const TABLE_BOX = Object.freeze({
  min: vec(-HALF_WIDTH, TABLE.HEIGHT - TABLE.THICKNESS, -HALF_LENGTH),
  max: vec(HALF_WIDTH, TABLE.HEIGHT, HALF_LENGTH),
});
export const NET_BOX = Object.freeze({
  min: vec(-NET.WIDTH / 2, TABLE.HEIGHT, -NET.THICKNESS / 2),
  max: vec(NET.WIDTH / 2, TABLE.HEIGHT + NET.HEIGHT, NET.THICKNESS / 2),
});
const FLOOR_Y = 0;

// ---------- forces ----------
function accelerate(b, h) {
  const v = b.v;
  const speed = len(v);
  let ax = 0; let ay = PHYSICS.GRAVITY; let az = 0;
  if (speed > 1e-6) {
    const K = PHYSICS.AERO_K;
    const kd = K * PHYSICS.DRAG_COEFF * speed;
    ax -= kd * v.x; ay -= kd * v.y; az -= kd * v.z;
    const m = cross(b.spin, v);
    const ml = len(m);
    if (ml > 1e-9) {
      const S = (R * ml) / (speed * speed); // R * |spin perpendicular to v| / |v|
      const CL = S / (2 * S + 1);
      const k = (PHYSICS.LIFT_SCALE * K * CL * speed * speed) / ml;
      ax += k * m.x; ay += k * m.y; az += k * m.z;
    }
  }
  v.x += ax * h; v.y += ay * h; v.z += az * h;
  const decay = Math.exp(-PHYSICS.SPIN_DECAY * h);
  b.spin.x *= decay; b.spin.y *= decay; b.spin.z *= decay;
}

/**
 * Resolve a contact between the ball and a surface with outward unit normal n.
 * surfVel is the surface's own velocity at the contact (paddle swing), zero for static.
 * Uses an impulse model with Coulomb friction: the contact patch either slides for the
 * whole impact (friction-limited) or grips and reaches rolling. Spin changes accordingly,
 * which is what makes topspin kick forward and backspin check up on the table.
 * Returns the normal approach speed (>0) or 0 if the ball was separating.
 */
export function applyContact(b, n, e, mu, surfVel = null) {
  const sv = surfVel || { x: 0, y: 0, z: 0 };
  const rel = { x: b.v.x - sv.x, y: b.v.y - sv.y, z: b.v.z - sv.z };
  const vn = dot(rel, n);
  if (vn >= 0) return 0;

  // Contact point relative to the ball center.
  const r = { x: -n.x * R, y: -n.y * R, z: -n.z * R };
  const wxr = cross(b.spin, r);
  // Slip velocity of the contact point (tangential part only).
  const u = {
    x: rel.x - vn * n.x + wxr.x,
    y: rel.y - vn * n.y + wxr.y,
    z: rel.z - vn * n.z + wxr.z,
  };
  const un = dot(u, n); // remove any residual normal component
  u.x -= un * n.x; u.y -= un * n.y; u.z -= un * n.z;
  const slip = len(u);

  // Normal impulse (per unit mass).
  const jn = -(1 + e) * vn;
  b.v.x += jn * n.x; b.v.y += jn * n.y; b.v.z += jn * n.z;

  if (slip > 1e-6) {
    const alpha = PHYSICS.BALL_INERTIA;
    const gripFactor = 1 / (1 + 1 / alpha);           // impulse fraction that stops slip
    const k = Math.min(gripFactor, (mu * jn) / slip); // Coulomb limit
    const J = { x: -u.x * k, y: -u.y * k, z: -u.z * k };
    b.v.x += J.x; b.v.y += J.y; b.v.z += J.z;
    const dw = cross(r, J);
    const inv = 1 / (alpha * R * R);
    b.spin.x += dw.x * inv; b.spin.y += dw.y * inv; b.spin.z += dw.z * inv;
  }
  return -vn;
}

/** Sphere vs axis-aligned box. Returns the outward normal if overlapping, else null. Pushes the ball out. */
function collideBox(b, box) {
  const p = b.p;
  const cx = clamp(p.x, box.min.x, box.max.x);
  const cy = clamp(p.y, box.min.y, box.max.y);
  const cz = clamp(p.z, box.min.z, box.max.z);
  let dx = p.x - cx; let dy = p.y - cy; let dz = p.z - cz;
  const d2 = dx * dx + dy * dy + dz * dz;
  if (d2 >= R * R) return null;
  let d = Math.sqrt(d2);
  if (d < 1e-9) {
    // Center inside the box: push out through the face of least penetration,
    // biased toward the direction we came from (velocity).
    const pen = [
      [p.x - box.min.x, -1, 0, 0], [box.max.x - p.x, 1, 0, 0],
      [p.y - box.min.y, 0, -1, 0], [box.max.y - p.y, 0, 1, 0],
      [p.z - box.min.z, 0, 0, -1], [box.max.z - p.z, 0, 0, 1],
    ];
    let best = null;
    for (const c of pen) {
      // Prefer faces the ball is moving away from (it entered through them).
      const towards = c[1] * b.v.x + c[2] * b.v.y + c[3] * b.v.z;
      const score = c[0] + (towards > 0 ? 1 : 0);
      if (!best || score < best[0]) best = [score, c];
    }
    const [, c] = best;
    const n = { x: c[1], y: c[2], z: c[3] };
    p.x += n.x * (c[0] + R); p.y += n.y * (c[0] + R); p.z += n.z * (c[0] + R);
    return n;
  }
  dx /= d; dy /= d; dz /= d;
  const push = R - d;
  p.x += dx * push; p.y += dy * push; p.z += dz * push;
  return { x: dx, y: dy, z: dz };
}

/**
 * Advance the ball by dt (normally one fixed tick), sub-stepping so the ball never moves
 * more than MAX_SUBSTEP per sub-step. Collision events are pushed to `events`:
 *   { type:'table', side:'A'|'B', p, speed }   ball touched the playing surface (incl. edge)
 *   { type:'tableSide', side, p }               ball hit the side/end face of the table top
 *   { type:'net', p, speed }                    ball touched the net or its top tape
 *   { type:'floor', p }                         ball hit the floor
 *   { type:'crossNet', from:'A'|'B', p }        ball center crossed Z=0
 *   { type:'paddle', side, p, speed, offCenter, edge }   a paddle struck the ball
 * `paddles` (optional) is an array of paddle states (see createPaddle). Each paddle's motion
 * during the tick is interpolated from pad.prevP to pad.p, so the sweep is continuous.
 */
export function stepBall(b, dt, events, paddles = null) {
  let speed = len(b.v);
  if (paddles) for (const pad of paddles) speed = Math.max(speed, len(b.v) + len(pad.v));
  const n = clamp(Math.ceil((speed * dt) / PHYSICS.MAX_SUBSTEP), 1, PHYSICS.MAX_SUBSTEPS);
  const h = dt / n;
  for (let i = 0; i < n; i++) {
    const prevZ = b.p.z;
    accelerate(b, h);
    b.p.x += b.v.x * h; b.p.y += b.v.y * h; b.p.z += b.v.z * h;

    if (prevZ !== 0 && Math.sign(prevZ) !== Math.sign(b.p.z) && b.p.z !== 0) {
      events.push({ type: 'crossNet', from: sideOfZ(prevZ), p: { ...b.p } });
    }

    // Table top.
    let nrm = collideBox(b, TABLE_BOX);
    if (nrm) {
      const sp = applyContact(b, nrm, PHYSICS.TABLE_RESTITUTION, PHYSICS.TABLE_FRICTION);
      if (sp > PHYSICS.MIN_EVENT_SPEED) {
        // Top surface or the top edge (edge ball) counts as the table; side faces don't.
        const type = nrm.y > 0.35 ? 'table' : 'tableSide';
        events.push({ type, side: sideOfZ(b.p.z), p: { ...b.p }, speed: sp });
      }
    }

    // Net (solid thin box incl. the top tape).
    nrm = collideBox(b, NET_BOX);
    if (nrm) {
      const sp = applyContact(b, nrm, PHYSICS.NET_RESTITUTION, PHYSICS.NET_FRICTION);
      if (sp > 0) {
        const k = PHYSICS.NET_DAMPING;
        b.v.x *= k; b.v.y *= k; b.v.z *= k;
        b.spin.x *= 0.5; b.spin.y *= 0.5; b.spin.z *= 0.5;
        if (sp > PHYSICS.MIN_EVENT_SPEED) events.push({ type: 'net', p: { ...b.p }, speed: sp });
      }
    }

    // Floor.
    if (b.p.y - R < FLOOR_Y) {
      b.p.y = FLOOR_Y + R;
      const sp = applyContact(b, { x: 0, y: 1, z: 0 }, PHYSICS.FLOOR_RESTITUTION, PHYSICS.FLOOR_FRICTION);
      if (sp > PHYSICS.MIN_EVENT_SPEED) events.push({ type: 'floor', p: { ...b.p }, speed: sp });
    }

    if (paddles) for (const pad of paddles) collidePaddle(b, pad, (i + 1) / n, events, pad.assist ?? HIT_ASSIST.STRENGTH);
  }
  return events;
}

/** True once the ball is clearly no longer playable (far away, or down near the floor). */
export function isDead(b) {
  return Math.abs(b.p.z) > 12 || Math.abs(b.p.x) > 12 || b.p.y < 0.3;
}

/**
 * Predict where the ball will next land on `side`'s half of the table (for the assist
 * marker). Simulates forward with the same physics. Returns {x, z, t} or null if the
 * ball hits something else first (net, floor) or doesn't land within maxTime.
 */
export function predictLanding(b, side, maxTime = 1.5) {
  const sim = cloneBall(b);
  const ev = [];
  for (let t = 0; t < maxTime; t += TICK_DT) {
    ev.length = 0;
    stepBall(sim, TICK_DT, ev);
    for (const e of ev) {
      if (e.type === 'table') return e.side === side ? { x: e.p.x, z: e.p.z, t } : null;
      if (e.type === 'net' || e.type === 'floor' || e.type === 'tableSide') return null;
    }
  }
  return null;
}

/**
 * Fixed-timestep accumulator. Call with the real frame delta; it runs `tick(TICK_DT)`
 * as many times as needed (capped to avoid a spiral of death) and returns the leftover
 * fraction (0..1) for render interpolation.
 */
export function createStepper(tickDt = TICK_DT, maxTicks = 8) {
  let acc = 0;
  return function advance(realDt, tick) {
    acc += Math.min(realDt, 0.25);
    let n = 0;
    while (acc >= tickDt && n < maxTicks) { tick(tickDt); acc -= tickDt; n++; }
    if (n === maxTicks) acc = 0;
    return acc / tickDt;
  };
}

/**
 * Build a launch for test shots: from `from` side's baseline area toward the other half.
 *   speed m/s, elevation deg, aimX (target X at the far baseline), top/side spin in rad/s
 *   (positive top = topspin, negative = backspin; positive side curves to the hitter's right).
 */
export function makeLaunch({ from, x = 0, y = TABLE.HEIGHT + 0.2, back = 0.2, speed, elevation, aimX = 0, topspin = 0, sidespin = 0 }) {
  const s = from === 'A' ? -1 : 1;
  const p = vec(x, y, s * (HALF_LENGTH + back));
  const target = vec(aimX, 0, -s * HALF_LENGTH);
  let dx = target.x - p.x; let dz = target.z - p.z;
  const hl = Math.hypot(dx, dz); dx /= hl; dz /= hl;
  const el = (elevation * Math.PI) / 180;
  const v = vec(dx * Math.cos(el) * speed, Math.sin(el) * speed, dz * Math.cos(el) * speed);
  // Topspin axis = up x d ; hitter's right = d x up ; sidespin to the right = -up * w
  const spin = vec(dz * topspin, -sidespin, -dx * topspin);
  return createBall(p, v, spin);
}

// =====================================================================================
// Paddles
// =====================================================================================
//
// Paddle state (server-owned; clients only send targets):
//   { side, p, prevP, v, angle, yaw, base:{x,y}, swing:{t,type}|null, swingCooldown, hitCooldown }
// p is the blade centre. The face normal points toward the opponent, tilted up by `angle`
// (open face > 0) and turned sideways by `yaw`.

export function createPaddle(side) {
  const s = SIDE_SIGN[side];
  const p = vec(0, HIT_PLANE.DEFAULT_Y, s * (HALF_LENGTH + HIT_PLANE.BACK));
  return {
    side, p, prevP: { ...p }, v: vec(), base: { x: 0, y: HIT_PLANE.DEFAULT_Y },
    angle: PADDLE_PHYS.DEFAULT_ANGLE, yaw: 0, swing: null, swingCooldown: 0, hitCooldown: 0,
  };
}

/** Unit vectors of the blade: n = face normal (toward opponent), u = blade up, r = blade side. */
export function paddleBasis(side, angle, yaw) {
  const f = -SIDE_SIGN[side]; // A faces +Z, B faces -Z
  const ca = Math.cos(angle); const sa = Math.sin(angle);
  const cy = Math.cos(yaw); const sy = Math.sin(yaw);
  const n = { x: sy * ca, y: sa, z: f * cy * ca };
  const u = { x: -sy * sa, y: ca, z: -f * cy * sa };
  const r = cross(u, n);
  return { n, u, r };
}

const swingShape = (tau) => (tau < 0.5 ? Math.sin(Math.PI * (tau / 0.5)) : 0); // forward half only
const reachShape = (tau) => Math.sin(Math.PI * clamp(tau, 0, 1));

/** Auto-yaw: from a wide position the face turns slightly back toward the opponent's half. */
export function autoYaw(side, x) {
  const f = -SIDE_SIGN[side];
  return PADDLE_PHYS.AIM_GAIN * Math.atan2(-x * 0.6, 2.2) * f;
}

/**
 * Advance one paddle by dt toward a target from input. Everything is validated here:
 * position is clamped to the legal box and its speed capped, the face angle is clamped and
 * rate-limited, and swings can't be spammed. Never trust the client beyond this.
 *   target: { x, y, angle, swing:boolean, swingType:'normal'|'top'|'slice' }
 */
export function updatePaddle(pad, target, dt) {
  const s = SIDE_SIGN[pad.side];
  pad.prevP = { ...pad.p };

  // Base position on the hit plane, speed capped.
  const tx = clamp(Number.isFinite(target.x) ? target.x : pad.base.x, HIT_PLANE.MIN_X, HIT_PLANE.MAX_X);
  const ty = clamp(Number.isFinite(target.y) ? target.y : pad.base.y, HIT_PLANE.MIN_Y, HIT_PLANE.MAX_Y);
  let dx = tx - pad.base.x; let dy = ty - pad.base.y;
  const d = Math.hypot(dx, dy);
  const maxStep = PADDLE_PHYS.MAX_SPEED * dt;
  if (d > maxStep) { dx *= maxStep / d; dy *= maxStep / d; }
  pad.base.x += dx; pad.base.y += dy;
  const baseV = { x: dx / dt, y: dy / dt };

  // Swing state machine.
  pad.swingCooldown = Math.max(0, pad.swingCooldown - dt);
  pad.hitCooldown = Math.max(0, pad.hitCooldown - dt);
  if (target.swing && !pad.swing && pad.swingCooldown <= 0) {
    pad.swing = { t: 0, type: SWING.TYPES[target.swingType] ? target.swingType : 'normal' };
  }
  let tau = 0; let type = null;
  if (pad.swing) {
    pad.swing.t += dt;
    tau = pad.swing.t / SWING.TIME;
    type = SWING.TYPES[pad.swing.type];
    if (tau >= 1) { pad.swing = null; pad.swingCooldown = SWING.COOLDOWN; tau = 0; type = null; }
  }

  // Face angle: player's angle plus the stroke's angle offset, rate limited.
  const wantAngle = clamp(
    (Number.isFinite(target.angle) ? target.angle : pad.angle) + (type ? type.angle * reachShape(tau * 2) : 0),
    PADDLE_PHYS.ANGLE_MIN, PADDLE_PHYS.ANGLE_MAX,
  );
  const maxA = PADDLE_PHYS.ANGLE_RATE * dt * (type ? 3 : 1);
  pad.angle += clamp(wantAngle - pad.angle, -maxA, maxA);
  pad.yaw = autoYaw(pad.side, pad.base.x);

  // Position: base + forward reach during the stroke (toward the net).
  // Easy mode bats don't lunge forward: a stroke adds speed, but the bat stays where the
  // ball is expected (so a flick can't make it miss).
  const reach = type && (pad.assist ?? 0) < GUIDED ? HIT_PLANE.REACH * reachShape(tau) : 0;
  pad.p = vec(pad.base.x, pad.base.y, s * (HALF_LENGTH + HIT_PLANE.BACK) - s * reach);

  // Contact velocity: pointer motion plus the stroke's designed face speed.
  const k = type ? swingShape(tau) : 0;
  const { n } = paddleBasis(pad.side, pad.angle, pad.yaw);
  const hz = Math.hypot(n.x, n.z) || 1;
  pad.v = vec(
    baseV.x + (type ? (type.forward * n.x) / hz : 0) * k,
    baseV.y + (type ? type.brush : 0) * k,
    (type ? (type.forward * n.z) / hz : 0) * k,
  );
  return pad;
}

/**
 * Ball vs paddle blade (an oriented elliptical disc with thickness), evaluated at fraction
 * `frac` of the tick. Handles face hits and rim clips. On a hit the ball bounces off the face
 * normal, picks up the paddle's velocity (swing), and friction turns the paddle's tangential
 * motion into spin. Off-centre hits bend the effective normal outward and lose some pace.
 */
/** Blade size factor: Easy mode players get the big bat. */
export function padScale(pad) { return (pad.assist ?? 0) >= GUIDED ? PADDLE.EASY_SCALE : 1; }

export function collidePaddle(b, pad, frac, events, assistStrength = HIT_ASSIST.STRENGTH) {
  if (pad.hitCooldown > 0) return false;
  const sc = padScale(pad);
  const pp = {
    x: pad.prevP.x + (pad.p.x - pad.prevP.x) * frac,
    y: pad.prevP.y + (pad.p.y - pad.prevP.y) * frac,
    z: pad.prevP.z + (pad.p.z - pad.prevP.z) * frac,
  };
  const c = { x: b.p.x - pp.x, y: b.p.y - pp.y, z: b.p.z - pp.z };
  // Quick reject.
  if (dot(c, c) > (PADDLE.RADIUS * sc * 1.2 + R) ** 2) return false;

  const { n, u, r } = paddleBasis(pad.side, pad.angle, pad.yaw);
  const dn = dot(c, n); const du = dot(c, u); const dr = dot(c, r);
  const rx = PADDLE.RADIUS * sc; const ry = PADDLE.RADIUS * sc * PADDLE.HEIGHT_SCALE;
  // Closest point on the elliptical disc (approximate: scale back onto the ellipse).
  const e2 = (dr / rx) ** 2 + (du / ry) ** 2;
  let qr = dr; let qu = du;
  if (e2 > 1) { const k = 1 / Math.sqrt(e2); qr *= k; qu *= k; }
  const half = PADDLE.THICKNESS / 2;
  const qn = clamp(dn, -half, half);
  const q = {
    x: pp.x + n.x * qn + u.x * qu + r.x * qr,
    y: pp.y + n.y * qn + u.y * qu + r.y * qr,
    z: pp.z + n.z * qn + u.z * qu + r.z * qr,
  };
  let dx = b.p.x - q.x; let dy = b.p.y - q.y; let dz = b.p.z - q.z;
  let dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (dist >= R) return false;

  let nrm;
  const onFace = e2 <= 1;
  if (dist < 1e-9) {
    nrm = dn >= 0 ? { ...n } : { x: -n.x, y: -n.y, z: -n.z };
    dist = 0;
  } else {
    nrm = { x: dx / dist, y: dy / dist, z: dz / dist };
  }
  // Push the ball out of the blade.
  const push = R - dist + 1e-5;
  b.p.x += nrm.x * push; b.p.y += nrm.y * push; b.p.z += nrm.z * push;

  let e = PADDLE_PHYS.RESTITUTION;
  const off = Math.min(1, Math.sqrt(e2));
  if (onFace) {
    // Face hit: use the true face normal, bent outward by the off-centre offset.
    const sideSign = dn >= 0 ? 1 : -1;
    const t = PADDLE_PHYS.OFFCENTER_TILT * off;
    const ox = (r.x * dr / rx + u.x * du / ry); const oy = (r.y * dr / rx + u.y * du / ry); const oz = (r.z * dr / rx + u.z * du / ry);
    nrm = { x: n.x * sideSign + ox * t, y: n.y * sideSign + oy * t, z: n.z * sideSign + oz * t };
    const l = len(nrm); nrm.x /= l; nrm.y /= l; nrm.z /= l;
    e *= 1 - PADDLE_PHYS.OFFCENTER_LOSS * off * off;
  } else {
    e = PADDLE_PHYS.EDGE_RESTITUTION;
  }
  const sp = applyContact(b, nrm, e, PADDLE_PHYS.FRICTION, pad.v);
  if (sp > 0) {
    if (assistStrength >= GUIDED) guidedReturn(b, pad, clamp((b.p.x - pp.x) / rx, -1, 1));
    else if (assistStrength > 0) assistReturn(b, pad.side, assistStrength);
    pad.hitCooldown = PADDLE_PHYS.HIT_COOLDOWN;
    events.push({ type: 'paddle', side: pad.side, p: { ...b.p }, speed: sp, offCenter: off, edge: !onFace });
    return true;
  }
  return false;
}

/**
 * Classify where a ball (just hit by `hitter`) will first land, using the same physics.
 * Returns { r:'in'|'net'|'short'|'long'|'wide', x, t }.
 */
export function classifyReturn(b, hitter, maxTime = 2) {
  const sim = cloneBall(b);
  const ev = [];
  let touchedNet = false;
  for (let t = 0; t < maxTime; t += TICK_DT) {
    ev.length = 0;
    stepBall(sim, TICK_DT, ev);
    for (const e of ev) {
      if (e.type === 'net') touchedNet = true;
      else if (e.type === 'table') {
        if (e.side !== hitter) return { r: 'in', x: e.p.x, z: e.p.z, t, net: touchedNet };
        return { r: touchedNet ? 'net' : 'short', x: e.p.x, t };
      } else if (e.type === 'floor' || e.type === 'tableSide') {
        if (touchedNet && Math.sign(e.p.z) === SIDE_SIGN[hitter]) return { r: 'net', x: e.p.x, t };
        return { r: Math.abs(e.p.x) > HALF_WIDTH ? 'wide' : 'long', x: e.p.x, t };
      }
    }
  }
  return { r: 'long', x: sim.p.x, t: maxTime };
}

/** Assist strength that turns on guidedReturn (Easy mode) instead of the small nudge. */
export const GUIDED = 2;
// Easy mode aim: ANGLE scales the bat-contact offset (-1..1 across the blade) into the landing
// line; PUSH m of extra per m/s of sideways bat speed; CURVE rad/s of sidespin per m/s.
const EASY_AIM = { ANGLE: 1.3, PUSH: 0.05, CURVE: 60, MAX_CURVE: 260 };
const EASY_SPEED = { START: 4, STEP: 0.5, MAX: 10, FLICK: 0.5 }; // m/s horizontal

/**
 * Easy mode return: any clean touch of the bat sends the ball back onto the opponent's half.
 * The bat's own motion still shapes the shot: moving it toward the net (a flick or a stroke)
 * hits harder and deeper, moving it sideways sends the ball that way.
 */
export function guidedReturn(b, pad, offX = 0) {
  const toward = -SIDE_SIGN[pad.side];
  const fwd = Math.max(0, pad.v.z * toward);
  const power = clamp(fwd / 6, 0, 1);
  // Slow at the start of a point, a little faster with every return; a flick adds more.
  const base = Math.min(EASY_SPEED.MAX, EASY_SPEED.START + EASY_SPEED.STEP * (pad.rallyHits || 0));
  const zt = toward * HALF_LENGTH * (0.68 + 0.2 * power); // deep enough that the ball comes up to the other bat
  // Angle: where the ball meets the bat. Off the bat's left part it goes left, off the right
  // part right, off the middle fairly straight. Moving the bat sideways adds a little more.
  const W = HALF_WIDTH - 0.12;
  const xt = clamp(clamp(offX * EASY_AIM.ANGLE, -1, 1) * W + pad.v.x * EASY_AIM.PUSH, -W, W);
  // Curve: moving the bat sideways while hitting puts sidespin on, so the ball bends that way.
  const curve = clamp(pad.v.x * EASY_AIM.CURVE, -EASY_AIM.MAX_CURVE, EASY_AIM.MAX_CURVE) * toward;
  const spin0 = { x: b.spin.x * 0.5, y: b.spin.y * 0.3, z: b.spin.z * 0.5 };
  const test = cloneBall(b);
  let fallback = null;
  // Try the shot as played first; if the other player could never reach it (or it can't land
  // in), make it slower, curve less, then angle less.
  for (const [scale, curveK, angleK] of [[1, 1, 1], [0.8, 1, 1], [1, 0.5, 1], [0.65, 0.5, 1], [0.8, 0, 1], [0.8, 0, 0.6], [0.6, 0, 0.3], [0.5, 0, 0]]) {
    const H = base * (1 + EASY_SPEED.FLICK * power) * scale;
    const dx = xt * angleK - b.p.x; const dz = zt - b.p.z; const d = Math.hypot(dx, dz) || 1;
    const vx = (H * dx) / d; const vz = (H * dz) / d;
    b.spin = { ...spin0, y: spin0.y + curve * curveK };
    let best = null;
    for (let vy = -3; vy <= 8; vy += 0.3) {
      test.p = { ...b.p }; test.v = { x: vx, y: vy, z: vz }; test.spin = { ...b.spin };
      const res = classifyReturn(test, pad.side, 1.6);
      if (res.r !== 'in' || res.net) continue; // a net cord ball dies: never aim for one
      // Prefer balls the other player can actually reach: one bounce, then up to their bat.
      test.p = { ...b.p }; test.v = { x: vx, y: vy, z: vz }; test.spin = { ...b.spin };
      const err = Math.abs(res.z - zt) + (reachesBat(test, otherEnd(pad.side)) ? 0 : 10);
      if (!best || err < best.err) best = { vy, err };
    }
    if (best && best.err < 10) { b.v = { x: vx, y: best.vy, z: vz }; return; }
    if (best && !fallback) fallback = { v: { x: vx, y: best.vy, z: vz }, spin: { ...b.spin } };
  }
  if (fallback) { b.v = fallback.v; b.spin = fallback.spin; }
}

/** Does this ball (one bounce on `side` still to come) reach that side's resting bat plane at a playable height? */
function reachesBat(sim, side) {
  const s = SIDE_SIGN[side];
  const planeZ = HALF_LENGTH + HIT_PLANE.BACK;
  const ev = [];
  let bounces = 0;
  for (let t = 0; t < 2.5; t += TICK_DT) {
    ev.length = 0;
    stepBall(sim, TICK_DT, ev);
    for (const e of ev) {
      if (e.type === 'table') { if (e.side !== side || ++bounces > 1) return false; }
      else if (e.type === 'floor' || e.type === 'tableSide') return false;
    }
    if (sim.p.z * s >= planeZ) {
      return bounces === 1 && sim.p.y >= HIT_PLANE.MIN_Y + 0.05 && sim.p.y <= HIT_PLANE.MAX_Y && Math.abs(sim.p.x) <= HIT_PLANE.MAX_X - 0.1;
    }
  }
  return false;
}

/** See HIT_ASSIST in constants.js. Mutates b.v within the allowed window. */
export function assistReturn(b, hitter, strength = 1) {
  const toward = -SIDE_SIGN[hitter];
  if (Math.sign(b.v.z) !== toward || Math.abs(b.v.z) < 1) return;
  const vy0 = b.v.y;
  const test = cloneBall(b);
  const isIn = (dv) => {
    test.p = { ...b.p }; test.v = { ...b.v, y: vy0 + dv }; test.spin = { ...b.spin };
    return classifyReturn(test, hitter, 1.4).r === 'in';
  };
  if (!isIn(0)) {
    // Coarse scan outward from the physical result, within the correction window (+ a bit,
    // so we can still aim inside a window that starts just past the limit).
    const W = HIT_ASSIST.WINDOW_VY + 0.6;
    const step = 0.4;
    let found = null;
    for (let k = 1; k * step <= W && !found; k++) {
      if (isIn(k * step)) found = k * step; else if (isIn(-k * step)) found = -k * step;
    }
    if (found !== null) {
      // Refine the near edge of the window, then measure its far edge coarsely.
      const dir = Math.sign(found);
      let a = found - dir * step; let c = found; // a: out, c: in
      for (let i = 0; i < 4; i++) { const m = (a + c) / 2; if (isIn(m)) c = m; else a = m; }
      let far = c;
      for (let i = 1; i <= 6 && isIn(c + dir * i * 0.3); i++) far = c + dir * i * 0.3;
      const target = c + (far - c) * HIT_ASSIST.MARGIN * 2;
      b.v.y = vy0 + clamp(target, -HIT_ASSIST.WINDOW_VY, HIT_ASSIST.WINDOW_VY) * strength;
    }
  }
  // Sideways: keep the landing point inside the side lines if a small nudge does it.
  test.p = { ...b.p }; test.v = { ...b.v }; test.spin = { ...b.spin };
  const res = classifyReturn(test, hitter, 1.4);
  const limit = HALF_WIDTH - 0.08;
  if ((res.r === 'in' || res.r === 'wide') && Math.abs(res.x) > limit && res.t > 0) {
    const dvx = (Math.sign(res.x) * limit - res.x) / res.t;
    b.v.x += clamp(dvx, -HIT_ASSIST.WINDOW_VX, HIT_ASSIST.WINDOW_VX) * strength;
  }
}

// =====================================================================================
// Rules: scoring, serve rotation, ends (pure)
// =====================================================================================
// Players are 0 and 1. Ends are 'A' (Z < 0) and 'B' (Z > 0). g.ends[player] says which end a
// player defends right now; physics and refereeing work in ends, scoring in players.

export const otherPlayer = (p) => 1 - p;
export const otherEnd = (e) => (e === 'A' ? 'B' : 'A');

export function matchConfig(overrides = {}) {
  return {
    pointsToWin: MATCH.POINTS_TO_WIN,
    winBy: MATCH.WIN_BY,
    bestOf: MATCH.BEST_OF,
    deciderSwitchAt: MATCH.DECIDER_SWITCH_AT,
    countdown: MATCH.COUNTDOWN,
    pointPause: MATCH.POINT_PAUSE,
    gamePause: MATCH.GAME_PAUSE,
    ...overrides,
  };
}
export const gamesToWin = (cfg) => Math.ceil(cfg.bestOf / 2);

/** Serve changes every 2 points; from deuce (both on pointsToWin-1) it changes every point. */
export function serverFor(firstServer, scores, cfg) {
  const total = scores[0] + scores[1];
  const deuce = scores[0] >= cfg.pointsToWin - 1 && scores[1] >= cfg.pointsToWin - 1;
  const idx = deuce ? total % 2 : Math.floor(total / 2) % 2;
  return idx === 0 ? firstServer : otherPlayer(firstServer);
}

/** Winner of the current game (0/1) or null. */
export function gameWinner(scores, cfg) {
  for (const p of [0, 1]) {
    if (scores[p] >= cfg.pointsToWin && scores[p] - scores[otherPlayer(p)] >= cfg.winBy) return p;
  }
  return null;
}

// =====================================================================================
// Game loop (server-authoritative; also runs locally for hot-seat play)
// =====================================================================================
//
// stepGame(g, inputs, dt) advances one fixed tick and returns outgoing events:
//   { type:'serveReady', server } { type:'toss', server } { type:'serveHit', server, stroke }
//   { type:'bounce', side, speed } { type:'net', speed } { type:'paddle', side, player, speed }
//   { type:'pointScored', scorer, reason, scores, nextServer }  { type:'letServe' }
//   { type:'gameOver', gameWinner, games, switchEnds }  { type:'matchOver', winner, games }
//   { type:'endsSwitched', ends }
// inputs[player] = { x, y, angle, swing, swingType, toss, serve }  (all optional)

export function createGame(overrides = {}, seed = 1) {
  const cfg = matchConfig(overrides);
  const g = {
    cfg,
    phase: 'countdown',
    phaseT: cfg.countdown,
    ends: ['A', 'B'],
    games: [0, 0],
    scores: [0, 0],
    gameNumber: 1,
    firstServer: 0,
    server: 0,
    deciderSwitched: false,
    ball: createBall(),
    paddles: { A: createPaddle('A'), B: createPaddle('B') },
    rally: null,
    serveQueued: false,
    lastPoint: null,
    winner: null,
    paused: false,
    time: 0,
    seed: seed >>> 0 || 1,
  };
  holdBall(g);
  return g;
}

const rand = (g) => { g.seed = (g.seed * 1664525 + 1013904223) >>> 0; return g.seed / 4294967296; };
export const playerAtEnd = (g, end) => (g.ends[0] === end ? 0 : 1);
export const serverEnd = (g) => g.ends[g.server];

/** Who has to act now: the server before/while serving, otherwise whoever must hit next. */
export function activePlayer(g) {
  if (g.rally && (g.phase === 'serveFlight' || g.phase === 'rally')) return playerAtEnd(g, g.rally.receiver);
  return g.server;
}

function holdBall(g) {
  const end = serverEnd(g);
  const s = SIDE_SIGN[end];
  const pad = g.paddles[end];
  const bx = pad.base.x;
  const x = clamp(bx - (bx >= 0 ? 0.18 : -0.18), -HALF_WIDTH + 0.05, HALF_WIDTH - 0.05);
  g.ball.p = vec(x, TABLE.HEIGHT + SERVE.HOLD_HEIGHT, s * (HALF_LENGTH + SERVE.HOLD_BACK));
  g.ball.v = vec();
  g.ball.spin = vec();
}

function resetPaddles(g) {
  g.paddles = { A: createPaddle('A'), B: createPaddle('B') };
}

function swapEnds(g, out) {
  g.ends = [g.ends[1], g.ends[0]];
  resetPaddles(g);
  out.push({ type: 'endsSwitched', ends: [...g.ends] });
}

/** Simulate a served ball until its first two table bounces. Returns [z1, x2, z2] or null. */
function serveBounces(b) {
  const sim = cloneBall(b);
  const ev = [];
  const hits = [];
  for (let t = 0; t < 2 && hits.length < 2; t += TICK_DT) {
    ev.length = 0;
    stepBall(sim, TICK_DT, ev);
    for (const e of ev) {
      if (e.type === 'table') hits.push(e.p);
      else if (e.type === 'floor' || e.type === 'tableSide') return hits.length ? [hits[0].z, sim.p.x, sim.p.z] : null;
    }
  }
  if (hits.length < 2) return hits.length ? [hits[0].z, sim.p.x, sim.p.z] : null;
  return [hits[0].z, hits[1].x, hits[1].z];
}

function solve3(J, f) {
  const det = (m) => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
    - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
    + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
  const D = det(J);
  if (Math.abs(D) < 1e-9) return null;
  return [0, 1, 2].map((c) => det(J.map((row, r) => row.map((v, k) => (k === c ? f[r] : v)))) / D);
}

/**
 * Pure serve solver: velocity and spin for a strike of ball `b` by the player at `end`.
 * r1, r2 in [0,1) are the two noise draws (0.5 = no noise; clients use that to predict).
 */
export function serveStrike(b, end, type, angleIn, r1 = 0.5, r2 = 0.5) {
  const s = SIDE_SIGN[end];
  const prof = SERVE.PROFILES[type] || SERVE.PROFILES.normal;
  const angle = Number.isFinite(angleIn) ? angleIn : PADDLE_PHYS.DEFAULT_ANGLE;
  const err = (angle - PADDLE_PHYS.DEFAULT_ANGLE) * SERVE.ANGLE_ERROR_GAIN + (r1 * 2 - 1) * SERVE.NOISE;
  const x2 = clamp(-b.p.x * 0.8 + (r2 * 2 - 1) * SERVE.NOISE, -0.55, 0.55);
  // Solve for the intended (in-table) serve, then apply the player's length error by scaling the
  // horizontal speed, so a badly angled face really can serve long or into the net.
  const target = [s * (HALF_LENGTH - prof.b1), x2, -s * prof.b2];
  const x1 = b.p.x + (x2 - b.p.x) * 0.35;
  const t1 = prof.t1;
  const y1 = TABLE.HEIGHT + R;
  let v = [(x1 - b.p.x) / t1, (y1 - b.p.y - 0.5 * PHYSICS.GRAVITY * t1 * t1) / t1, (target[0] - b.p.z) / t1];
  const spin = vec(-s * prof.topspin, 0, 0); // topspin axis for travel toward -s*Z
  const evalV = (vv) => serveBounces({ p: { ...b.p }, v: { x: vv[0], y: vv[1], z: vv[2] }, spin: { ...spin } });
  for (let it = 0; it < 8; it++) {
    const f0 = evalV(v);
    if (!f0) break;
    const res = [f0[0] - target[0], f0[1] - target[1], f0[2] - target[2]];
    if (Math.hypot(...res) < 0.005) break;
    const J = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    let ok = true;
    for (let k = 0; k < 3 && ok; k++) {
      const vk = [...v]; vk[k] += 0.03;
      const fk = evalV(vk);
      if (!fk) { ok = false; break; }
      for (let r3 = 0; r3 < 3; r3++) J[r3][k] = (fk[r3] - f0[r3]) / 0.03;
    }
    if (!ok) break;
    const dv = solve3(J, res);
    if (!dv) break;
    const damp = Math.min(1, 1.5 / (Math.hypot(...dv) || 1));
    v = v.map((vi, k) => vi - dv[k] * damp);
  }
  const k = 1 + err / Math.abs(target[2] - b.p.z);
  return { v: vec(v[0] * k, v[1], v[2] * k), spin };
}

/**
 * Strike the tossed ball. The stroke profile sets the target bounces; the player's face angle
 * away from the default makes the serve longer (open) or shorter (closed), plus a little noise.
 * Placement: the serve goes cross-court from where the ball was tossed.
 */
/** Serve profile: Easy mode players always serve the slow, friendly one. */
export function serveType(pad, swingType) {
  if ((pad.assist ?? 0) >= GUIDED) return 'easy';
  return SERVE.PROFILES[swingType] && swingType !== 'easy' ? swingType : 'normal';
}

function strikeServe(g, inp, out) {
  const end = serverEnd(g);
  const pad = g.paddles[end];
  const type = serveType(pad, inp.swingType);
  const { v, spin } = serveStrike(g.ball, end, type, inp.angle, rand(g), rand(g));
  g.ball.v = v;
  g.ball.spin = spin;
  pad.swing = { t: SWING.TIME * 0.15, type: SWING.TYPES[type] ? type : 'normal' };
  pad.hitCooldown = 0.5;
  g.phase = 'serveFlight';
  g.rally = { hitter: end, receiver: otherEnd(end), stage: 'needOwn', bounced: 0, net: false, t: 0 };
  out.push({ type: 'serveHit', server: g.server, stroke: type, p: { ...g.ball.p } });
}

function awardPoint(g, scorerEnd, reason, out) {
  if (g.phase === 'pointOver' || g.phase === 'gameOver' || g.phase === 'matchOver') return;
  const scorer = playerAtEnd(g, scorerEnd);
  const cfg = g.cfg;
  g.scores[scorer]++;
  g.rally = null;
  g.serveQueued = false;
  g.lastPoint = { scorer, reason };
  const w = gameWinner(g.scores, cfg);
  if (w === null) {
    g.server = serverFor(g.firstServer, g.scores, cfg);
    out.push({ type: 'pointScored', scorer, reason, scores: [...g.scores], nextServer: g.server });
    g.phase = 'pointOver';
    g.phaseT = cfg.pointPause;
    // Deciding game: switch ends when a player first reaches 5.
    if (g.gameNumber === cfg.bestOf && !g.deciderSwitched && Math.max(...g.scores) >= cfg.deciderSwitchAt) {
      g.deciderSwitched = true;
      swapEnds(g, out);
    }
    return;
  }
  g.games[w]++;
  const nextFirst = otherPlayer(g.firstServer);
  out.push({ type: 'pointScored', scorer, reason, scores: [...g.scores], nextServer: nextFirst });
  if (g.games[w] >= gamesToWin(cfg)) {
    g.phase = 'matchOver';
    g.winner = w;
    out.push({ type: 'matchOver', winner: w, games: [...g.games] });
    return;
  }
  out.push({ type: 'gameOver', gameWinner: w, games: [...g.games], switchEnds: true });
  g.phase = 'gameOver';
  g.phaseT = cfg.gamePause;
  swapEnds(g, out);
}

function startNextGame(g, out) {
  g.gameNumber++;
  g.scores = [0, 0];
  g.firstServer = otherPlayer(g.firstServer);
  g.server = g.firstServer;
  g.deciderSwitched = false;
  g.phase = 'countdown';
  g.phaseT = Math.min(g.cfg.countdown, 2);
  holdBall(g);
  out.push({ type: 'newGame', gameNumber: g.gameNumber, server: g.server });
}

/** Referee one physics event during a serve or rally. */
function referee(g, e, out) {
  const r = g.rally;
  if (!r) return;
  const H = r.hitter; const Rv = r.receiver;
  const serving = r.stage === 'needOwn' || r.stage === 'needOpp';
  switch (e.type) {
    case 'net':
      r.net = true;
      return;
    case 'table':
      if (r.stage === 'needOwn') {
        if (e.side === H) r.stage = 'needOpp';
        else awardPoint(g, Rv, 'Serve must bounce on your own side first', out);
      } else if (r.stage === 'needOpp') {
        if (e.side === Rv) {
          if (r.net) {
            g.rally = null;
            g.phase = 'pointOver';
            g.phaseT = Math.min(1.6, g.cfg.pointPause);
            g.lastPoint = { let: true };
            out.push({ type: 'letServe' });
          } else {
            r.stage = 'rally';
            r.bounced = 1;
            g.phase = 'rally';
          }
        } else {
          awardPoint(g, Rv, r.net ? 'Serve into the net' : 'Serve bounced twice on your side', out);
        }
      } else if (r.bounced === 0) {
        if (e.side === Rv) r.bounced = 1;
        else awardPoint(g, Rv, r.net ? 'Into the net' : 'Bounced on your own side', out);
      } else if (e.side === Rv) {
        awardPoint(g, H, 'Double bounce', out);
      } else {
        awardPoint(g, H, 'Not returned', out);
      }
      return;
    case 'paddle': {
      if (e.side === H) { awardPoint(g, Rv, 'Double hit', out); return; }
      if (serving) { awardPoint(g, H, 'Volley: hit the serve before it bounced', out); return; }
      if (r.bounced === 0) { awardPoint(g, H, 'Volley: hit before it bounced', out); return; }
      g.rally = { hitter: e.side, receiver: otherEnd(e.side), stage: 'rally', bounced: 0, net: false, t: 0, hits: (r.hits || 0) + 1 };
      return;
    }
    case 'floor':
    case 'tableSide':
      if (r.stage === 'needOwn') awardPoint(g, Rv, 'Serve missed the table', out);
      else if (r.stage === 'needOpp') awardPoint(g, Rv, r.net ? 'Serve into the net' : 'Serve went out', out);
      else if (r.bounced === 0) awardPoint(g, Rv, r.net && sideOfZ(e.p.z) === H ? 'Into the net' : 'Out', out);
      else awardPoint(g, H, 'Missed', out);
      break;
    default:
  }
}

/** Calls that don't need a contact: long/wide balls passing the receiver, and dead balls. */
function refereeFlight(g, out) {
  const r = g.rally;
  if (!r) return;
  const b = g.ball;
  const notYetIn = r.stage === 'needOpp' || (r.stage === 'rally' && r.bounced === 0);
  const outsideTable = Math.abs(b.p.x) > HALF_WIDTH + R || Math.abs(b.p.z) > HALF_LENGTH + R;
  if (notYetIn && outsideTable && b.p.y < TABLE.HEIGHT - R && b.v.y < 0) {
    // Falling below the playing surface outside the table without having bounced in: it can't
    // land in. (A ball struck from below table height, still rising, can.)
    const onHitterSide = sideOfZ(b.p.z) === r.hitter;
    if (r.stage === 'needOpp') awardPoint(g, r.receiver, r.net ? 'Serve into the net' : 'Serve went out', out);
    else awardPoint(g, r.receiver, onHitterSide && r.net ? 'Into the net' : 'Out', out);
    return;
  }
  if (notYetIn && sideOfZ(b.p.z) === r.receiver && Math.abs(b.p.z) > HALF_LENGTH + R
    && Math.sign(b.v.z) === SIDE_SIGN[r.receiver]) {
    // Passed the receiver's end line in the air, moving away: long.
    awardPoint(g, r.receiver, r.stage === 'needOpp' ? 'Serve went long' : 'Out', out);
    return;
  }
  if (r.stage === 'needOwn' && b.p.y < TABLE.HEIGHT - R && Math.abs(b.p.z) > HALF_LENGTH) {
    awardPoint(g, r.receiver, 'Serve missed the table', out);
    return;
  }
  if (isDead(b) || r.t > MATCH.RALLY_TIMEOUT) {
    if (r.stage === 'rally' && r.bounced >= 1) awardPoint(g, r.hitter, 'Missed', out);
    else awardPoint(g, r.receiver, 'Out', out);
  }
}

export function stepGame(g, inputs, dt) {
  const out = [];
  if (g.paused) return out;
  g.time += dt;
  const sEnd = serverEnd(g);
  const servingPhase = g.phase === 'countdown' || g.phase === 'serveReady' || g.phase === 'toss';

  // Paddles: each player's validated input drives the paddle at their current end.
  for (const p of [0, 1]) {
    const end = g.ends[p];
    const inp = inputs[p] || {};
    const isServerServing = servingPhase && end === sEnd;
    // While serving, the server's swing button is the toss/strike action, not a free swing.
    updatePaddle(g.paddles[end], { ...inp, swing: inp.swing && !isServerServing && !servingPhase }, dt);
  }

  const sInp = inputs[g.server] || {};
  const serveAction = !!(sInp.toss || sInp.serve || sInp.swing);
  switch (g.phase) {
    case 'countdown':
      holdBall(g);
      g.phaseT -= dt;
      if (g.phaseT <= 0) { g.phase = 'serveReady'; out.push({ type: 'serveReady', server: g.server }); }
      break;
    case 'serveReady':
      holdBall(g);
      if (serveAction) {
        g.ball.v = vec(0, SERVE.TOSS_SPEED, 0);
        g.phase = 'toss';
        g.serveQueued = false;
        out.push({ type: 'toss', server: g.server });
      }
      break;
    case 'toss': {
      if (serveAction) { g.serveQueued = true; g.serveType = sInp.swingType; g.serveAngle = sInp.angle; }
      const ev = [];
      stepBall(g.ball, dt, ev);
      if (g.serveQueued && g.ball.v.y <= 0.3) {
        strikeServe(g, { ...sInp, swingType: g.serveType, angle: g.serveAngle }, out);
      } else if (g.ball.p.y < TABLE.HEIGHT + SERVE.STRIKE_MIN_Y && g.ball.v.y < 0) {
        g.rally = { hitter: sEnd, receiver: otherEnd(sEnd), stage: 'needOwn', bounced: 0, net: false, t: 0 };
        awardPoint(g, otherEnd(sEnd), 'Missed the serve toss', out);
      }
      break;
    }
    case 'serveFlight':
    case 'rally': {
      // Easy mode returns speed up as the rally goes on.
      g.paddles.A.rallyHits = g.paddles.B.rallyHits = g.rally ? g.rally.hits || 0 : 0;
      const ev = [];
      stepBall(g.ball, dt, ev, [g.paddles.A, g.paddles.B]);
      if (g.rally) g.rally.t += dt;
      for (const e of ev) {
        if (e.type === 'table') out.push({ type: 'bounce', side: e.side, speed: e.speed, p: e.p });
        else if (e.type === 'net') out.push({ type: 'net', speed: e.speed, p: e.p });
        else if (e.type === 'floor') out.push({ type: 'floor', speed: e.speed, p: e.p });
        else if (e.type === 'paddle') out.push({ type: 'paddle', side: e.side, player: playerAtEnd(g, e.side), speed: e.speed, p: e.p });
        if (e.type !== 'crossNet') referee(g, e, out);
        if (!g.rally) break;
      }
      if (g.rally) refereeFlight(g, out);
      break;
    }
    case 'pointOver':
    case 'gameOver':
    case 'matchOver': {
      const ev = [];
      stepBall(g.ball, dt, ev);
      for (const e of ev) {
        if (e.type === 'table') out.push({ type: 'bounce', side: e.side, speed: e.speed, p: e.p });
        else if (e.type === 'net') out.push({ type: 'net', speed: e.speed, p: e.p });
        else if (e.type === 'floor') out.push({ type: 'floor', speed: e.speed, p: e.p });
      }
      if (g.phase === 'matchOver') break;
      g.phaseT -= dt;
      if (g.phaseT <= 0) {
        if (g.phase === 'gameOver') startNextGame(g, out);
        else { g.phase = 'serveReady'; holdBall(g); out.push({ type: 'serveReady', server: g.server }); }
      }
      break;
    }
    default:
  }
  return out;
}

/** Compact snapshot for broadcasting. Paddles are listed by end: [A, B]. */
export function gameSnapshot(g) {
  const pad = (e) => ({ p: { ...g.paddles[e].p }, angle: g.paddles[e].angle, yaw: g.paddles[e].yaw, scale: padScale(g.paddles[e]) });
  return {
    t: g.time,
    ball: { p: { ...g.ball.p }, v: { ...g.ball.v }, spin: { ...g.ball.spin } },
    rallyHits: g.rally ? g.rally.hits || 0 : 0,
    paddles: [pad('A'), pad('B')],
    phase: g.phase,
    serving: g.server,
    ends: [...g.ends],
    scores: [...g.scores],
    games: [...g.games],
    gameNumber: g.gameNumber,
  };
}

/** Award a point directly (debug keys and tests). Returns the events it produced. */
export function forcePoint(g, player, reason = 'Debug point') {
  const out = [];
  if (g.phase === 'pointOver' || g.phase === 'gameOver') {
    // Finish the pause first so points can be forced back to back.
    if (g.phase === 'gameOver') startNextGame(g, out);
    g.phase = 'serveReady';
  }
  awardPoint(g, g.ends[player], reason, out);
  return out;
}

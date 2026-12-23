// Mouse, keyboard and touch input. Produces a world-space paddle target for the local player:
//   { x, y, angle, swing, swingType }
// Screen -> world conversion goes through the player's own camera (camera.js), so Player B's
// "left" is automatically the opposite world X from Player A's. The server never mirrors.
import { HIT_PLANE, PADDLE_PHYS } from '/shared/constants.js';

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
// Mouse flick (Easy mode): moving the cursor up faster than SPEED (screen heights are 2 units)
// over the last WINDOW_MS plays a stroke.
const FLICK = { SPEED: 4.5, WINDOW_MS: 150, HOLD_MS: 250, COOLDOWN_MS: 120 };

export class InputController {
  constructor(canvas, pcam, { swingButton = null } = {}) {
    this.canvas = canvas;
    this.pcam = pcam;
    this.sensitivity = 1;
    this.useLock = true;          // false in easy mode: the paddle simply follows the cursor
    this.touchSensitivity = 1.6;
    this.target = { x: 0, y: HIT_PLANE.DEFAULT_Y };
    this.angle = PADDLE_PHYS.DEFAULT_ANGLE;
    this.swingQueued = null;      // swing type waiting to be sent
    this.keys = new Set();
    this.locked = false;
    this.absPointer = null;       // fallback when pointer lock isn't available
    this.mouseFlick = false;      // easy mode: a quick upward mouse move swings, no click needed
    this._trail = [];             // recent free-cursor positions { t, x, y } for flick detection
    this._flickUntil = 0;         // while a flick stroke plays, the bat stays where the flick began
    this._flickFrom = null;
    this.touch = null;            // { id, x, y, t, vy }
    this.enabled = true;
    this._ac = new AbortController();
    const opt = { signal: this._ac.signal };
    const optNP = { signal: this._ac.signal, passive: false };

    // ---- pointer lock (desktop) ----
    document.addEventListener('pointerlockchange', () => {
      this.locked = document.pointerLockElement === canvas;
    }, opt);
    document.addEventListener('pointerlockerror', () => { this.lockFailed = true; }, opt);
    canvas.addEventListener('mousedown', (e) => {
      if (!this.enabled) return;
      if (e.button !== 0) return;
      if (this.useLock && !this.locked && !this.lockFailed && canvas.requestPointerLock && !matchMedia('(pointer: coarse)').matches) {
        // First click captures the mouse (raw movement, not limited by the window edge).
        try {
          const p = canvas.requestPointerLock();
          if (p && p.catch) p.catch(() => { this.lockFailed = true; });
        } catch { this.lockFailed = true; }
        return;
      }
      this.queueSwing();
    }, opt);
    canvas.addEventListener('mousemove', (e) => {
      if (!this.enabled) return;
      if (this.locked) {
        const d = this.pcam.screenDeltaToWorld(e.movementX, e.movementY, this.sensitivity);
        this.target.x = clamp(this.target.x + d.dx, HIT_PLANE.MIN_X, HIT_PLANE.MAX_X);
        this.target.y = clamp(this.target.y + d.dy, HIT_PLANE.MIN_Y, HIT_PLANE.MAX_Y);
      } else {
        this.absPointer = { x: (e.clientX / innerWidth) * 2 - 1, y: -(e.clientY / innerHeight) * 2 + 1 };
        if (this.mouseFlick) this._checkFlick(performance.now());
      }
    }, opt);
    canvas.addEventListener('wheel', (e) => {
      if (!this.enabled) return;
      e.preventDefault();
      this.angle = clamp(this.angle - Math.sign(e.deltaY) * 0.05, PADDLE_PHYS.ANGLE_MIN, PADDLE_PHYS.ANGLE_MAX);
    }, optNP);
    canvas.addEventListener('contextmenu', (e) => e.preventDefault(), opt);

    // ---- keyboard ----
    window.addEventListener('keydown', (e) => {
      if (e.target && e.target.closest && e.target.closest('input, select, textarea, button')) return;
      this.keys.add(e.code);
      if (e.code === 'Space' && this.enabled) { e.preventDefault(); if (!e.repeat) this.queueSwing(); }
    }, opt);
    window.addEventListener('keyup', (e) => this.keys.delete(e.code), opt);
    window.addEventListener('blur', () => this.keys.clear(), opt);

    // ---- touch: relative drag + flick to swing ----
    canvas.addEventListener('touchstart', (e) => {
      e.preventDefault();
      if (!this.enabled || this.touch) return;
      const t = e.changedTouches[0];
      this.touch = { id: t.identifier, x: t.clientX, y: t.clientY, time: performance.now(), vy: 0, start: performance.now(), moved: 0 };
    }, optNP);
    canvas.addEventListener('touchmove', (e) => {
      e.preventDefault();
      if (!this.enabled || !this.touch) return;
      for (const t of e.changedTouches) {
        if (t.identifier !== this.touch.id) continue;
        const now = performance.now();
        const dx = t.clientX - this.touch.x; const dy = t.clientY - this.touch.y;
        const dt = Math.max(1, now - this.touch.time);
        this.touch.vy = 0.6 * this.touch.vy + 0.4 * (dy / dt); // px/ms, + is down
        // A fast upward flick swings (topspin-ish if very fast).
        if (this.touch.vy < -2.2 && !this.touch.flicked) {
          this.touch.flicked = true;
          this.queueSwing(this.touch.vy < -3.5 ? 'top' : 'normal');
        }
        if (this.touch.vy > 2.6 && !this.touch.flicked) { this.touch.flicked = true; this.queueSwing('slice'); }
        if (!this.touch.flicked) {
          const d = this.pcam.screenDeltaToWorld(dx, dy, this.touchSensitivity);
          this.target.x = clamp(this.target.x + d.dx, HIT_PLANE.MIN_X, HIT_PLANE.MAX_X);
          this.target.y = clamp(this.target.y + d.dy, HIT_PLANE.MIN_Y, HIT_PLANE.MAX_Y);
        }
        this.touch.moved += Math.hypot(dx, dy);
        this.touch.x = t.clientX; this.touch.y = t.clientY; this.touch.time = now;
      }
    }, optNP);
    const endTouch = (e) => {
      for (const t of e.changedTouches) {
        if (!this.touch || t.identifier !== this.touch.id) continue;
        // A quick tap (no drag) is a swing / toss / serve strike.
        if (e.type === 'touchend' && !this.touch.flicked && this.touch.moved < 12 && performance.now() - this.touch.start < 300) this.queueSwing();
        this.touch = null;
      }
    };
    canvas.addEventListener('touchend', endTouch, opt);
    canvas.addEventListener('touchcancel', endTouch, opt);
    if (swingButton) {
      swingButton.addEventListener('touchstart', (e) => { e.preventDefault(); this.queueSwing(); }, optNP);
      swingButton.addEventListener('mousedown', (e) => { e.preventDefault(); this.queueSwing(); }, opt);
    }
  }

  /** Free cursor: a fast upward move is a stroke. The bat holds the spot where the move began. */
  _checkFlick(now) {
    const p = this.absPointer;
    this._trail.push({ t: now, x: p.x, y: p.y });
    while (this._trail.length && now - this._trail[0].t > FLICK.WINDOW_MS) this._trail.shift();
    if (now < this._flickUntil + FLICK.COOLDOWN_MS || this._trail.length < 2) return;
    const a = this._trail[0];
    const dt = (now - a.t) / 1000;
    if (dt < 0.015) return;
    const vy = (p.y - a.y) / dt; // screen heights are 2 units: +up
    if (vy > FLICK.SPEED) {
      this._flickFrom = { x: a.x, y: a.y };
      this._flickUntil = now + FLICK.HOLD_MS;
      this.queueSwing(this.swingType === 'slice' ? 'slice' : 'top');
    }
  }

  get swingType() {
    if (this.keys.has('ShiftLeft') || this.keys.has('ShiftRight')) return 'slice';
    if (this.keys.has('ControlLeft') || this.keys.has('ControlRight')) return 'top';
    return 'normal';
  }

  queueSwing(type = null) { this.swingQueued = type || this.swingType; }

  /** Place the target at a world position (e.g. after switching ends). */
  setTarget(x, y) { this.target.x = x; this.target.y = y; this.absPointer = null; }

  /** Called once per frame. Returns the current paddle target and consumes a queued swing. */
  sample(dt) {
    if (this.keys.has('KeyW')) this.angle += 1.2 * dt;
    if (this.keys.has('KeyS')) this.angle -= 1.2 * dt;
    this.angle = clamp(this.angle, PADDLE_PHYS.ANGLE_MIN, PADDLE_PHYS.ANGLE_MAX);
    if (!this.locked && this.absPointer && !this.pcam.isTransitioning) {
      const ptr = performance.now() < this._flickUntil && this._flickFrom ? this._flickFrom : this.absPointer;
      const hit = this.pcam.screenToHitPlane(ptr.x, ptr.y);
      if (hit) { this.target.x = hit.x; this.target.y = hit.y; }
    }
    const swing = this.swingQueued;
    this.swingQueued = null;
    return { x: this.target.x, y: this.target.y, angle: this.angle, swing: !!swing, swingType: swing || 'normal' };
  }

  dispose() {
    this._ac.abort();
    if (document.pointerLockElement === this.canvas) document.exitPointerLock();
  }
}

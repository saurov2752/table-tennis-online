// The computer opponent (?mode=cpu): it aims for where the ball will cross, a little off,
// and serves by itself. It always plays with the Easy mode bat and return.
import { SIDE_SIGN, PADDLE } from '/shared/constants.js';
import { intercept } from './easy.js';

// Computer opponent levels. AIM: how far sideways (m, std dev) its bat ends up from the ball's
// line on a slow ball; GROW: how much worse that gets with each return of the rally (balls get
// faster); FLICK: how often it strokes for a harder return; ANGLE: how often it plays an angled
// shot (meeting the ball off-centre on its bat, as a player does). Its bat height is set like a player's
// in Easy mode, and it corrects its aim as the ball comes closer.
export const CPU_LEVELS = {
  easy: { AIM: 0.2, GROW: 0.08, FLICK: 0.15, ANGLE: 0.15, SERVE_DELAY: 1.4 },
  normal: { AIM: 0.13, GROW: 0.06, FLICK: 0.35, ANGLE: 0.4, SERVE_DELAY: 1.1 },
  hard: { AIM: 0.06, GROW: 0.035, FLICK: 0.6, ANGLE: 0.7, SERVE_DELAY: 0.8 },
};
const gauss = () => { const u = Math.random() || 1e-9; return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * Math.random()); };

/** The computer's bat: aims for where the ball will cross, a little off, and serves by itself. */
export class CpuPlayer {
  constructor(level) { this.L = CPU_LEVELS[level] || CPU_LEVELS.normal; this.reset(); }
  reset() { this.key = null; this.off = 0; this.flick = false; this.angle = 0; this.swung = false; this.serveWait = null; this.valid = false; }

  /** Fills inp (the computer's input this tick). */
  act(g, me, inp, flight, dt) {
    const end = g.ends[me];
    // Serve: wait a moment, toss, strike near the top.
    if (g.phase === 'serveReady' && g.server === me) {
      if (this.serveWait == null) this.serveWait = this.L.SERVE_DELAY;
      this.serveWait -= dt;
      if (this.serveWait <= 0) { inp.toss = true; this.serveWait = null; }
      return;
    }
    if (g.phase === 'toss' && g.server === me) { if (g.ball.v.y < 0.3) Object.assign(inp, { serve: true, swingType: 'normal' }); return; }
    this.serveWait = null;
    const live = g.phase === 'rally' || g.phase === 'serveFlight';
    if (!live || Math.sign(g.ball.v.z) !== SIDE_SIGN[end]) { this.key = null; inp.x = 0; return; }
    if (this.key !== flight) {
      this.key = flight; this.valid = false; this.swung = false;
      const grow = 1 + this.L.GROW * (g.rally && g.rally.hits ? g.rally.hits : 0);
      this.off = gauss() * this.L.AIM * grow;
      this.flick = Math.random() < this.L.FLICK;
      // Angled shot: take the ball on the left or right part of the bat.
      this.angle = Math.random() < this.L.ANGLE ? (Math.random() < 0.5 ? -1 : 1) * (0.45 + 0.3 * Math.random()) : 0;
    }
    const plan = intercept(g.ball, end, this.valid);
    if (!plan) return;
    this.valid = true;
    // Early guesses are rough; the last 0.3 s it closes in (to half its error).
    const err = this.off * (0.5 + 0.5 * Math.min(1, plan.tta / 0.3));
    inp.x = plan.x - this.angle * PADDLE.RADIUS * PADDLE.EASY_SCALE + err; inp.y = plan.y;
    if (this.flick && !this.swung && plan.tta <= 0.13) { this.swung = true; Object.assign(inp, { swing: true, swingType: 'top' }); }
  }
}

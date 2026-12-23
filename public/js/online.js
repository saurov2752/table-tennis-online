// Online match client. The server owns the ball, paddles, score and serve state; this file
// sends inputs and renders what the server says, smoothed and predicted:
//
//   Clock      Server game time is estimated locally (serverNow) from the state packets and
//              the measured round trip (ping every 2 s).
//   My paddle  Runs locally from my input with the same updatePaddle as the server, so it has
//              no latency.
//   Opponent   Their paddle is interpolated between received states, shown ~100 ms in the
//              past on the server clock (always two packets to interpolate between).
//   Ball       Shown on a moving "lead" relative to the server clock:
//                - coming to me: ahead of the server by half a round trip, which is when my
//                  input will reach it. The ball is simulated locally with the shared physics
//                  and my own paddle, so my hits show at once (predicted), and is softly
//                  corrected toward each new server state (reconciliation);
//                - otherwise: in the past, like the opponent's paddle, so it leaves their
//                  paddle exactly when their paddle gets there.
//              The lead changes gradually (time runs a little faster or slower for the ball)
//              so the switch is never a jump.
import { HIT_PLANE, PADDLE_PHYS, SIDE_SIGN, SWING, HIT_ASSIST } from '/shared/constants.js';
import { EasyAssist } from './easy.js';
import {
  createPaddle, updatePaddle, predictLanding, stepBall, cloneBall, serveStrike, TICK_DT,
} from '/shared/physics.js';

const INTERP_DELAY = 0.1;    // s behind the newest server state
const SEND_INTERVAL = 33;    // ms (~30 Hz)
const PING_INTERVAL = 2000;  // ms
const LEAD_RATE = 0.6;       // s of lead change per s (ball runs 0.4x..1.6x speed while it changes)
const RECONCILE_TAU = 0.08;  // s, how fast a correction fades out
const SNAP_DIST = 0.5;       // m, corrections larger than this jump instead of blending
const MAX_FORWARD = 0.5;     // s, never simulate further than this ahead of the newest state
const LIVE = new Set(['rally', 'serveFlight']);
const FREE = new Set(['rally', 'serveFlight', 'toss', 'pointOver', 'gameOver', 'matchOver']); // ball in free flight

const lerp = (a, b, t) => a + (b - a) * t;
const lerpP = (a, b, t) => ({ x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t), z: lerp(a.z, b.z, t) });
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

/** Advances a ball by dt in fixed-size chunks (same chunking as the server tick). */
function simForward(ball, dt, paddles = null, events = []) {
  while (dt > 1e-6) {
    const h = Math.min(TICK_DT, dt);
    stepBall(ball, h, events, paddles);
    dt -= h;
  }
  return ball;
}

export class OnlineMatch {
  /** ctx: { socket, gs, pcam, hud, input, playerIndex, names, youAre, onExit, resumed } */
  constructor(ctx) {
    Object.assign(this, ctx);
    this.me = ctx.playerIndex;
    this.myEnd = ctx.youAre;
    this.seq = 0;
    this.lastSend = 0;
    this.sound = ctx.app.sound;
    this.settings = ctx.app.settings;
    this.lastCount = null;
    this.easy = new EasyAssist();
    this.autoServe = false;
    this.easySwingAt = null;
    this.localSwingAt = null;
    this.lastLocalHit = -1e9;     // performance.now() of my last predicted hit / serve
    this.recentSounds = {};       // type -> time, to avoid double sounds after a correction
    this.landing = null;
    this.landingTimer = 0;
    this.localTarget = { x: 0, y: HIT_PLANE.DEFAULT_Y, angle: PADDLE_PHYS.DEFAULT_ANGLE, swing: false, swingType: 'normal' };
    this.acc = 0;
    this.matchOver = false;
    this.opponentGone = false;    // permanently left
    this.waitTimer = 0;
    this.rafId = 0;
    this.listeners = [];

    // Network timing.
    this.rtt = 0.08;              // s, smoothed round trip
    this.rttShown = null;
    this.clockOffset = null;      // serverTime = localTime + clockOffset
    this.inputDelay = null;       // s from sending an input to the server tick that applies it
    this.sentTimes = new Map();   // seq -> serverNow when sent
    this.resetNet();

    this.input.enabled = true;
    this.input.setTarget(0, HIT_PLANE.DEFAULT_Y);
    this.input.angle = PADDLE_PHYS.DEFAULT_ANGLE;
    this.localPad = createPaddle(this.myEnd);
    this.pcam.setSide(this.myEnd, false);
    this.gs.setOwnSide(this.myEnd);
    this.hud.hideMatchOver();
    this.hud.hideBanner();
    if (ctx.resumed) this.hud.showBanner('Reconnected', 'Back in your match', 1800);
    else this.hud.showControlsOnce();
    if (ctx.status === 'matchOver') this.showResumedMatchOver(ctx.games);

    this.on('state', (s) => this.onState(s));
    this.on('pointScored', (e) => {
      this.sound.point(e.scorer === this.me);
      const who = e.scorer === this.me ? 'You score' : `${this.names[e.scorer]} scores`;
      this.hud.showBanner(who, e.reason, 2000);
    });
    this.on('letServe', () => this.hud.showBanner('Let', 'Replay the serve', 1500));
    this.on('gameOver', (e) => {
      this.sound.game(e.gameWinner === this.me);
      const who = e.gameWinner === this.me ? 'You win the game' : `${this.names[e.gameWinner]} wins the game`;
      this.hud.showBanner(who, `Games ${e.games[this.me]}–${e.games[1 - this.me]}${e.switchEnds ? ' · switching ends' : ''}`, 3000);
    });
    this.on('matchOver', (e) => this.onMatchOver(e));
    this.on('roomState', (r) => this.onRoomState(r));
    this.on('opponentLeft', (e) => this.onOpponentLeft(e || {}));
    this.on('opponentReconnected', () => {
      this.stopWaiting();
      this.hud.showBanner(`${this.names[1 - this.me]} is back`, this.matchOver ? '' : 'Resuming…', 1800);
    });
    this.on('matchStart', (m) => this.restart(m));
    this.on('disconnect', () => {
      this.hud.showBanner('Connection lost', 'Reconnecting…', 0);
      this.connLost = true;
    });

    this.keyHandler = (e) => {
      if (e.ctrlKey || e.metaKey) return;
      if (e.code === 'KeyP') this.socket.emit('pauseToggle', {});
      else if (e.code === 'KeyM') this.settings.set('marker', !this.settings.s.marker);
      else if (e.code === 'KeyH') this.hud.showControls();
    };
    window.addEventListener('keydown', this.keyHandler);

    this.pingTimer = setInterval(() => this.ping(), PING_INTERVAL);
    this.ping();

    this.last = performance.now();
    this.rafId = requestAnimationFrame((t) => this.frame(t));
  }

  on(ev, fn) { this.socket.on(ev, fn); this.listeners.push([ev, fn]); }

  resetNet() {
    this.buffer = [];             // received states, oldest first (by server t)
    this.latest = null;
    this.lead = -(this.rtt / 2 + INTERP_DELAY);
    this.pball = null;            // locally simulated ball: { b, t, prevP }
    this.ballOff = { x: 0, y: 0, z: 0 }; // visual correction that fades out
    this.pendingHit = null;       // { t } server time of a predicted own hit, until confirmed
    this.localServe = null;       // my serve strike waiting for its tick
    this.newState = false;
    this.clockOffset = null;
    this.incomingSince = Infinity; // server t of the first state of the current flight toward me
    this.sentTimes = new Map();
  }

  // ---------- clock ----------
  ping() {
    if (!this.socket.connected) return;
    const t0 = performance.now();
    this.socket.emit('ping', { t: t0 }, () => {
      const r = (performance.now() - t0) / 1000;
      this.rtt = this.rttShown == null ? r : this.rtt * 0.7 + r * 0.3;
      this.rttShown = this.rtt;
      this.hud.setLatency(this.rtt * 1000);
    });
  }

  serverNow(nowMs) { return this.clockOffset == null ? null : nowMs / 1000 + this.clockOffset; }

  updateClock(s, nowMs) {
    if (s.paused) return; // server time stands still while paused; re-sync after
    const est = s.t + this.rtt / 2 - nowMs / 1000;
    if (this.clockOffset == null || Math.abs(est - this.clockOffset) > 0.25) this.clockOffset = est;
    else this.clockOffset += (est - this.clockOffset) * 0.05;
  }

  // ---------- server messages ----------
  restart(m) {
    // Rematch, or the server re-sending the match after I reconnected.
    this.hud.hideMatchOver();
    this.matchOver = m.status === 'matchOver';
    this.connLost = false;
    this.resetNet();
    if (m.resumed) this.hud.showBanner('Reconnected', 'Back in your match', 1800);
    else this.hud.hideBanner();
    this.setEnd(m.youAre, false, true);
    if (m.status === 'matchOver') this.showResumedMatchOver(m.games);
  }

  showResumedMatchOver(games) {
    if (!games) return;
    this.onMatchOver({ winner: games[0] > games[1] ? 0 : 1, games }, true);
  }

  setEnd(end, animate, force = false) {
    if (end === this.myEnd && !force) return;
    this.myEnd = end;
    this.localPad = createPaddle(end);
    this.input.setTarget(0, HIT_PLANE.DEFAULT_Y);
    this.pcam.setSide(end, animate);
    this.gs.setOwnSide(end);
    this.pball = null;
  }

  onState(s) {
    const now = performance.now();
    if (this.connLost) { this.connLost = false; this.hud.hideBanner(); }
    // A rematch or a new game resets server time: start over.
    if (this.latest && s.t < this.latest.t - 0.5) this.resetNet();
    if (this.latest && s.t < this.latest.t) return; // out of order
    this.updateClock(s, now);
    // Input delay: server tick that applied input #seq vs my clock when I sent it. This is
    // exactly how far ahead the ball must be shown so a swing meets what was on screen.
    const seq = s.acks && s.acks[this.me];
    if (s.ackT && this.sentTimes.has(seq)) {
      const d = s.ackT[this.me] - this.sentTimes.get(seq);
      this.sentTimes.delete(seq);
      if (d > -0.1 && d < 1) {
        if (this.inputDelay == null) { this.inputDelay = d; this.inputJitter = 0.01; }
        this.inputJitter = this.inputJitter * 0.9 + Math.abs(d - this.inputDelay) * 0.1;
        this.inputDelay = this.inputDelay * 0.9 + d * 0.1;
      }
    }
    if (this.predictable(s) && !this.predictable(this.latest)) this.incomingSince = s.t;
    this.buffer.push(s);
    while (this.buffer.length > 2 && this.buffer[1].t < s.t - 1) this.buffer.shift();
    const prev = this.latest;
    this.latest = s;
    this.newState = true;
    const end = s.ends[this.me];
    if (end !== this.myEnd) this.setEnd(end, true);
    if (!prev || prev.paused !== s.paused) this.hud.setPaused(!!s.paused && !this.waitTimer);
    if (s.ev && s.ev.some((e) => e.type === 'bounce' || e.type === 'paddle' || e.type === 'serveHit')) this.landingTimer = 0;
    if (s.ev && prev) this.playServerEvents(s, now);
    if (s.ev && s.ev.some((e) => e.type === 'endsSwitched') && !(prev && prev.phase === 'gameOver') && s.phase !== 'gameOver') {
      this.hud.showBanner('Switch ends', 'Deciding game: first to 5', 2000);
    }
  }

  onOpponentLeft(e) {
    if (e.permanent) {
      this.stopWaiting();
      this.opponentGone = true;
      this.input.enabled = false;
      if (document.pointerLockElement) document.exitPointerLock();
      this.hud.hideBanner();
      this.hud.setPaused(false);
      this.hud.showMatchOver({
        title: 'Opponent left',
        score: this.latest ? `${this.latest.games[this.me]} – ${this.latest.games[1 - this.me]}` : '',
        games: [],
        status: 'The match has ended.',
        onMenu: () => this.exit(),
      });
      return;
    }
    // Temporary: count down the grace period.
    const secs = e.graceSeconds || 30;
    const until = performance.now() + secs * 1000;
    this.stopWaiting();
    this.hud.setPaused(false);
    const tick = () => {
      const left = Math.max(0, Math.ceil((until - performance.now()) / 1000));
      const sub = `Waiting ${left}s for them to come back…`;
      if (this.matchOver) this.hud.setMatchOverStatus(`${this.names[1 - this.me]} disconnected. ${sub}`);
      else this.hud.showBanner('Opponent disconnected', sub, 0);
    };
    tick();
    this.waitTimer = setInterval(tick, 250);
  }

  stopWaiting() {
    if (!this.waitTimer) return;
    clearInterval(this.waitTimer);
    this.waitTimer = 0;
    if (this.matchOver) this.hud.setMatchOverStatus('');
    else this.hud.hideBanner();
    if (this.latest) this.hud.setPaused(!!this.latest.paused);
  }

  onRoomState(r) {
    if (this.matchOver && r.rematchVotes) {
      const mine = r.rematchVotes.includes(this.me);
      const theirs = r.rematchVotes.includes(1 - this.me);
      this.hud.setMatchOverStatus(mine && !theirs ? 'Waiting for your opponent to accept…' : !mine && theirs ? `${this.names[1 - this.me]} wants a rematch!` : '');
    }
  }

  onMatchOver(e, quiet = false) {
    this.matchOver = true;
    const won = e.winner === this.me;
    if (!quiet) this.sound.match(won);
    this.hud.showMatchOver({
      title: won ? 'You win the match!' : `${this.names[e.winner]} wins the match`,
      score: `${e.games[this.me]} – ${e.games[1 - this.me]}`,
      games: [`${this.names[this.me]} vs ${this.names[1 - this.me]}`],
      status: '',
      onRematch: () => { this.socket.emit('rematch', {}); this.hud.setMatchOverStatus('Waiting for your opponent to accept…'); },
      onMenu: () => this.exit(),
    });
  }

  exit() {
    this.socket.emit('leaveRoom', {});
    this.dispose();
    if (this.onExit) this.onExit();
  }

  // ---------- sound ----------
  /** Sounds from my own locally simulated ball play at once (it is what I see). */
  playLocal(e, now) {
    if (e.type === 'crossNet' || e.type === 'tableSide') return;
    const key = e.type === 'table' ? 'bounce' : e.type;
    if (now - (this.recentSounds[key] || 0) < 120) return;
    this.recentSounds[key] = now;
    this.sound.event(e);
  }

  /**
   * Sounds the server reports, delayed to when the ball on screen gets there (it is drawn a
   * little in the past). Skipped when my local simulation already played them.
   */
  playServerEvents(s, now) {
    const evT = s.t - TICK_DT;
    const when = this.renderT == null ? 0 : Math.max(0, Math.min(0.5, evT - this.renderT));
    for (const e of s.ev) {
      if (e.type === 'paddle' || e.type === 'serveHit') {
        const mine = e.type === 'paddle' ? e.side === this.myEnd : e.server === this.me;
        if (mine && now - this.lastLocalHit < 600) continue;
      } else if (this.pball && evT >= this.pball.t0) {
        continue; // covered by the local simulation
      }
      const key = e.type;
      if (e.type === 'bounce' || e.type === 'net' || e.type === 'floor') {
        if (now - (this.recentSounds[key] || 0) < 120) continue;
        this.recentSounds[key] = now + when * 1000;
      }
      this.sound.event(e, when);
    }
  }

  // ---------- input ----------
  /** Is it my serve, and what does pressing the button do right now? */
  serveAction() {
    const s = this.latest;
    if (!s || s.serving !== this.me || s.paused) return null;
    if (s.phase === 'serveReady') return 'toss';
    if (s.phase === 'toss') return 'hit';
    return null;
  }

  sendInput(now, swing, swingAt) {
    this.seq++;
    this.lastSend = now;
    const sNow = this.serverNow(now);
    if (sNow != null) {
      this.sentTimes.set(this.seq, sNow);
      if (this.sentTimes.size > 60) this.sentTimes.delete(this.sentTimes.keys().next().value);
    }
    this.socket.emit('input', {
      seq: this.seq,
      paddleX: this.localTarget.x,
      paddleY: this.localTarget.y,
      faceAngle: this.localTarget.angle,
      swing: swing || false,
      stroke: this.localTarget.swingType,
      assist: !!this.settings.s.assist,
      // Ball time I saw when I swung: the server applies the swing on that tick.
      swingAt: swing && swingAt != null ? swingAt : undefined,
    });
  }

  // ---------- state sampling ----------
  /** Interpolated state at server time t (null when nothing has arrived). */
  sampleAt(t) {
    const b = this.buffer;
    if (!b.length) return null;
    if (t <= b[0].t) return b[0];
    const last = b[b.length - 1];
    if (t >= last.t) return last;
    let i = b.length - 1;
    while (i > 0 && b[i - 1].t > t) i--;
    const A = b[i - 1]; const B = b[i];
    const k = (t - A.t) / Math.max(1e-6, B.t - A.t);
    const ballJump = dist(A.ball.p, B.ball.p) > 1.2; // new serve / end switch: no smearing
    return {
      ...B,
      ball: ballJump ? (k < 0.5 ? A.ball : B.ball) : {
        p: lerpP(A.ball.p, B.ball.p, k), v: lerpP(A.ball.v, B.ball.v, k), spin: lerpP(A.ball.spin, B.ball.spin, k),
      },
      paddles: [0, 1].map((n) => ({
        p: lerpP(A.paddles[n].p, B.paddles[n].p, k),
        angle: lerp(A.paddles[n].angle, B.paddles[n].angle, k),
        yaw: lerp(A.paddles[n].yaw, B.paddles[n].yaw, k),
      })),
    };
  }

  /** Server's ball at time t: interpolated from history, or simulated forward from the newest state. */
  authBallAt(t) {
    const L = this.latest;
    const buf = this.buffer;
    if (t >= L.t) {
      const b = cloneBall(L.ball);
      if (FREE.has(L.phase)) simForward(b, Math.min(MAX_FORWARD, t - L.t));
      return b;
    }
    if (t <= buf[0].t) return cloneBall(buf[0].ball);
    let i = buf.length - 1;
    while (i > 0 && buf[i - 1].t > t) i--;
    const A = buf[i - 1]; const B = buf[i];
    // Simulate from A (so bounces stay sharp), then blend in whatever A couldn't know about
    // (a paddle hit, a correction) so the result lands exactly on B.
    const k = (t - A.t) / Math.max(1e-6, B.t - A.t);
    if (!FREE.has(A.phase)) return cloneBall(k < 0.5 ? A.ball : B.ball);
    const atT = simForward(cloneBall(A.ball), t - A.t);
    const atB = simForward(cloneBall(atT), B.t - t);
    const err = { x: B.ball.p.x - atB.p.x, y: B.ball.p.y - atB.p.y, z: B.ball.p.z - atB.p.z };
    if (Math.hypot(err.x, err.y, err.z) > 1.2) return cloneBall(k < 0.5 ? atT : B.ball); // new serve: no smearing
    atT.p.x += err.x * k; atT.p.y += err.y * k; atT.p.z += err.z * k;
    atT.v.x += (B.ball.v.x - atB.v.x) * k; atT.v.y += (B.ball.v.y - atB.v.y) * k; atT.v.z += (B.ball.v.z - atB.v.z) * k;
    return atT;
  }

  /** States where I act on the ball: it is flying to my end, or it is my serve toss. */
  predictable(x) {
    if (!x || x.paused) return false;
    if (x.phase === 'toss') return x.serving === this.me;
    return LIVE.has(x.phase) && Math.sign(x.ball.v.z) === SIDE_SIGN[this.myEnd];
  }

  /** Show the ball ahead (predicted)? Also while my own hit awaits the server's answer. */
  wantPrediction() {
    const L = this.latest;
    if (this.pendingHit && L && !L.paused && LIVE.has(L.phase)) return true;
    return this.predictable(L);
  }

  setOffset(from, to, snap = SNAP_DIST) {
    // Blend a correction: show the old position and let the gap fade out.
    if (dist(from, to) > snap) { this.ballOff = { x: 0, y: 0, z: 0 }; return; }
    this.ballOff.x += from.x - to.x; this.ballOff.y += from.y - to.y; this.ballOff.z += from.z - to.z;
  }

  // ---------- frame ----------
  frame(now) {
    const realDt = Math.min(0.1, (now - this.last) / 1000);
    this.last = now;
    const L = this.latest;
    const paused = !!(L && L.paused);

    // Input -> my target (world space, mapped through my own camera).
    const inp = this.input.sample(realDt);
    Object.assign(this.localTarget, { x: inp.x, y: inp.y, angle: inp.angle, swingType: inp.swingType });
    let swing = null;
    let serveHit = null;
    const easyOn = !!this.settings.s.easy;
    if (inp.swing && this.input.enabled && !paused) {
      const act = this.serveAction();
      if (act === 'toss') { this.socket.emit('serveToss', {}); this.autoServe = easyOn; }
      else if (act === 'hit') serveHit = inp.swingType;
      else swing = inp.swingType;
    }

    const sNow = this.serverNow(now);
    const ready = L && sNow != null;

    // Easy mode: pull the paddle to the incoming ball and swing for the player.
    if (easyOn && ready && !paused && this.input.enabled) {
      const incoming = LIVE.has(L.phase) && Math.sign(L.ball.v.z) === SIDE_SIGN[this.myEnd] && !this.pendingHit;
      const ball = this.pball && !this.pball.toss ? this.pball.b : (incoming ? this.authBallAt(sNow + this.lead) : null);
      const ballT = this.pball && !this.pball.toss ? this.pball.t : sNow + this.lead;
      this.easy.update(realDt, ball, this.myEnd, incoming, this.incomingSince, ballT);
      const tg = this.easy.target(this.localTarget.x, this.localTarget.y);
      this.localTarget.x = tg.x; this.localTarget.y = tg.y;
      const at = swing ? null : this.easy.scheduleSwing();
      if (at != null) {
        swing = inp.swingType === 'normal' ? 'top' : inp.swingType;
        this.easySwingAt = at; // both the server and my local paddle start the swing on that tick
      }
      // One-press serve: strike automatically near the top of the toss I see.
      const tossBall = this.pball && this.pball.toss ? this.pball.b : (L.phase === 'toss' ? L.ball : null);
      if (this.autoServe && L.phase === 'toss' && L.serving === this.me && tossBall && tossBall.v.y < 0.3 && !serveHit) {
        serveHit = inp.swingType;
        this.autoServe = false;
      }
    } else {
      this.easy.update(realDt, null, this.myEnd, false, null);
    }
    if (L && L.phase !== 'toss' && L.phase !== 'serveReady') this.autoServe = false;
    const serving = L && ['countdown', 'serveReady', 'toss'].includes(L.phase);
    if (swing && !serving && this.easySwingAt == null) this.localTarget.swing = true;

    // Ball lead: ahead when the ball is coming to me, behind otherwise; changed gradually.
    const predict = ready && this.wantPrediction();
    const behind = -(this.rtt / 2 + INTERP_DELAY);
    // A little extra over the average so most inputs arrive before their tick (the server holds them).
    const ahead = Math.max(0, Math.min(0.3, this.inputDelay == null ? this.rtt / 2 : this.inputDelay + 2 * this.inputJitter + 0.008));
    // While I hold the ball to serve, nothing moves, so the lead can jump straight ahead and my
    // toss shows the moment I press.
    const holding = ready && !paused && L.phase === 'serveReady' && L.serving === this.me;
    const targetLead = predict || holding ? ahead : behind;
    if (holding) this.lead = targetLead;
    else if (!paused) this.lead += Math.max(-LEAD_RATE * realDt, Math.min(LEAD_RATE * realDt, targetLead - this.lead));

    // Reconcile the local ball with a newly received server state.
    if (ready && this.newState && this.pball) {
      if (this.pendingHit && L.t > this.pendingHit.t + 0.05) this.pendingHit = null;
      if (!this.pendingHit) {
        const auth = this.authBallAt(this.pball.t);
        this.setOffset(this.pball.b.p, auth.p);
        this.pball.b = auth;
        this.pball.prevP = { ...auth.p };
      }
    }
    this.newState = false;

    // Leaving prediction (ball going away, point over, pause): hand over to the server's ball.
    if (this.pball && !predict) {
      const t = sNow + this.lead;
      const b = paused ? cloneBall(L.ball) : this.authBallAt(t);
      this.setOffset(this.pball.b.p, b.p, this.pball.toss ? 1.5 : SNAP_DIST); // my serve: let it leave the hand
      this.pball = null;
      this.pendingHit = null;
    }

    // Fixed 60 Hz ticks: my paddle, and the predicted ball against it.
    this.acc += paused ? 0 : realDt;
    // A swing starts on my next tick; tell the server which ball time that tick shows.
    const tickBallT = ready ? sNow + this.lead - this.acc + TICK_DT : null;
    const swingAt = swing && this.easySwingAt != null ? this.easySwingAt : tickBallT;
    if (swing && this.easySwingAt != null) { this.localSwingType = swing; this.localSwingAt = this.easySwingAt; this.easySwingAt = null; }
    if (this.input.enabled && (swing || now - this.lastSend >= SEND_INTERVAL)) this.sendInput(now, swing, swingAt);
    // The serve strike is aimed at the toss height I saw, like a swing.
    if (serveHit) {
      this.socket.emit('serveHit', { stroke: serveHit, at: tickBallT ?? undefined });
      this.localServe = { at: tickBallT ?? -Infinity, type: serveHit, angle: this.localTarget.angle };
    }
    if (!L || L.phase !== 'toss') this.localServe = null;
    let ticks = Math.floor(this.acc / TICK_DT);
    if (ticks > 8) { ticks = 8; this.acc = ticks * TICK_DT; }
    // Start simulating only once the shown time is past the opponent's hit (or the serve):
    // before that the ball is still on its way to them.
    if (ready && predict && !this.pball && sNow + this.lead - this.acc >= this.incomingSince) {
      const t0 = sNow + this.lead - this.acc;
      this.pball = { b: this.authBallAt(t0), t: t0, t0, prevP: null };
      this.pball.prevP = { ...this.pball.b.p };
    }
    for (let k = 1; k <= ticks; k++) {
      this.acc -= TICK_DT;
      this.localPad.assist = this.settings.s.assist ? HIT_ASSIST.STRENGTH : 0;
      if (this.localSwingAt != null && ready && sNow + this.lead - this.acc >= this.localSwingAt - 1e-6) {
        this.localTarget.swing = true;
        this.localTarget.swingType = this.localSwingType;
        this.localSwingAt = null;
      }
      updatePaddle(this.localPad, this.localTarget, TICK_DT);
      this.localTarget.swing = false;
      if (this.pball) {
        const pb = this.pball;
        pb.prevP = { ...pb.b.p };
        const want = sNow + this.lead - this.acc;
        const dt = Math.max(0, Math.min(2 * TICK_DT, want - pb.t));
        const ev = [];
        // Only my paddle matters for a ball coming to me (the server never lets it through to the other one).
        pb.toss = L.phase === 'toss';
        // My serve strike, predicted with the server's solver (minus its small random error).
        const sv = this.localServe;
        if (pb.toss && sv && pb.t + dt >= sv.at && pb.b.v.y <= 0.3) {
          const { v, spin } = serveStrike(pb.b, this.myEnd, sv.type, sv.angle);
          pb.b.v = v; pb.b.spin = spin;
          this.localPad.swing = { t: SWING.TIME * 0.15, type: sv.type };
          this.localPad.hitCooldown = 0.5;
          this.localServe = null;
          this.pendingHit = { t: pb.t };
          this.lastLocalHit = now;
          this.sound.paddle(4, pb.b.p);
        }
        simForward(pb.b, dt, pb.toss ? null : [this.localPad], ev);
        pb.t += dt;
        if (ev.some((e) => e.type === 'paddle')) { this.pendingHit = { t: pb.t }; this.lastLocalHit = now; }
        for (const e of ev) this.playLocal(e, now);
      }
    }
    const alpha = this.acc / TICK_DT;
    if (ready) this.renderT = sNow + this.lead;

    // Ball position to draw.
    let ballP = null;
    if (ready) {
      if (this.pball) {
        ballP = lerpP(this.pball.prevP, this.pball.b.p, alpha);
      } else {
        const t = sNow + this.lead;
        ballP = (paused ? L.ball : this.authBallAt(t)).p;
      }
      const f = Math.exp(-realDt / RECONCILE_TAU);
      this.ballOff.x *= f; this.ballOff.y *= f; this.ballOff.z *= f;
      ballP = { x: ballP.x + this.ballOff.x, y: ballP.y + this.ballOff.y, z: ballP.z + this.ballOff.z };
    }

    if (ready) {
      // Opponent paddle: in the past, on the server clock.
      const S = paused ? L : this.sampleAt(sNow + behind);
      const myIdx = this.myEnd === 'A' ? 0 : 1;
      ['A', 'B'].forEach((end, k) => {
        if (k === myIdx) {
          const pad = this.localPad;
          this.gs.setPaddle(end, lerpP(pad.prevP, pad.p, alpha), pad.angle, pad.yaw);
        } else {
          this.gs.setPaddle(end, S.paddles[k].p, S.paddles[k].angle, S.paddles[k].yaw);
        }
      });
      this.gs.setBall(ballP, true);

      // Assist marker for a ball coming to my end.
      this.landingTimer -= realDt;
      if (this.landingTimer <= 0) {
        this.landingTimer = 0.1;
        const incoming = LIVE.has(L.phase) && Math.sign(L.ball.v.z) === SIDE_SIGN[this.myEnd] && !this.pendingHit;
        this.landing = this.settings.s.marker && incoming ? predictLanding(L.ball, this.myEnd) : null;
      }
      this.gs.setBounceMarker(this.landing);

      this.hud.setScore({ names: this.names, games: L.games, scores: L.scores, server: L.serving, gameNumber: L.gameNumber, highlight: this.me });
      const count = L.phase === 'countdown' && !paused ? Math.max(1, Math.ceil(L.phaseT)) : null;
      if (count !== this.lastCount) { if (count) this.sound.beep(false); else if (this.lastCount && !paused) this.sound.beep(true); }
      this.lastCount = count;
      this.hud.setCountdown(count);
      const act = this.serveAction();
      let prompt = '';
      const easyOn2 = !!this.settings.s.easy;
      if (act === 'toss') prompt = easyOn2 ? 'Your serve: click / tap / Space to serve' : 'Your serve: Space / click / tap to toss';
      else if (act === 'hit' && easyOn2 && this.autoServe) prompt = '';
      else if (act === 'hit') prompt = 'Space / click / tap again to strike (Shift: backspin, Ctrl: topspin)';
      else if (!paused && (L.phase === 'serveReady' || L.phase === 'toss')) prompt = `${this.names[L.serving]} is serving…`;
      this.hud.setPrompt(this.opponentGone ? '' : prompt);
    }

    this.pcam.update(realDt, this.localPad.base.x);
    this.gs.updateFigures(realDt);
    this.gs.render();
    this.hud.setDebug(`${this.names[this.me]} · end ${this.myEnd}${this.settings.s.easy ? ' · easy mode' : `\nmouse: ${this.input.locked ? 'captured' : 'click table to capture'}`}`);
    this.rafId = requestAnimationFrame((t) => this.frame(t));
  }

  /** Numbers for tests and the debug overlay. */
  netStats() {
    return {
      rtt: Math.round(this.rtt * 1000), inputDelay: Math.round((this.inputDelay ?? 0) * 1000), jitter: Math.round((this.inputJitter ?? 0) * 1000), lead: Math.round(this.lead * 1000), predicting: !!this.pball,
      pendingHit: !!this.pendingHit, offset: Math.hypot(this.ballOff.x, this.ballOff.y, this.ballOff.z),
    };
  }

  dispose() {
    cancelAnimationFrame(this.rafId);
    clearInterval(this.pingTimer);
    clearInterval(this.waitTimer);
    this.listeners.forEach(([ev, fn]) => this.socket.off(ev, fn));
    this.listeners = [];
    window.removeEventListener('keydown', this.keyHandler);
    this.input.enabled = false;
    if (document.pointerLockElement) document.exitPointerLock();
    this.hud.hideMatchOver();
    this.hud.hideBanner();
    this.hud.setPrompt('');
    this.hud.setCountdown(null);
    this.hud.setPaused(false);
    this.hud.setLatency(null);
    this.hud.board.classList.add('hidden');
    this.gs.setBounceMarker(null);
  }
}

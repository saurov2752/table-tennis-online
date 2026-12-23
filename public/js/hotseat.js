// Hot-seat mode (?mode=hotseat): a full local match on one device. The view stays behind
// Player 1; whoever must act next gets the controls. Runs the same shared match engine the server uses.
// Computer mode (?mode=cpu&level=easy|normal|hard): you are Player 1, the computer plays Player 2.
import { PlayerCamera } from './camera.js';
import { Hud } from './hud.js';
import { InputController } from './input.js';
import { EasyAssist, intercept } from './easy.js';
import { HIT_PLANE, SIDE_SIGN, PADDLE_PHYS } from '/shared/constants.js';
import {
  createGame, stepGame, createStepper, predictLanding, TICK_DT, activePlayer, forcePoint, GUIDED, padScale,
} from '/shared/physics.js';

const params = new URLSearchParams(location.search);

// Computer opponent levels (it plays with the Easy mode big bat). AIM: how far (m, std dev)
// its bat lands from the ball, growing
// as the rally speeds up; FLICK: how often it strokes instead of blocking.
const CPU_LEVELS = {
  easy: { AIM: 0.16, FLICK: 0.15, SERVE_DELAY: 1.4 },
  normal: { AIM: 0.12, FLICK: 0.35, SERVE_DELAY: 1.1 },
  hard: { AIM: 0.09, FLICK: 0.55, SERVE_DELAY: 0.9 },
};
const gauss = () => { const u = Math.random() || 1e-9; return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * Math.random()); };

/** The computer's bat: aims for where the ball will cross, a little off, and serves by itself. */
class CpuPlayer {
  constructor(level) { this.L = CPU_LEVELS[level] || CPU_LEVELS.normal; this.reset(); }
  reset() { this.key = null; this.off = null; this.flick = false; this.swung = false; this.serveWait = null; this.valid = false; }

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
      const grow = 1 + 0.08 * (g.rally && g.rally.hits ? g.rally.hits : 0);
      this.off = { x: gauss() * this.L.AIM * grow, y: gauss() * this.L.AIM * grow * 0.7 };
      this.flick = Math.random() < this.L.FLICK;
    }
    const plan = intercept(g.ball, end, this.valid);
    if (!plan) return;
    this.valid = true;
    inp.x = plan.x + this.off.x; inp.y = plan.y + this.off.y;
    if (this.flick && !this.swung && plan.tta <= 0.13) { this.swung = true; Object.assign(inp, { swing: true, swingType: 'top' }); }
  }
}

export function startHotseat(gs, app) {
  const { sound } = app;
  const canvas = document.getElementById('game');
  const hud = new Hud();
  const pcam = new PlayerCamera(gs.camera);
  const swingBtn = document.getElementById('swingBtn');
  if (matchMedia('(pointer: coarse)').matches) swingBtn.classList.remove('hidden');
  const input = new InputController(canvas, pcam, { swingButton: swingBtn });
  const cpuMode = params.get('mode') === 'cpu';
  const cpu = cpuMode ? new CpuPlayer(params.get('level')) : null;
  const ME = 0; // in computer mode I am always Player 1
  const names = cpuMode ? ['You', 'Computer'] : ['Player 1', 'Player 2'];
  let assistOn = true;
  let easyOn = true;
  const easy = new EasyAssist();
  let flight = 0;
  let autoServe = false;
  let assistMarker = true;
  app.onSettings((st) => {
    input.sensitivity = st.sensitivity;
    input.touchSensitivity = 1.6 * st.sensitivity;
    input.useLock = !st.easy;
    input.mouseFlick = st.easy;
    if (st.easy && document.pointerLockElement) document.exitPointerLock();
    hud.setEasy(st.easy);
    pcam.heightOffset = st.cameraHeight;
    assistMarker = st.marker;
    assistOn = st.assist;
    easyOn = st.easy;
  });
  let lastCount = null;

  const overrides = {};
  if (params.get('points')) overrides.pointsToWin = Math.max(2, Number(params.get('points')));
  if (params.get('bestof')) overrides.bestOf = Math.max(1, Number(params.get('bestof')));
  let g = createGame(overrides, (Math.random() * 1e9) | 0);

  // Each player's last paddle target; the active player's comes from the local input.
  const lastInput = [0, 1].map(() => ({ x: 0, y: HIT_PLANE.DEFAULT_Y, angle: PADDLE_PHYS.DEFAULT_ANGLE }));
  let active = activePlayer(g);
  let pending = null; // swing/toss pressed this frame, consumed by the next tick
  let ballPrev = { ...g.ball.p };
  let landing = null;
  let landingTimer = 0;
  const stepper = createStepper(TICK_DT);
  const timeScale = Math.min(1, Math.max(0.1, Number(params.get('speed')) || 1)); // ?speed=0.25 slow-mo for testing

  // The view always stays behind Player 1 (and follows Player 1 when ends switch).
  // Whoever must hit next gets the controls; Player 2 moves the far paddle from this view.
  function viewPlayer(pIn, animate) {
    const p = cpuMode ? ME : pIn; // against the computer my controls never move
    const viewEnd = g.ends[0];
    if (viewEnd !== pcam.side || animate) {
      pcam.setSide(viewEnd, animate);
      gs.setOwnSide(viewEnd);
    }
    const end = g.ends[p];
    pcam.controlSide = end === viewEnd ? null : end;
    // With a free cursor (Easy mode) the cursor itself places the new paddle.
    if (input.useLock) input.setTarget(lastInput[p].x, lastInput[p].y);
    input.angle = lastInput[p].angle;
  }
  viewPlayer(active, false);
  hud.showControlsOnce();

  function handleEvents(events) {
    for (const e of events) {
      if (sound.event(e)) continue;
      switch (e.type) {
        case 'pointScored':
          sound.point(true);
          hud.showBanner(`${names[e.scorer]} scores`, e.reason, 2000);
          break;
        case 'letServe':
          hud.showBanner('Let', 'Replay the serve', 1500);
          break;
        case 'gameOver':
          sound.game(true);
          hud.showBanner(`${names[e.gameWinner]} wins game ${g.gameNumber}`, `Games ${e.games[0]}–${e.games[1]} · switching ends`, 3000);
          break;
        case 'endsSwitched':
          if (g.phase !== 'gameOver') hud.showBanner('Switch ends', 'Deciding game: first to 5', 2000);
          viewPlayer(activePlayer(g), true);
          break;
        case 'matchOver':
          sound.match(true);
          hud.showMatchOver({
            title: `${names[e.winner]} wins the match!`,
            score: `${e.games[0]} – ${e.games[1]}`,
            games: [`Final game ${g.scores[0]}–${g.scores[1]}`],
            status: cpuMode ? `Against the computer (${params.get('level') || 'normal'})` : 'Local hot-seat match',
            onRematch: () => { hud.hideMatchOver(); g = createGame(overrides, (Math.random() * 1e9) | 0); active = activePlayer(g); viewPlayer(active, false); },
            onMenu: () => { location.href = '/'; },
          });
          break;
        default:
      }
    }
  }

  function tick(dt) {
    const inputs = [0, 1].map((p) => ({ ...lastInput[p] }));
    if (cpu) {
      Object.assign(inputs[1], { swing: false, toss: false, serve: false });
      if (!g.paused) cpu.act(g, 1, inputs[1], flight, dt);
    }
    // Against the computer, only my presses count, and only when it's my turn.
    if (cpu && pending && active !== ME) pending = null;
    if (pending && g.phase === 'serveReady' && g.server === active) autoServe = easyOn;
    // Easy mode: slide the active player's bat onto the ball when it is already close.
    if (easyOn && !g.paused) {
      const who = cpuMode ? ME : active;
      const end = g.ends[who];
      const incoming = (g.phase === 'rally' || g.phase === 'serveFlight') && Math.sign(g.ball.v.z) === SIDE_SIGN[end];
      easy.update(dt, g.ball, end, incoming, flight);
      const tg = easy.target(inputs[who].x, inputs[who].y);
      inputs[who].x = tg.x; inputs[who].y = tg.y;
      if (autoServe && g.phase === 'toss' && g.server === active && g.ball.v.y < 0.3) {
        Object.assign(inputs[active], { serve: true, swingType: input.swingType });
        autoServe = false;
      }
    }
    if (g.phase !== 'toss' && g.phase !== 'serveReady') autoServe = false;
    if (pending) {
      Object.assign(inputs[active], { swing: true, swingType: pending.swingType, toss: true, serve: true });
      pending = null;
    }
    ballPrev = { ...g.ball.p };
    const mine = easyOn ? GUIDED : assistOn ? 1 : 0;
    g.paddles[g.ends[0]].assist = mine;
    g.paddles[g.ends[1]].assist = cpu ? GUIDED : mine; // the computer always plays the easy-mode return
    const events = stepGame(g, inputs, dt);
    handleEvents(events);
    if (events.some((e) => e.type === 'bounce' || e.type === 'paddle' || e.type === 'serveHit')) landingTimer = 0;
    if (events.some((e) => e.type === 'paddle' || e.type === 'serveHit')) flight++;
    // Hot-seat: hand the controls (and the view) to whoever must act next.
    const next = activePlayer(g);
    if (next !== active) {
      active = next;
      if (!events.some((e) => e.type === 'endsSwitched')) viewPlayer(active, false);
    }
  }

  // ---------- keys ----------
  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey) return;
    switch (e.code) {
      case 'KeyP': g.paused = !g.paused; hud.setPaused(g.paused); break;
      case 'KeyM': app.settings.set('marker', !assistMarker); break;
      case 'KeyH': hud.showControls(); break;
      case 'BracketLeft': handleEvents(forcePoint(g, 0)); break;  // debug: point to Player 1
      case 'BracketRight': handleEvents(forcePoint(g, 1)); break; // debug: point to Player 2
      default:
    }
  });
  window.addEventListener('resize', () => gs.resize());

  // ---------- loop ----------
  let last = performance.now();
  let fpsAcc = 0; let fpsFrames = 0; let fps = 0;
  const lerpP = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t });
  function frame(now) {
    const realDt = Math.min(0.1, (now - last) / 1000);
    last = now;

    const s = input.sample(realDt);
    Object.assign(lastInput[cpuMode ? ME : active], { x: s.x, y: s.y, angle: s.angle, swingType: s.swingType });
    if (s.swing) pending = { swingType: s.swingType };

    // The game waits while the controls overlay is open.
    const alpha = stepper(g.paused || hud.controlsOpen ? 0 : realDt * timeScale, tick);

    const end = g.ends[cpuMode ? ME : active];
    landingTimer -= realDt;
    if (landingTimer <= 0) {
      landingTimer = 0.1;
      const live = g.phase === 'rally' || g.phase === 'serveFlight';
      const incoming = live && Math.sign(g.ball.v.z) === SIDE_SIGN[end];
      landing = assistMarker && incoming ? predictLanding(g.ball, end) : null;
    }

    pcam.update(realDt, g.paddles[pcam.side].base.x);
    for (const side of ['A', 'B']) {
      const pad = g.paddles[side];
      gs.setPaddle(side, lerpP(pad.prevP, pad.p, alpha), pad.angle, pad.yaw, padScale(pad));
    }
    gs.updateFigures(realDt);
    gs.setBall(lerpP(ballPrev, g.ball.p, alpha), true);
    gs.setBounceMarker(landing);
    gs.render();

    // HUD
    hud.setScore({ names, games: g.games, scores: g.scores, server: g.server, gameNumber: g.gameNumber, highlight: active });
    const count = g.phase === 'countdown' ? Math.max(1, Math.ceil(g.phaseT)) : null;
    if (count !== lastCount && !g.paused) { if (count) sound.beep(false); else if (lastCount) sound.beep(true); }
    lastCount = count;
    hud.setCountdown(count);
    let prompt = '';
    if (g.phase === 'serveReady') prompt = `${names[g.server]} to serve: Space / click / tap${easyOn ? '' : ' to toss'}`;
    else if (g.phase === 'toss' && !easyOn) prompt = 'Space / click / tap again to strike (Shift: backspin, Ctrl: topspin)';
    hud.setPrompt(prompt);

    fpsAcc += realDt; fpsFrames++;
    if (fpsAcc > 0.5) { fps = Math.round(fpsFrames / fpsAcc); fpsAcc = 0; fpsFrames = 0; }
    if (cpuMode) prompt = g.phase === 'serveReady' && g.server !== ME ? 'Computer to serve' : prompt.replace(`${names[ME]} to serve`, 'Your serve');
    if (cpuMode) hud.setPrompt(prompt);
    hud.setDebug(`${cpuMode ? `vs computer (${params.get('level') || 'normal'})` : `hot-seat · you are ${names[active]}`} (end ${end})\nfps: ${fps}${easyOn ? '\neasy mode' : `\nmouse: ${input.locked ? 'captured' : 'click table to capture'}`}`);
    rafId = requestAnimationFrame(frame);
  }
  let rafId = requestAnimationFrame(frame);

  window.__tt = {
    get g() { return g; }, gs, pcam, input, hud,
    press: (swingType = 'normal') => { pending = { swingType }; },
    stop: () => { cancelAnimationFrame(rafId); input.dispose(); gs.dispose(); },
  };
}

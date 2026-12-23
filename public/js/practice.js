// Practice mode (?mode=practice): ball feeder + free hot-seat hitting, no rules.
// A tuning sandbox, kept for testing how hitting feels.
import { PlayerCamera } from './camera.js';
import { Hud } from './hud.js';
import { InputController } from './input.js';
import { EasyAssist } from './easy.js';
import { ShotPanel, ShotReferee, RPM, randomFeed } from './debug.js';
import { HALF_LENGTH, HIT_PLANE, TABLE, SIDE_SIGN } from '/shared/constants.js';
import {
  createBall, makeLaunch, stepBall, createStepper, predictLanding, isDead, vec, TICK_DT, GUIDED, padScale,
  createPaddle, updatePaddle, classifyReturn,
} from '/shared/physics.js';

const other = (s) => (s === 'A' ? 'B' : 'A');
const STROKE_NAMES = { normal: 'drive', top: 'topspin', slice: 'slice' };

export function startPractice(gs, app) {
  const { sound } = app;
  document.body.classList.add('practice');
  const canvas = document.getElementById('game');
  const hud = new Hud();

  const params = new URLSearchParams(location.search);
  const pcam = new PlayerCamera(gs.camera);
  const initialSide = params.get('view') === 'B' ? 'B' : 'A';
  pcam.setSide(initialSide);
  gs.setOwnSide(initialSide);

  document.getElementById('shotPanel').classList.remove('hidden');
  document.getElementById('help').classList.remove('hidden');
  const swingBtn = document.getElementById('swingBtn');
  if (matchMedia('(pointer: coarse)').matches) swingBtn.classList.remove('hidden');
  const input = new InputController(canvas, pcam, { swingButton: swingBtn });
  let assistMarker = true;
  let easyOn = true;
  const easy = new EasyAssist();
  let flight = 0;
  let rallyHits = 0; // returns since the last feed: Easy mode speeds up with each one // counts shots, so Easy mode swings once per ball
  app.onSettings((st) => {
    easyOn = st.easy;
    // Easy mode keeps the screen clean: the test-shot panel and key list are for Pro mode (G / H still open them).
    document.getElementById('shotPanel').classList.toggle('hidden', st.easy);
    document.getElementById('help').classList.toggle('hidden', st.easy);
    input.sensitivity = st.sensitivity;
    input.touchSensitivity = 1.6 * st.sensitivity;
    input.useLock = !st.easy;
    input.mouseFlick = st.easy;
    if (st.easy && document.pointerLockElement) document.exitPointerLock();
    hud.setEasy(st.easy);
    pcam.heightOffset = st.cameraHeight;
    assistMarker = st.marker;
  });

  const paddles = { A: createPaddle('A'), B: createPaddle('B') };
  // Last target for each side; the side you are not controlling keeps its last target.
  const targets = {
    A: { x: 0, y: HIT_PLANE.DEFAULT_Y, angle: paddles.A.angle, swing: false, swingType: 'normal' },
    B: { x: 0, y: HIT_PLANE.DEFAULT_Y, angle: paddles.B.angle, swing: false, swingType: 'normal' },
  };
  const rawInput = { x: 0, y: HIT_PLANE.DEFAULT_Y }; // where the mouse puts my paddle, before Easy mode's pull
  let pendingSwing = null; // swing pressed this frame, consumed by the next physics tick
  let paused = false;
  let hotseat = false;

  // ---------- simulation ----------
  let ball = createBall(vec(0, TABLE.HEIGHT + 0.3, 0.6));
  let prevBallP = { ...ball.p };
  let simTime = 0;
  let referee = null;
  let deadTimer = 0;
  let landing = null;
  let landingTimer = 0;
  let lastHitter = null;
  let awaitingReturnFrom = null;  // side that must hit next
  const stats = { A: { hits: 0, in: 0 }, B: { hits: 0, in: 0 } };
  const stepper = createStepper(TICK_DT);
  const events = [];

  const panel = new ShotPanel({ onLaunch: () => launch() });

  function launch() {
    const hitter = panel.launchFromOpponent ? other(pcam.side) : pcam.side;
    const r = hitter === 'A' ? -1 : 1; // hitter's right in world X
    const make = (p) => makeLaunch({
      from: hitter, x: p.x * r, y: p.height, back: HIT_PLANE.BACK,
      speed: p.speed, elevation: p.elevation, aimX: p.aimX * r, topspin: p.topspin, sidespin: p.sidespin,
    });
    let p = panel.params;
    if (panel.random) {
      // Random feeds must be good balls: retry until one lands on the receiver's half.
      for (let i = 0; i < 20; i++) {
        p = randomFeed();
        if (classifyReturn(make(p), hitter).r === 'in') break;
      }
    }
    ball = make(p);
    prevBallP = { ...ball.p };
    // Move the feeder's paddle to the contact point so the shot looks struck.
    targets[hitter].x = ball.p.x - r * 0.05; targets[hitter].y = ball.p.y;
    Object.assign(paddles[hitter].base, { x: targets[hitter].x, y: targets[hitter].y });
    paddles[hitter].hitCooldown = 0.3; // the feed ball starts on the feeder's blade
    referee = new ShotReferee(hitter);
    lastHitter = hitter;
    awaitingReturnFrom = other(hitter);
    flight++;
    rallyHits = 0; paddles.A.rallyHits = paddles.B.rallyHits = 0;
    simTime = 0; deadTimer = 0; landing = null;
    gs.clearTrail();
    panel.clearLog();
    panel.log(`Feed from ${hitter}: ${(p.speed * 3.6).toFixed(0)} km/h, ${Math.abs(p.topspin * RPM).toFixed(0)} rpm ${p.topspin >= 0 ? 'top' : 'back'}spin`, 'info');
  }

  function onPaddleHit(e) {
    const side = e.side;
    const pad = paddles[side];
    const stroke = pad.swing ? STROKE_NAMES[pad.swing.type] : 'block';
    stats[side].hits++;
    const sp = Math.hypot(ball.v.x, ball.v.y, ball.v.z);
    const h = Math.hypot(ball.v.x, ball.v.z) || 1;
    const top = ((ball.spin.x * ball.v.z) / h - (ball.spin.z * ball.v.x) / h) * RPM;
    panel.log(`${side} ${stroke}: ${(sp * 3.6).toFixed(0)} km/h, ${Math.abs(top).toFixed(0)} rpm ${top >= 0 ? 'top' : 'back'}${e.edge ? ' (rim!)' : e.offCenter > 0.7 ? ' (off-centre)' : ''}`, 'info');
    referee = new ShotReferee(side);
    referee.fromPaddle = true;
    flight++;
    lastHitter = side;
    awaitingReturnFrom = other(side);
    rallyHits++;
    paddles.A.rallyHits = paddles.B.rallyHits = rallyHits;
    deadTimer = 0;
    if (hotseat) switchSide(other(side), false); // hand control to whoever must hit next
  }

  function tick(dt) {
    // Paddles first (server-style: validated targets -> positions/velocities).
    const own = pcam.side;
    // Easy mode: slide my bat onto the ball when it is already close.
    if (easyOn) {
      const incoming = Math.sign(ball.v.z) === SIDE_SIGN[own] && !isDead(ball) && lastHitter !== own;
      easy.update(dt, ball, own, incoming, flight);
      const tg = easy.target(rawInput.x, rawInput.y);
      targets[own].x = tg.x; targets[own].y = tg.y;
    }
    if (pendingSwing) { targets[own].swing = true; targets[own].swingType = pendingSwing; pendingSwing = null; }
    updatePaddle(paddles.A, targets.A, dt);
    updatePaddle(paddles.B, targets.B, dt);
    targets.A.swing = false; targets.B.swing = false;

    prevBallP = { ...ball.p };
    events.length = 0;
    stepBall(ball, dt, events, [paddles.A, paddles.B]);
    simTime += dt;
    for (const e of events) {
      sound.event(e);
      if (e.type === 'paddle') { onPaddleHit(e); continue; }
      if (referee) {
        const line = referee.handle(e, simTime);
        if (line) {
          panel.log(line[0], line[1]);
          if (line[1] === 'good' && referee.fromPaddle) stats[referee.hitter].in++;
        }
      }
    }
    if (events.length) landingTimer = 0;
    // Missed: the ball got well past the receiver's paddle.
    if (awaitingReturnFrom && Math.sign(ball.p.z) === SIDE_SIGN[awaitingReturnFrom]
      && Math.abs(ball.p.z) > HALF_LENGTH + HIT_PLANE.BACK + 0.35) {
      if (referee && referee.verdict === 'in') panel.log(`${awaitingReturnFrom} missed the ball`, 'bad');
      awaitingReturnFrom = null;
    }
    if (isDead(ball) || simTime > 8) {
      deadTimer += dt;
      if (panel.auto && !hotseat && deadTimer > 0.9) launch();
    }
  }

  // ---------- controls ----------
  function switchSide(side, animate) {
    if (side === pcam.side) return;
    pcam.setSide(side, animate);
    gs.setOwnSide(side);
    input.setTarget(targets[side].x, targets[side].y);
    input.angle = targets[side].angle;
  }
  window.addEventListener('keydown', (e) => {
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') && e.target.type !== 'range') return;
    if (e.ctrlKey || e.metaKey) return; // never steal browser shortcuts
    switch (e.code) {
      case 'KeyC': switchSide(other(pcam.side), true); break;
      case 'Digit1': switchSide('A', false); break;
      case 'Digit2': switchSide('B', false); break;
      case 'KeyP': paused = !paused; break;
      case 'KeyL': launch(); break;
      case 'KeyT': panel.slow = !panel.slow; break;
      case 'KeyM': app.settings.set('marker', !assistMarker); break;
      case 'KeyG': panel.toggle(); break; // also works in Easy mode
      case 'KeyH': hud.toggleHelp(); break;
      case 'KeyK':
        hotseat = !hotseat;
        panel.log(hotseat ? 'Hot-seat ON: the view jumps to whoever must hit next. Press L to start a rally.' : 'Hot-seat OFF', 'info');
        break;
      default: break;
    }
  });
  window.addEventListener('resize', () => gs.resize());

  function spinText(b) {
    const h = Math.hypot(b.v.x, b.v.z) || 1;
    const top = ((b.spin.x * b.v.z) / h - (b.spin.z * b.v.x) / h) * RPM;
    return `${Math.abs(top).toFixed(0)} rpm ${top >= 0 ? 'top' : 'back'}`;
  }

  // ---------- loop ----------
  let last = performance.now();
  let fpsAcc = 0; let fpsFrames = 0; let fps = 0;
  const lerpP = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t });
  function frame(now) {
    const realDt = Math.min(0.1, (now - last) / 1000);
    last = now;

    // Local input -> my paddle target (world space, via my camera).
    const own = pcam.side;
    const s = input.sample(realDt);
    targets[own].x = s.x; targets[own].y = s.y; targets[own].angle = s.angle;
    rawInput.x = s.x; rawInput.y = s.y;
    if (s.swing) pendingSwing = s.swingType;
    paddles.A.assist = paddles.B.assist = easyOn ? GUIDED : panel.returnAssist ? 1 : 0;

    const simDt = paused ? 0 : realDt * (panel.slow ? 0.25 : 1);
    const alpha = stepper(simDt, tick);

    landingTimer -= realDt;
    if (landingTimer <= 0) {
      landingTimer = 0.1;
      const incoming = Math.sign(ball.v.z) === SIDE_SIGN[pcam.side] && !isDead(ball);
      landing = assistMarker && incoming ? predictLanding(ball, pcam.side) : null;
    }

    const rp = lerpP(prevBallP, ball.p, alpha);
    pcam.update(realDt, paddles[own].base.x);
    for (const side of ['A', 'B']) {
      const pad = paddles[side];
      gs.setPaddle(side, lerpP(pad.prevP, pad.p, alpha), pad.angle, pad.yaw, padScale(pad));
    }
    gs.updateFigures(realDt);
    if (!paused) gs.setBall(rp, true);
    gs.setBounceMarker(assistMarker ? landing : null);
    gs.render();

    const sp = Math.hypot(ball.v.x, ball.v.y, ball.v.z);
    const st = stats[own];
    panel.setReadout(
      `ball        ${(sp * 3.6).toFixed(0)} km/h, ${spinText(ball)}\n`
      + `your face   ${(input.angle * 57.3).toFixed(0)}° ${input.angle >= 0 ? 'open' : 'closed'}\n`
      + `stroke      ${STROKE_NAMES[input.swingType]}\n`
      + `${own} returns  ${st.in}/${st.hits} in`,
    );

    fpsAcc += realDt; fpsFrames++;
    if (fpsAcc > 0.5) { fps = Math.round(fpsFrames / fpsAcc); fpsAcc = 0; fpsFrames = 0; }
    hud.setDebug(`you: Player ${own}${pcam.isTransitioning ? ' (switching…)' : ''}${hotseat ? ' · HOT-SEAT' : ''}\nfps: ${fps}${easyOn ? '\neasy mode: move near the ball, it hits by itself' : `\nmouse: ${input.locked ? 'captured' : 'click table to capture'}`}${panel.slow ? '\nSLOW-MO 0.25×' : ''}${paused ? '\nPAUSED' : ''}`);
    rafId = requestAnimationFrame(frame);
  }
  let rafId = requestAnimationFrame(frame);
  launch();

  // Debug hooks for automated checks.
  window.__tt = {
    gs, pcam, paddles, panel, input, targets, stats,
    get ball() { return ball; },
    launch, switchSide,
    pause: (v = true) => { paused = v; },
    swing: (type = 'normal') => { pendingSwing = type; },
    stop: () => { cancelAnimationFrame(rafId); input.dispose(); },
  };
}

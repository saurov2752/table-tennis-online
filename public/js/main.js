// Entry point: screen flow (landing -> lobby -> ready -> match), room create/join and socket
// wiring. Other modes:
//   /?mode=hotseat   full match on one device (view jumps to whoever must act)
//   /?mode=practice  hitting practice with the ball feeder
import { io } from '/socket.io/socket.io.esm.min.js';
import { GameScene } from './scene.js';
import { PlayerCamera } from './camera.js';
import { Hud } from './hud.js';
import { InputController } from './input.js';
import { OnlineMatch } from './online.js';
import { Sound } from './sound.js';
import { SettingsPanel } from './settings.js';

function webglAvailable() {
  try {
    const c = document.createElement('canvas');
    return !!(window.WebGLRenderingContext && (c.getContext('webgl2') || c.getContext('webgl')));
  } catch { return false; }
}

const params = new URLSearchParams(location.search);

// Mobile: no pinch zoom, double-tap zoom, long-press menus or page scrolling during play.
{
  const formEl = (t) => t && t.closest && t.closest('input, textarea, select');
  document.addEventListener('gesturestart', (e) => e.preventDefault());
  document.addEventListener('dblclick', (e) => e.preventDefault());
  document.addEventListener('contextmenu', (e) => { if (!formEl(e.target)) e.preventDefault(); });
  document.addEventListener('touchmove', (e) => {
    if (e.touches.length > 1 || (e.scale && e.scale !== 1)) e.preventDefault();
  }, { passive: false });
}
const mode = params.get('mode');

if (!webglAvailable()) {
  Hud.fatal('This game needs WebGL, which is not available in this browser or device. Try an up-to-date Chrome, Firefox, Safari or Edge, and check that hardware acceleration is enabled.');
} else {
  // One renderer for the whole session (WebGL contexts are a limited resource).
  const gs = new GameScene(document.getElementById('game'));
  window.addEventListener('resize', () => gs.resize());
  // Shared by every mode: sound and the settings panel.
  const sound = new Sound();
  sound.listener = gs.camera.position;
  const appliers = new Set();
  const settings = new SettingsPanel((st) => {
    sound.setEnabled(st.sound);
    sound.setVolume(st.volume);
    appliers.forEach((f) => f(st));
  });
  const app = {
    sound, settings,
    /** Registers f(settings), called now and on every change. */
    onSettings(f) { appliers.add(f); f(settings.s); },
  };
  if (mode === 'practice') import('./practice.js').then((m) => m.startPractice(gs, app));
  else if (mode === 'hotseat' || mode === 'cpu') import('./hotseat.js').then((m) => m.startHotseat(gs, app));
  else startOnline(gs, app);
}

// ---------------------------------------------------------------------------------------
function startOnline(gs, app) {
  const $ = (id) => document.getElementById(id);
  const screens = ['scrConnecting', 'scrLanding', 'scrLobby', 'scrReady'];
  const show = (id) => screens.forEach((s) => $(s).classList.toggle('hidden', s !== id));
  const hud = new Hud();
  const pcam = new PlayerCamera(gs.camera);
  const swingBtn = $('swingBtn');
  const input = new InputController(gs.renderer.domElement, pcam, { swingButton: swingBtn });
  input.enabled = false;
  let match = null;
  app.onSettings((st) => {
    input.sensitivity = st.sensitivity;
    input.touchSensitivity = 1.6 * st.sensitivity;
    input.useLock = !st.easy;
    input.mouseFlick = st.easy;
    if (st.easy && document.pointerLockElement) document.exitPointerLock();
    hud.setEasy(st.easy);
    pcam.heightOffset = st.cameraHeight;
  });
  let session = null; // { roomCode, playerIndex, token }

  // Idle backdrop: render the table slowly while menus are up.
  let idleRaf = 0;
  const idle = (t) => {
    if (match) return;
    pcam.update(1 / 60, Math.sin(t / 2500) * 0.6);
    gs.setBall({ x: 0, y: 1.0, z: 0.3 }, false);
    gs.render();
    idleRaf = requestAnimationFrame(idle);
  };
  idleRaf = requestAnimationFrame(idle);

  // ---------- socket + connection screen ----------
  const socket = io({ transports: ['websocket', 'polling'], reconnectionDelayMax: 4000 });
  let everConnected = false;
  show('scrConnecting');
  const slowTimer = setTimeout(() => {
    if (!socket.connected) {
      document.querySelector('#scrConnecting .conn-sub').textContent = 'The free server may be waking up. This can take up to a minute; it keeps trying.';
      $('retryBtn').classList.remove('hidden');
    }
  }, 4000);
  $('retryBtn').addEventListener('click', () => { socket.disconnect(); socket.connect(); });

  socket.on('connect', () => {
    clearTimeout(slowTimer);
    if (everConnected && session) {
      // Network blip: the socket came back with a new id, so reclaim our slot.
      socket.emit('joinRoom', { roomCode: session.roomCode, name: name(), token: session.token }, (res) => {
        if (res && res.ok) return; // the server re-sends matchStart / roomState
        if (match) {
          hud.showMatchOver({ title: 'Match ended', score: '', games: [], status: 'The room closed while you were away.', onMenu: () => backToMenu(true) });
        } else {
          backToMenu(true);
          setError('The room closed while you were away.');
        }
      });
    }
    if (!everConnected) {
      everConnected = true;
      show('scrLanding');
      const code = (params.get('room') || '').toUpperCase();
      if (code) { $('codeInput').value = code; join(code); }
    }
  });

  // ---------- landing ----------
  try { $('nameInput').value = localStorage.getItem('tt_name') || ''; } catch { /* ignore */ }
  const name = () => {
    const n = $('nameInput').value.trim();
    try { localStorage.setItem('tt_name', n); } catch { /* ignore */ }
    return n;
  };
  const setError = (msg) => { $('landingError').textContent = msg || ''; };

  $('createBtn').addEventListener('click', () => {
    setError('');
    socket.emit('createRoom', { name: name() }, (res) => {
      session = res;
      saveSession();
      showLobby(res.roomCode);
    });
  });
  $('codeInput').addEventListener('input', (e) => { e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''); });
  $('codeInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('joinBtn').click(); });
  $('joinBtn').addEventListener('click', () => {
    const code = $('codeInput').value.trim().toUpperCase();
    if (code.length < 4) { setError('Enter the 4–6 character room code.'); return; }
    join(code);
  });

  function join(code) {
    setError('');
    let token;
    try { const saved = JSON.parse(sessionStorage.getItem('tt_session') || 'null'); if (saved && saved.roomCode === code) token = saved.token; } catch { /* ignore */ }
    socket.emit('joinRoom', { roomCode: code, name: name(), token }, (res) => {
      if (!res.ok) { setError(res.error || 'Could not join.'); show('scrLanding'); return; }
      session = { roomCode: res.roomCode, playerIndex: res.playerIndex, token: res.token || token };
      saveSession();
      history.replaceState(null, '', `/?room=${res.roomCode}`);
    });
  }

  function saveSession() {
    try { sessionStorage.setItem('tt_session', JSON.stringify(session)); } catch { /* ignore */ }
  }

  // ---------- lobby ----------
  function showLobby(code) {
    const url = `${location.origin}/?room=${code}`;
    $('lobbyCode').textContent = code;
    $('lobbyUrl').value = url;
    $('copyBtn').textContent = 'Copy link';
    history.replaceState(null, '', `/?room=${code}`);
    show('scrLobby');
  }
  $('copyBtn').addEventListener('click', async () => {
    const url = $('lobbyUrl').value;
    let ok = false;
    try { await navigator.clipboard.writeText(url); ok = true; } catch { /* fallback below */ }
    if (!ok) {
      const el = $('lobbyUrl');
      el.focus(); el.select();
      try { ok = document.execCommand('copy'); } catch { ok = false; }
    }
    $('copyBtn').textContent = ok ? 'Copied!' : 'Select & copy';
  });
  $('lobbyBackBtn').addEventListener('click', () => backToMenu());

  // ---------- room flow ----------
  socket.on('roomState', (r) => {
    if (match) return;
    if (r.status === 'waiting' && session) showLobby(session.roomCode);
    else if (r.status === 'ready') {
      $('readyP0').textContent = r.players[0] ? r.players[0].name : '';
      $('readyP1').textContent = r.players[1] ? r.players[1].name : '';
      show('scrReady');
    }
  });

  socket.on('matchStart', (m) => {
    if (match) return; // rematch / resume is handled inside the match
    cancelAnimationFrame(idleRaf);
    screens.forEach((s) => $(s).classList.add('hidden'));
    if (matchMedia('(pointer: coarse)').matches) swingBtn.classList.remove('hidden');
    match = new OnlineMatch({
      socket, gs, pcam, hud, input, app, playerIndex: m.playerIndex, names: m.names, youAre: m.youAre,
      resumed: !!m.resumed, status: m.status, games: m.games,
      onExit: () => backToMenu(true),
    });
    window.__tt = { match, socket, gs, pcam, input };
  });

  socket.on('error', (e) => setError(e && e.message));

  function backToMenu(alreadyLeft = false) {
    if (!alreadyLeft) socket.emit('leaveRoom', {});
    if (match) { match.dispose(); match = null; }
    session = null;
    try { sessionStorage.removeItem('tt_session'); } catch { /* ignore */ }
    history.replaceState(null, '', '/');
    swingBtn.classList.add('hidden');
    show('scrLanding');
    idleRaf = requestAnimationFrame(idle);
  }

  window.__tt = { socket, gs, pcam, input };
}

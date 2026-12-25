// DOM overlay over the canvas: scoreboard, serving indicator, banners, countdown, prompts,
// controls overlay and match-over screen.

const el = (tag, cls, parent, html = '') => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html) e.innerHTML = html;
  if (parent) parent.appendChild(e);
  return e;
};
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export class Hud {
  constructor() {
    this.root = document.getElementById('hud');
    this.debugEl = document.getElementById('debug');
    this.helpEl = document.getElementById('help');

    this.board = el('div', 'scoreboard hidden', this.root);
    this.rows = [0, 1].map(() => {
      const row = el('div', 'sb-row', this.board);
      return {
        row,
        serve: el('span', 'sb-serve', row),
        name: el('span', 'sb-name', row),
        games: el('span', 'sb-games', row),
        score: el('span', 'sb-score', row),
      };
    });
    this.gameLabel = el('div', 'sb-game', this.board);

    this.banner = el('div', 'banner hidden', this.root);
    this.bannerTitle = el('div', 'banner-title', this.banner);
    this.bannerSub = el('div', 'banner-sub', this.banner);
    this.countdown = el('div', 'countdown hidden', this.root);
    this.prompt = el('div', 'prompt hidden', this.root);
    this.pausedEl = el('div', 'banner paused hidden', this.root, '<div class="banner-title">Paused</div><div class="banner-sub">Press P to resume</div>');

    this.controls = el('div', 'overlay controls hidden', document.body, `
      <div class="card">
        <h2>How to play</h2>
        <div class="easy-only">
          <ol class="steps">
            <li>Move your mouse (or finger) <b>left and right</b>. The bat's height is set for you.</li>
            <li>Get your (big) bat <b>in line with the ball</b> and it hits by itself, no click needed. Flick the mouse <b>up quickly</b> as it arrives to hit harder.</li>
            <li><b>Aim:</b> take the ball on the <b>left part</b> of your bat to send it left, the <b>right part</b> to send it right, the middle for straight. Move the mouse <b>sideways while hitting</b> to curve it.</li>
            <li>To <b>serve</b>: click, tap or press <b>Space</b> once.</li>
          </ol>
          <p class="tip">The ball must bounce once on your side before you hit it. The ring on the table shows where it will land. Each point starts slow and gets faster as the rally goes on.
          Want full control? Turn off <b>Easy mode</b> in settings (⚙).</p>
        </div>
        <div class="cols pro-only">
          <div><h3>Mouse + keyboard</h3><ul>
            <li><b>Click</b> the table to capture the mouse, then <b>move</b> your paddle</li>
            <li><b>Click</b> or <b>Space</b> to swing</li>
            <li>Hold <b>Shift</b> for slice, <b>Ctrl</b> for topspin</li>
            <li><b>W/S</b> or <b>scroll</b>: open / close the paddle face</li>
            <li>Serving: <b>Space</b> to toss, <b>Space</b> again to strike</li>
            <li><b>P</b> pause · <b>Esc</b> release the mouse</li></ul></div>
          <div><h3>Touch</h3><ul>
            <li><b>Drag</b> anywhere to move the paddle</li>
            <li><b>Flick up</b> or press <b>SWING</b> to hit (flick down: slice)</li>
            <li>Serving: <b>tap</b> to toss, <b>tap</b> again to strike</li></ul></div>
        </div>
        <p class="tip pro-only">Get your paddle where the ball will be (the faint ring shows where it lands), then swing as it arrives.</p>
        <button class="btn primary" data-act="ok">Let's play</button>
      </div>`);
    this.controls.querySelector('[data-act=ok]').addEventListener('click', () => this.hideControls());

    this.matchOverEl = el('div', 'overlay hidden', document.body, `
      <div class="card center">
        <h2 class="mo-title"></h2>
        <div class="mo-score"></div>
        <div class="mo-games"></div>
        <div class="mo-status"></div>
        <div class="btns"><button class="btn primary" data-act="rematch">Rematch</button>
        <button class="btn" data-act="menu">Back to menu</button></div>
      </div>`);
    this.latencyEl = el('div', 'latency hidden', this.root);
    this._bannerTimer = null;
  }

  /** Round-trip time badge; red with a warning above 150 ms. null hides it. */
  setLatency(ms) {
    if (ms == null) { this.latencyEl.classList.add('hidden'); return; }
    const bad = ms > 150;
    this.latencyEl.textContent = bad ? `⚠ ${Math.round(ms)} ms · laggy connection` : `${Math.round(ms)} ms`;
    this.latencyEl.classList.toggle('bad', bad);
    this.latencyEl.classList.remove('hidden');
  }

  setDebug(text) { if (this.debugEl) this.debugEl.textContent = text; }
  toggleHelp() { if (this.helpEl) this.helpEl.classList.toggle('hidden'); }

  /** s: { names:[..], games:[..], scores:[..], server, gameNumber, highlight } */
  setScore(s) {
    this.board.classList.remove('hidden');
    this.rows.forEach((r, i) => {
      r.serve.classList.toggle('on', s.server === i);
      r.name.textContent = s.names[i];
      r.games.textContent = s.games[i];
      r.score.textContent = s.scores[i];
      r.row.classList.toggle('me', s.highlight === i);
    });
    this.gameLabel.textContent = `Game ${s.gameNumber}`;
  }

  showBanner(title, sub = '', ms = 2000) {
    this.bannerTitle.textContent = title;
    this.bannerSub.textContent = sub;
    this.banner.classList.remove('hidden');
    clearTimeout(this._bannerTimer);
    if (ms > 0) this._bannerTimer = setTimeout(() => this.banner.classList.add('hidden'), ms);
  }
  hideBanner() { this.banner.classList.add('hidden'); }

  setCountdown(n) {
    if (n == null) { this.countdown.classList.add('hidden'); return; }
    this.countdown.textContent = n;
    this.countdown.classList.remove('hidden');
  }
  setPrompt(text) {
    if (!text) { this.prompt.classList.add('hidden'); return; }
    this.prompt.textContent = text;
    this.prompt.classList.remove('hidden');
  }
  /** Easy mode changes the how-to-play text. */
  setEasy(v) {
    this.easy = !!v;
    this.controls.classList.toggle('easy', this.easy);
    document.body.classList.toggle('easy-mode', this.easy);
  }
  setPaused(v) { this.pausedEl.classList.toggle('hidden', !v); }

  get controlsOpen() { return !this.controls.classList.contains('hidden'); }
  showControls() {
    if (document.pointerLockElement) document.exitPointerLock();
    this.controls.classList.remove('hidden');
  }
  hideControls() {
    this.controls.classList.add('hidden');
    try { localStorage.setItem('tt_controls_seen5', '1'); } catch { /* private mode */ }
  }
  showControlsOnce() {
    let seen = false;
    try { seen = localStorage.getItem('tt_controls_seen5') === '1'; } catch { /* ignore */ }
    if (!seen) this.showControls();
  }

  /** { title, score, games, status, onRematch, onMenu } */
  showMatchOver(o) {
    // Free the mouse so the buttons can be clicked.
    if (document.pointerLockElement) document.exitPointerLock();
    const m = this.matchOverEl;
    m.querySelector('.mo-title').textContent = o.title;
    m.querySelector('.mo-score').textContent = o.score || '';
    m.querySelector('.mo-games').innerHTML = (o.games || []).map((g) => `<span>${esc(g)}</span>`).join('');
    m.querySelector('.mo-status').textContent = o.status || '';
    const rb = m.querySelector('[data-act=rematch]');
    rb.onclick = o.onRematch || null;
    rb.classList.toggle('hidden', !o.onRematch);
    m.querySelector('[data-act=menu]').onclick = o.onMenu || null;
    m.classList.remove('hidden');
  }
  get matchOverOpen() { return !this.matchOverEl.classList.contains('hidden'); }
  setRematchEnabled(v) { this.matchOverEl.querySelector('[data-act=rematch]').disabled = !v; }
  setMatchOverStatus(text) { this.matchOverEl.querySelector('.mo-status').textContent = text; }
  hideMatchOver() { this.matchOverEl.classList.add('hidden'); }

  static fatal(message) {
    const f = document.getElementById('fatal');
    f.textContent = message;
    f.classList.remove('hidden');
  }
}

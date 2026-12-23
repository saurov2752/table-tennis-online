// Player settings, saved in localStorage, with a small panel (gear button, or O key).
//   easy         easy mode: paddle pulled to the ball, automatic swing, one-press serve
//   marker       bounce marker for the incoming ball
//   assist       return assist: nudges your returns toward the table
//   sensitivity  mouse / touch sensitivity
//   sound, volume
//   cameraHeight camera height offset in metres
const KEY = 'tt_settings';
const DEFAULTS = Object.freeze({ easy: true, marker: true, assist: true, sensitivity: 1, sound: true, volume: 0.8, cameraHeight: 0 });

export function loadSettings() {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch { return { ...DEFAULTS }; }
}

export class SettingsPanel {
  /** onChange(settings) is called on load and after every change. */
  constructor(onChange) {
    this.onChange = onChange;
    this.s = loadSettings();
    this.btn = document.createElement('button');
    this.btn.className = 'gear';
    this.btn.title = 'Settings (O)';
    this.btn.setAttribute('aria-label', 'Settings');
    this.btn.textContent = '⚙';
    document.body.appendChild(this.btn);

    this.el = document.createElement('div');
    this.el.className = 'overlay settings hidden';
    this.el.innerHTML = `
      <div class="card">
        <h2>Settings</h2>
        <label class="row"><input type="checkbox" data-k="easy"><span>Easy mode<small>Move the bat left-right only; it hits when in line with the ball. Turn off for full control.</small></span></label>
        <label class="row"><input type="checkbox" data-k="marker"><span>Bounce marker<small>Shows where the incoming ball will land</small></span></label>
        <label class="row"><input type="checkbox" data-k="assist"><span>Return assist<small>Helps your returns land on the table (your hits only)</small></span></label>
        <label class="row"><input type="checkbox" data-k="sound"><span>Sound</span></label>
        <label class="row slider"><span>Volume</span><input type="range" min="0" max="1" step="0.05" data-k="volume"><output data-o="volume"></output></label>
        <label class="row slider"><span>Sensitivity</span><input type="range" min="0.4" max="2.5" step="0.05" data-k="sensitivity"><output data-o="sensitivity"></output></label>
        <label class="row slider"><span>Camera height</span><input type="range" min="-0.3" max="0.45" step="0.05" data-k="cameraHeight"><output data-o="cameraHeight"></output></label>
        <div class="btns"><button class="btn" data-act="reset">Defaults</button><button class="btn primary" data-act="close">Done</button></div>
      </div>`;
    document.body.appendChild(this.el);

    this._ac = new AbortController();
    const opt = { signal: this._ac.signal };
    this.btn.addEventListener('click', (e) => { e.stopPropagation(); this.toggle(); }, opt);
    this.el.addEventListener('click', (e) => { if (e.target === this.el) this.close(); }, opt);
    this.el.querySelector('[data-act=close]').addEventListener('click', () => this.close(), opt);
    this.el.querySelector('[data-act=reset]').addEventListener('click', () => { this.s = { ...DEFAULTS }; this.sync(); this.save(); }, opt);
    this.el.querySelectorAll('[data-k]').forEach((inp) => {
      inp.addEventListener('input', () => {
        this.s[inp.dataset.k] = inp.type === 'checkbox' ? inp.checked : Number(inp.value);
        this.sync();
        this.save();
      }, opt);
    });
    window.addEventListener('keydown', (e) => {
      if (e.target instanceof HTMLInputElement && e.target.type === 'text') return;
      if (e.code === 'KeyO') this.toggle();
      else if (e.code === 'Escape' && this.isOpen) this.close();
    }, opt);
    this.sync();
    this.onChange(this.s);
  }

  get isOpen() { return !this.el.classList.contains('hidden'); }
  open() {
    if (document.pointerLockElement) document.exitPointerLock();
    this.el.classList.remove('hidden');
  }
  close() { this.el.classList.add('hidden'); }
  toggle() { if (this.isOpen) this.close(); else this.open(); }

  /** Change one setting from code (e.g. the M key toggles the marker). */
  set(k, v) { this.s[k] = v; this.sync(); this.save(); }

  sync() {
    this.el.querySelectorAll('[data-k]').forEach((inp) => {
      const v = this.s[inp.dataset.k];
      if (inp.type === 'checkbox') inp.checked = !!v; else inp.value = v;
    });
    this.el.querySelector('[data-o=volume]').textContent = `${Math.round(this.s.volume * 100)}%`;
    this.el.querySelector('[data-o=sensitivity]').textContent = `${this.s.sensitivity.toFixed(2)}×`;
    const h = this.s.cameraHeight;
    this.el.querySelector('[data-o=cameraHeight]').textContent = `${h > 0 ? '+' : ''}${Math.round(h * 100)} cm`;
    this.el.querySelector('[data-k=volume]').disabled = !this.s.sound;
  }

  save() {
    try { localStorage.setItem(KEY, JSON.stringify(this.s)); } catch { /* private mode */ }
    this.onChange(this.s);
  }

  dispose() { this._ac.abort(); this.btn.remove(); this.el.remove(); }
}

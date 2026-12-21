// Test-shot panel for practice mode: presets, sliders, readout and a simple referee log.
// Development tool only; matches use the rules engine in shared/physics.js.
import { TABLE } from '/shared/constants.js';

const RPM = 60 / (2 * Math.PI);

export const PRESETS = {
  'Flat drive': { speed: 10, elevation: 6, aimX: 0.2, topspin: 0, sidespin: 0, height: 1.0, x: 0.1 },
  'Topspin loop': { speed: 12, elevation: 12, aimX: -0.3, topspin: 550, sidespin: 0, height: 0.95, x: 0.2 },
  'Backspin push': { speed: 5, elevation: 22, aimX: 0.1, topspin: -250, sidespin: 0, height: 0.86, x: 0 },
  'Lob': { speed: 6.5, elevation: 32, aimX: 0, topspin: 250, sidespin: 0, height: 1.0, x: 0 },
  'Sidespin curve': { speed: 9, elevation: 9, aimX: -0.3, topspin: 100, sidespin: 400, height: 0.98, x: 0.3 },
  'Net cord': { speed: 10, elevation: 3.9, aimX: 0, topspin: 100, sidespin: 0, height: 1.0, x: 0 },
  'Into the net': { speed: 10, elevation: 0.5, aimX: 0, topspin: 0, sidespin: 0, height: 1.0, x: 0 },
  'Long (out)': { speed: 18, elevation: 8, aimX: 0, topspin: 0, sidespin: 0, height: 1.0, x: 0 },
  'Wide (out)': { speed: 9, elevation: 8, aimX: 1.6, topspin: 0, sidespin: 0, height: 1.0, x: 0 },
};

const SLIDERS = [
  ['speed', 'Speed', 2, 30, 0.5, (v) => `${(v * 3.6).toFixed(0)} km/h`],
  ['elevation', 'Elevation', -10, 45, 0.5, (v) => `${v.toFixed(1)}°`],
  ['aimX', 'Aim X', -1.8, 1.8, 0.05, (v) => `${v.toFixed(2)} m`],
  ['topspin', 'Top/back', -900, 900, 10, (v) => `${(v * RPM).toFixed(0)} rpm`],
  ['sidespin', 'Sidespin', -600, 600, 10, (v) => `${(v * RPM).toFixed(0)} rpm`],
  ['height', 'Contact ht', TABLE.HEIGHT + 0.02, 1.6, 0.01, (v) => `${v.toFixed(2)} m`],
  ['x', 'Contact X', -0.7, 0.7, 0.05, (v) => `${v.toFixed(2)} m`],
];

export class ShotPanel {
  constructor({ onLaunch }) {
    this.params = { ...PRESETS['Topspin loop'] };
    this.el = document.getElementById('shotPanel');
    this.logEl = document.getElementById('eventLog');
    this.readoutEl = document.getElementById('readout');
    this.fromSel = document.getElementById('fromSel');
    this.autoChk = document.getElementById('autoChk');
    this.slowChk = document.getElementById('slowChk');
    this.randomChk = document.getElementById('randomChk');
    this.assistChk = document.getElementById('assistChk');
    this.inputs = {};

    const presetsEl = document.getElementById('presets');
    Object.keys(PRESETS).forEach((name) => {
      const b = document.createElement('button');
      b.textContent = name;
      b.addEventListener('click', () => {
        this.params = { ...PRESETS[name] };
        this._sync();
        presetsEl.querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
        onLaunch();
      });
      presetsEl.appendChild(b);
    });

    const slidersEl = document.getElementById('sliders');
    SLIDERS.forEach(([key, label, min, max, step, fmt]) => {
      const row = document.createElement('div');
      row.className = 'row';
      row.innerHTML = `<label>${label}</label><input type="range" min="${min}" max="${max}" step="${step}"><span class="val"></span>`;
      const input = row.querySelector('input');
      const val = row.querySelector('.val');
      input.addEventListener('input', () => { this.params[key] = parseFloat(input.value); val.textContent = fmt(this.params[key]); });
      this.inputs[key] = { input, val, fmt };
      slidersEl.appendChild(row);
    });
    document.getElementById('launchBtn').addEventListener('click', onLaunch);
    // Keep keyboard shortcuts working after clicking controls.
    this.el.addEventListener('pointerup', () => { if (document.activeElement && document.activeElement.tagName !== 'SELECT') document.activeElement.blur(); });
    this._sync();
  }

  _sync() {
    Object.entries(this.inputs).forEach(([k, { input, val, fmt }]) => {
      input.value = this.params[k];
      val.textContent = fmt(this.params[k]);
    });
  }

  get launchFromOpponent() { return this.fromSel.value === 'opp'; }
  get auto() { return this.autoChk.checked; }
  set auto(v) { this.autoChk.checked = v; }
  get slow() { return this.slowChk.checked; }
  get random() { return !!(this.randomChk && this.randomChk.checked); }
  get returnAssist() { return !this.assistChk || this.assistChk.checked; }
  set slow(v) { this.slowChk.checked = v; }
  toggle() { this.el.classList.toggle('hidden'); }

  clearLog() { this.logEl.innerHTML = ''; }
  log(text, cls = 'info') {
    const li = document.createElement('li');
    li.textContent = text;
    li.className = cls;
    this.logEl.appendChild(li);
    while (this.logEl.children.length > 12) this.logEl.removeChild(this.logEl.firstChild);
  }
  setReadout(text) { this.readoutEl.textContent = text; }
}

/**
 * Minimal referee for a single test shot from `hitter` to the other side. Not the real rules
 * engine; it just labels what happened so the physics can be eyeballed.
 */
export class ShotReferee {
  constructor(hitter) {
    this.hitter = hitter;
    this.receiver = hitter === 'A' ? 'B' : 'A';
    this.verdict = null;
    this.touchedNet = false;
    this.receiverBounces = 0;
  }

  /** Returns [text, cls] for the log, or null. */
  handle(e, t) {
    const ts = `${t.toFixed(2)}s`;
    switch (e.type) {
      case 'crossNet':
        return [`${ts} crossed the net ${((e.p.y - TABLE.HEIGHT) * 100).toFixed(1)} cm above the table`, 'info'];
      case 'net':
        this.touchedNet = true;
        return [`${ts} touched the net (${e.speed.toFixed(1)} m/s)`, 'info'];
      case 'table': {
        const edge = Math.abs(Math.abs(e.p.x) - 0.7625) < 0.02 || Math.abs(Math.abs(e.p.z) - 1.37) < 0.02;
        if (e.side === this.receiver) {
          this.receiverBounces++;
          if (this.receiverBounces === 1 && !this.verdict) {
            this.verdict = 'in';
            return [`${ts} IN: bounced on ${this.receiver}'s half${edge ? ' (edge ball)' : ''}${this.touchedNet ? ' after touching the net' : ''}`, 'good'];
          }
          return [`${ts} bounced again on ${this.receiver}'s half (double bounce)`, 'info'];
        }
        if (!this.verdict) {
          this.verdict = 'own';
          return [`${ts} bounced on the hitter's own half${this.touchedNet ? ' (into the net)' : ''}`, 'bad'];
        }
        return [`${ts} bounced on ${e.side}'s half`, 'info'];
      }
      case 'tableSide':
        if (!this.verdict) { this.verdict = 'out'; return [`${ts} OUT: hit the side of the table`, 'bad']; }
        return [`${ts} hit the side of the table`, 'info'];
      case 'floor':
        if (!this.verdict) { this.verdict = 'out'; return [`${ts} OUT: hit the floor without touching the table`, 'bad']; }
        return [`${ts} hit the floor`, 'info'];
      default:
        return null;
    }
  }
}

export { RPM };

/** A random rally-like feed (mix of drives, loops, pushes) in the hitter's frame. */
export function randomFeed() {
  const r = (a, b) => a + Math.random() * (b - a);
  const kind = Math.random();
  if (kind < 0.4) return { speed: r(8, 11), elevation: r(5, 9), aimX: r(-0.5, 0.5), topspin: r(100, 350), sidespin: 0, height: r(0.95, 1.05), x: r(-0.3, 0.3) };
  if (kind < 0.7) return { speed: r(10, 13), elevation: r(9, 13), aimX: r(-0.5, 0.5), topspin: r(400, 650), sidespin: r(-100, 100), height: r(0.9, 1.0), x: r(-0.3, 0.3) };
  return { speed: r(5.5, 6.5), elevation: r(15, 22), aimX: r(-0.4, 0.4), topspin: r(-300, -150), sidespin: 0, height: r(0.84, 0.9), x: r(-0.2, 0.2) };
}

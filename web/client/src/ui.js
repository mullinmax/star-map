// DOM overlay: search, dock, panels (cards on desktop, bottom sheets on a phone),
// object card, status chip, labels and the status line.

import { starDetails, variableLabel } from './stardetails.js';
import * as THREE from 'three';
import { icon, mountIcons } from './icons.js';
import { formatShare } from './coverage.js';

const PC_PER_AU = 4.84813681109536e-6;
const LY_PER_PC = 3.261563777;

export function formatDistance(pc) {
  if (!Number.isFinite(pc)) return '?';
  // Three significant figures, written out in full ("1,980 ly", not "1.98e+3 ly").
  const fmt = (v) => Number(v.toPrecision(3)).toLocaleString('en-US');
  if (pc < 0.05) {
    const au = pc / PC_PER_AU;
    return au < 0.01 ? `${fmt(au * 149597870.7)} km` : `${fmt(au)} AU`;
  }
  if (pc < 1000) return `${fmt(pc * LY_PER_PC)} ly`;
  if (pc < 1e6) return `${fmt(pc / 1e3)} kpc`;
  if (pc < 1e9) return `${fmt(pc / 1e6)} Mpc`;
  return `${fmt(pc / 1e9)} Gpc`;
}

const SCALE_UNITS = [
  ['km', 1 / 3.0856775814913673e13],
  ['AU', PC_PER_AU],
  ['ly', 1 / LY_PER_PC],
  ['kpc', 1e3],
  ['Mpc', 1e6],
  ['Gpc', 1e9],
];

// Pick a round length (1, 2 or 5 x 10^n in a sensible unit) close to `targetPc`.
export function niceLength(targetPc) {
  let unit = SCALE_UNITS[0];
  for (const u of SCALE_UNITS) if (targetPc >= u[1] * 0.5) unit = u;
  const v = targetPc / unit[1];
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  const m = v / p;
  const nice = (m >= 5 ? 5 : m >= 2 ? 2 : 1) * p;
  return { pc: nice * unit[1], label: `${Number(nice.toPrecision(3)).toLocaleString()} ${unit[0]}` };
}

// Angles: degrees, then arc minutes and arc seconds, as on a star chart.
export function formatAngle(deg) {
  const fmt = (v) => Number(v.toPrecision(2)).toLocaleString('en-US');
  if (deg >= 1) return `${fmt(deg)}°`;
  if (deg >= 1 / 60) return `${fmt(deg * 60)}′`;
  return `${fmt(deg * 3600)}″`;
}

// A round angle (1, 2, 5, 10, 15, 30 in degrees, arc minutes or arc seconds) close to `targetDeg`.
export function niceAngle(targetDeg) {
  const [unit, sym] = targetDeg >= 1 ? [1, '°'] : targetDeg >= 1 / 60 ? [1 / 60, '′'] : [1 / 3600, '″'];
  const v = targetDeg / unit;
  let nice = 1;
  for (const s of [1, 2, 5, 10, 15, 30, 45, 90]) if (s <= v) nice = s;
  if (v < 1) nice = Number(v.toPrecision(1));
  return { deg: nice * unit, label: `${nice}${sym}` };
}

export function formatBytes(b) {
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1073741824) return `${(b / 1048576).toFixed(1)} MB`;
  return `${(b / 1073741824).toFixed(2)} GB`;
}

const $ = (id) => document.getElementById(id);
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// ---------------------------------------------------------------- layout
// Must stay the same as the sheet media query in style.css.
const MQ_SHEET = '(max-width: 720px) and (orientation: portrait), (max-width: 720px) and (min-height: 521px)';
const mqSheet = matchMedia(MQ_SHEET);
const mqShort = matchMedia('(max-height: 520px)');
export const isSheetMode = () => mqSheet.matches;

// A panel: a card beside the dock in the side layout, a bottom sheet with peek and
// full snap points on a phone.  `--ty` is how far the sheet is pushed down.
class Sheet {
  constructor(name, el, opts = {}) {
    this.name = name;
    this.el = el;
    this.opts = opts; // { toggle, onClose, initial }
    this.state = 'closed';
    this.peekPx = 0;
    this.canPeek = false;
    el.addEventListener('click', (e) => {
      if (e.target.closest('[data-close]')) this.close();
      else if (e.target.closest('.sheet-grab')) this.snap(this.state === 'peek' ? 'full' : 'peek');
    });
    this._bindDrag();
    new ResizeObserver(() => {
      if (this.state === 'closed') return;
      this._place();
      updateInsets();
    }).observe(el);
  }
  get open() {
    return this.state !== 'closed';
  }
  show(state) {
    clearTimeout(this._closing);
    this.el.classList.remove('closing');
    this.el.classList.add('open');
    // Redrawn while open (another object picked): stay at the height the user left it.
    this.state = isSheetMode() ? state || (this.open ? this.state : this.opts.initial || 'full') : 'full';
    this._place();
    layoutChanged();
  }
  snap(state) {
    if (!this.open || !isSheetMode()) return;
    this.state = state;
    if (state === 'peek') for (const b of this.el.querySelectorAll('.sheet-body')) b.scrollTop = 0;
    this._place();
    layoutChanged();
  }
  // `silent`: closed to make room for another panel, not by the user.
  close(silent = false) {
    if (!this.open) return;
    this.state = 'closed';
    this.el.classList.remove('open');
    delete this.el.dataset.state;
    if (!isSheetMode()) {
      // Let the card fade out before it leaves the layout.
      this.el.classList.add('closing');
      this._closing = setTimeout(() => this.el.classList.remove('closing'), 140);
    }
    if (this.el.contains(document.activeElement)) document.activeElement.blur();
    if (!silent) this.opts.onClose?.();
    layoutChanged();
  }
  // Content above the bottom edge of the last visible [data-peek] element shows at peek.
  _peekHeight() {
    let end = 0;
    for (const p of this.el.querySelectorAll('[data-peek]')) if (p.offsetParent) end = Math.max(end, p.offsetTop + p.offsetHeight);
    return end ? end + 14 : this.el.offsetHeight;
  }
  _place() {
    const el = this.el;
    if (!isSheetMode()) {
      el.style.removeProperty('--ty');
      delete el.dataset.state;
      return;
    }
    const h = el.offsetHeight;
    this.peekPx = Math.min(this._peekHeight(), h);
    this.canPeek = h - this.peekPx > 48;
    const peeking = this.state === 'peek' && this.canPeek;
    el.style.setProperty('--ty', `${peeking ? h - this.peekPx : 0}px`);
    el.dataset.state = peeking ? 'peek' : 'full';
  }
  // Height of the part that stays put above the tab bar (what on-canvas widgets must clear).
  restHeight() {
    return this.canPeek ? this.peekPx : this.el.offsetHeight;
  }
  shownHeight() {
    return this.state === 'peek' && this.canPeek ? this.peekPx : this.el.offsetHeight;
  }
  _bindDrag() {
    const el = this.el;
    let d = null;
    el.addEventListener('pointerdown', (e) => {
      if (!isSheetMode() || !this.open || (e.pointerType === 'mouse' && e.button !== 0)) return;
      const peeking = this.state === 'peek' && this.canPeek;
      if (!peeking && !e.target.closest('.sheet-grab, .sheet-head')) return;
      d = { id: e.pointerId, y: e.clientY, ty0: peeking ? el.offsetHeight - this.peekPx : 0, moved: false, lastY: e.clientY, lastT: e.timeStamp, v: 0 };
    });
    el.addEventListener('pointermove', (e) => {
      if (!d || e.pointerId !== d.id) return;
      const dy = e.clientY - d.y;
      if (!d.moved) {
        if (Math.abs(dy) < 6) return;
        d.moved = true;
        el.setPointerCapture(d.id);
        el.classList.add('dragging');
      }
      const dt = Math.max(1, e.timeStamp - d.lastT);
      d.v = 0.6 * d.v + 0.4 * ((e.clientY - d.lastY) / dt);
      d.lastY = e.clientY;
      d.lastT = e.timeStamp;
      // Past the top it only gives a little, like a stretched spring.
      const ty = d.ty0 + dy;
      el.style.setProperty('--ty', `${ty < 0 ? ty * 0.15 : ty}px`);
    });
    const end = (e) => {
      if (!d || e.pointerId !== d.id) return;
      const drag = d;
      d = null;
      if (!drag.moved) return;
      el.classList.remove('dragging');
      // The release must not also press whatever is under the finger.
      const swallow = (ev) => ev.stopPropagation();
      el.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => el.removeEventListener('click', swallow, { capture: true }), 50);
      const h = el.offsetHeight;
      const ty = drag.ty0 + (e.clientY - drag.y);
      const peekTy = this.canPeek ? h - this.peekPx : 0;
      let next;
      if (drag.v > 0.45) next = this.canPeek && drag.ty0 < peekTy - 1 && ty < peekTy ? 'peek' : 'closed';
      else if (drag.v < -0.45) next = 'full';
      else if (ty > peekTy + (h - peekTy) * 0.45) next = 'closed';
      else next = this.canPeek && ty > peekTy * 0.5 ? 'peek' : 'full';
      if (next === 'closed') this.close();
      else this.snap(next);
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }
}

const sheets = new Map();

function layoutChanged() {
  for (const s of sheets.values()) s.opts.toggle?.setAttribute('aria-expanded', String(s.open));
  updateInsets();
}

// Publish how much of each screen edge the chrome covers, as plain px on :root, so
// on-canvas widgets can stay clear of it.  On a phone an open sheet counts at its
// peek height, which lifts the widgets (and the scale bar) above it.
let safeProbe = null;
function updateInsets() {
  const root = document.documentElement;
  if (!safeProbe) {
    safeProbe = document.createElement('div');
    safeProbe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;padding:var(--safe-t) var(--safe-r) var(--safe-b) var(--safe-l)';
    document.body.appendChild(safeProbe);
  }
  const safe = getComputedStyle(safeProbe);
  const search = document.querySelector('.search-pill').getBoundingClientRect();
  const dock = $('dock').getBoundingClientRect();
  const chips = $('chips').getBoundingClientRect();
  let top = search.bottom + 8, right, bottom, left = parseFloat(safe.paddingLeft) || 0;
  let cover = 0;
  if (isSheetMode()) {
    // The status chips sit under the search pill.
    top = Math.max(top, chips.bottom + 6);
    right = parseFloat(safe.paddingRight) || 0;
    bottom = innerHeight - dock.top;
    for (const s of sheets.values()) if (s.open) bottom += s.restHeight();
  } else {
    right = innerWidth - dock.left + 8;
    // The status chips and the scale bar run along the bottom.
    bottom = Math.max((parseFloat(safe.paddingBottom) || 0) + 56, innerHeight - chips.top + 8);
    // On a narrow window the cards would sit on top of the scale bar: keep the
    // bottom readout to the left of them instead.
    const side = $('side');
    if (innerWidth < 1180 && [...sheets.values()].some((s) => s.open)) cover = side.offsetWidth + 10;
  }
  const px = (v) => `${Math.max(0, Math.round(v))}px`;
  root.style.setProperty('--inset-top', px(top));
  root.style.setProperty('--inset-right', px(right));
  root.style.setProperty('--inset-bottom', px(bottom));
  root.style.setProperty('--inset-left', px(left));
  root.style.setProperty('--side-cover', px(cover));
}

// Panels, by name: 'groups', 'time', 'help', 'info'.
export const panels = {
  get: (name) => sheets.get(name),
  isOpen: (name) => !!sheets.get(name)?.open,
  open(name, state) {
    const s = sheets.get(name);
    if (!s) return;
    // A phone shows one sheet at a time.  With room to spare the object card
    // stays up beside one tool panel.
    const single = isSheetMode() || mqShort.matches;
    for (const o of sheets.values()) {
      if (o !== s && o.open && (single || (o.name !== 'info' && name !== 'info'))) o.close(true);
    }
    s.show(state);
  },
  close: (name) => sheets.get(name)?.close(),
  toggle(name, state) {
    if (panels.isOpen(name)) panels.close(name);
    else panels.open(name, state);
  },
  // Drop a full sheet to its peek so the sky shows (no effect in the side layout).
  peek: (name) => sheets.get(name)?.snap('peek'),
  // The part of the screen that panels leave free, in px.
  freeRect() {
    const r = { x0: 0, y0: 0, x1: innerWidth, y1: innerHeight };
    const open = [...sheets.values()].filter((s) => s.open);
    if (isSheetMode()) {
      r.y0 = $('chips').getBoundingClientRect().bottom;
      r.y1 = $('dock').getBoundingClientRect().top - open.reduce((h, s) => h + s.shownHeight(), 0);
    } else {
      r.x1 = open.length ? $('side').getBoundingClientRect().left : $('dock').getBoundingClientRect().left;
    }
    if (r.y1 - r.y0 < 80) Object.assign(r, { y0: 0, y1: innerHeight });
    return r;
  },
};

// ---------------------------------------------------------------- tooltips
// Icon buttons carry `data-tip` (and `data-key` for a shortcut): shown on hover and
// keyboard focus, and on a long press on touch screens.
function setupTips() {
  const tip = $('tip');
  let timer = 0, owner = null;
  const hide = () => {
    clearTimeout(timer);
    owner = null;
    tip.hidden = true;
  };
  const show = (el) => {
    if (!el.isConnected) return;
    owner = el;
    tip.innerHTML = `<span>${escapeHtml(el.dataset.tip)}</span>${el.dataset.key && matchMedia('(pointer: fine)').matches ? `<kbd>${escapeHtml(el.dataset.key)}</kbd>` : ''}`;
    tip.hidden = false;
    const r = el.getBoundingClientRect(), t = tip.getBoundingClientRect();
    let x, y;
    if (el.closest('#dock') && !isSheetMode()) {
      x = r.left - t.width - 8;
      y = r.top + (r.height - t.height) / 2;
    } else {
      x = r.left + (r.width - t.width) / 2;
      y = r.top > innerHeight / 2 || r.bottom + t.height + 8 > innerHeight ? r.top - t.height - 8 : r.bottom + 8;
    }
    x = Math.min(Math.max(8, x), innerWidth - t.width - 8);
    y = Math.min(Math.max(8, y), innerHeight - t.height - 8);
    tip.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  };
  const target = (e) => (e.target instanceof Element ? e.target.closest('[data-tip]') : null);
  let lastDown = 0, held = false;
  document.addEventListener('pointerover', (e) => {
    const el = target(e);
    // Not right after a click: what was pressed may have been redrawn under the cursor.
    if (e.pointerType !== 'mouse' || !el || el === owner || e.timeStamp - lastDown < 700) return;
    clearTimeout(timer);
    timer = setTimeout(() => show(el), 350);
  });
  document.addEventListener('pointerout', (e) => {
    const el = target(e);
    // Lifting a finger also "leaves" the button; the long press tip stays up for a moment.
    if (e.pointerType === 'mouse' && el && !el.contains(e.relatedTarget)) hide();
  });
  document.addEventListener('pointerdown', (e) => {
    hide();
    held = false;
    lastDown = e.timeStamp;
    const el = target(e);
    if (e.pointerType === 'mouse' || !el) return;
    timer = setTimeout(() => {
      show(el);
      // A long press asks what the button is; it should not also press it.
      held = true;
      timer = setTimeout(hide, 2200);
    }, 450);
  });
  document.addEventListener(
    'click',
    (e) => {
      if (!held) return;
      held = false;
      e.stopPropagation();
      e.preventDefault();
    },
    true,
  );
  document.addEventListener('pointerup', (e) => e.pointerType !== 'mouse' && !owner && clearTimeout(timer));
  document.addEventListener('pointercancel', hide);
  document.addEventListener('focusin', (e) => {
    const el = target(e);
    if (el && el.matches(':focus-visible')) show(el);
  });
  document.addEventListener('focusout', hide);
  addEventListener('scroll', hide, true);
  addEventListener('blur', hide);
}

// ---------------------------------------------------------------- object card
const KIND_STYLE = {
  star: ['star', 'warm'], sun: ['sun', 'warm'], pulsar: ['pulsar', 'violet'], blackhole: ['blackhole', 'red'],
  browndwarf: ['browndwarf', 'warm'], galaxy: ['galaxy', 'teal'], dso: ['deepsky', 'teal'],
  cluster: ['cluster', 'teal'], nebula: ['nebula', 'teal'],
};
// Icon for a deep sky type, from its label ("Barred spiral galaxy", "Open cluster", ...).
function deepSkyKind(label) {
  if (/galaxy/i.test(label)) return 'galaxy';
  if (/nebula|remnant/i.test(label)) return 'nebula';
  if (/cluster|pleiades/i.test(label)) return 'cluster';
  return 'dso';
}
// "1,980 ly" -> value and unit, so the unit can be set smaller.
function statCell(ic, text, caption) {
  const m = String(text).match(/^(.*\d)\s*([^\d\s][^\d]*)$/);
  const value = m ? `${escapeHtml(m[1])}<i>${escapeHtml(m[2])}</i>` : escapeHtml(text);
  return `<div class="stat-cell">${icon(ic)}<b>${value}</b><small>${caption}</small></div>`;
}
const SKY_ONLY_NOTE =
  "Its parallax was not measured precisely enough to tell how far away it is, so we know where it is in the sky but not its depth. It is shown only in views from Earth.";

function infoCard({ kind, name, type, stats, aliases = [], planets = '', note = null, catalogue = '' }) {
  const [ic, tone] = KIND_STYLE[kind] || KIND_STYLE.star;
  return (
    `<div class="sheet-grab" aria-hidden="true"></div>` +
    `<header class="sheet-head"><span class="badge ${tone}">${icon(ic)}</span>` +
    `<div class="head-t"><h2>${escapeHtml(name)}</h2><small>${escapeHtml(type)}</small></div>` +
    `<button id="fly-btn" class="fab" type="button" aria-label="Fly there" data-tip="Fly there">${icon('fly')}</button>` +
    `<button class="icon-btn" type="button" data-close aria-label="Close">${icon('close')}</button></header>` +
    `<div class="sheet-body"><div class="stats" data-peek>${stats.join('')}</div>` +
    `<div class="aliases">${aliases.map(escapeHtml).join(' &middot; ')}</div>` +
    (planets ? `<div class="planets">${planets}</div>` : '') +
    (note ? `<blockquote class="quote"><cite>${icon('book')}${escapeHtml(note.group)}</cite>${escapeHtml(note.note)}</blockquote>` : '') +
    (catalogue ? `<div class="catalogue">${icon('tag')}${escapeHtml(catalogue)}</div>` : '') +
    `</div>`
  );
}

const HELP_ROWS = [
  ['fine', `${icon('mouse')}<i>drag</i>`, 'Look around'],
  ['fine', `${icon('mouse')}<i>scroll</i>`, 'Zoom'],
  ['fine', `${icon('mouse-right')}<i>drag</i>`, 'Orbit the selection'],
  ['fine', `${icon('mouse')}<i>click</i>`, 'Select'],
  ['fine', `${icon('mouse')}<i>double click</i>`, 'Fly there'],
  ['fine', null],
  ['fine', '<kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd>', 'Move'],
  ['fine', '<kbd>R</kbd><kbd>F</kbd>', 'Up and down'],
  ['fine', '<kbd>Q</kbd><kbd>E</kbd>', 'Roll'],
  ['fine', '<kbd>Shift</kbd>', 'Boost'],
  ['fine', '<kbd>/</kbd>', 'Search'],
  ['coarse', `${icon('drag')}`, 'Drag to look around'],
  ['coarse', `${icon('pinch')}`, 'Pinch to zoom'],
  ['coarse', `${icon('tap')}`, 'Tap to select'],
  ['coarse', `${icon('tap')}${icon('tap')}`, 'Double tap to fly there'],
  ['coarse', `${icon('orbit')}`, 'Two fingers to slide or orbit'],
];

export function setupUI() {
  mountIcons();
  setupTips();
  // Brightness, depth and point budget are automatic; only the date is a setting.
  localStorage.removeItem('starmap.settings');
  const settings = { dateMs: null };

  // ------------------------------------------------------------ panels
  sheets.set('groups', new Sheet('groups', $('groups'), { toggle: $('groups-toggle') }));
  sheets.set('time', new Sheet('time', $('time'), { toggle: $('time-toggle') }));
  sheets.set('help', new Sheet('help', $('help'), { toggle: $('help-toggle') }));
  sheets.set('info', new Sheet('info', $('info'), { initial: 'peek', onClose: () => ui.onInfoClose?.() }));
  $('help-body').innerHTML =
    `<div class="keys">` +
    HELP_ROWS.map(([cls, glyph, text]) => (glyph ? `<div class="g ${cls}">${glyph}</div><span class="${cls}">${text}</span>` : `<hr class="${cls}" />`)).join('') +
    `</div>`;
  $('time-toggle').addEventListener('click', () => panels.toggle('time'));
  // The gesture coach takes the Help button over through ui.onHelp; this card is the fallback.
  $('help-toggle').addEventListener('click', () => (ui.onHelp ? ui.onHelp() : panels.toggle('help')));
  for (const mq of [mqSheet, mqShort]) {
    mq.addEventListener('change', () => {
      // One sheet at a time on a phone: keep the object card, else the first open panel.
      if (isSheetMode() || mqShort.matches) {
        const open = [...sheets.values()].filter((s) => s.open);
        const keep = open.find((s) => s.name === 'info') || open[0];
        for (const s of open) if (s !== keep) s.close(true);
      }
      for (const s of sheets.values()) if (s.open) s._place();
      layoutChanged();
    });
  }
  addEventListener('resize', updateInsets);
  // The chips grow, shrink and wrap with their values.
  new ResizeObserver(updateInsets).observe($('chips'));

  // ------------------------------------------------------------ date
  // Fixed at page load unless the user picks one. Nothing moves on its own.
  const dateInput = $('date');
  const fmtDate = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  const showDate = () => {
    const ms = settings.dateMs ?? ui.loadTime;
    const custom = settings.dateMs != null;
    const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60000);
    dateInput.value = Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 16) : '';
    const text = fmtDate.format(ms);
    $('date-show').textContent = text;
    $('date-v').textContent = custom ? relativeDate(ms - Date.now()) : 'now';
    $('time').classList.toggle('custom', custom);
    $('time-toggle').classList.toggle('active', custom);
    $('date-chip').hidden = !custom;
    $('date-chip-open').querySelector('b').textContent = text;
  };
  const setDate = (ms) => {
    // Dates the calendar and the ephemeris both handle.
    if (!Number.isFinite(ms) || Math.abs(ms) > 8.6e14) return;
    settings.dateMs = ms;
    showDate();
    ui.onDateChange?.();
  };
  const resetDate = () => {
    settings.dateMs = null;
    ui.loadTime = Date.now();
    showDate();
    ui.onDateChange?.();
  };
  dateInput.addEventListener('change', () => setDate(new Date(dateInput.value).getTime()));
  $('date-now').addEventListener('click', resetDate);
  $('date-chip-clear').addEventListener('click', resetDate);
  $('date-chip-open').addEventListener('click', () => panels.open('time'));
  // Quick steps: calendar months and years, so the day of the month stays put.
  const STEP = {
    hour: (d, n) => d.setHours(d.getHours() + n),
    day: (d, n) => d.setDate(d.getDate() + n),
    month: (d, n) => d.setMonth(d.getMonth() + n),
    year: (d, n) => d.setFullYear(d.getFullYear() + n),
  };
  $('date-steps').innerHTML = Object.keys(STEP)
    .map(
      (u) =>
        `<div class="step"><button type="button" data-step="${u}" data-n="1" aria-label="One ${u} later">${icon('chevron-up')}</button>` +
        `<span>${u}</span><button type="button" data-step="${u}" data-n="-1" aria-label="One ${u} earlier">${icon('chevron-down')}</button></div>`,
    )
    .join('');
  $('date-steps').addEventListener('click', (e) => {
    const b = e.target.closest('[data-step]');
    if (!b) return;
    const d = new Date(ui.simTime());
    STEP[b.dataset.step](d, Number(b.dataset.n));
    setDate(d.getTime());
  });

  // ------------------------------------------------------------ status chip
  const hudBtn = $('hud'), pop = $('hud-pop');
  let lastHud = null;
  const fillPop = (h) => {
    setText($('pop-stars'), h.onScreen.toLocaleString('en-US'));
    setText($('pop-ext'), h.extOnScreen.toLocaleString('en-US'));
    setText($('pop-depth'), h.depth.toFixed(1));
    setText($('pop-loaded'), h.stars.toLocaleString('en-US'));
    setText($('pop-loaded-c'), h.loading ? 'stars loaded, more coming' : 'stars loaded');
    setText($('pop-cache'), h.cached);
  };
  const setPop = (open) => {
    if (open && lastHud) fillPop(lastHud);
    if (open) {
      // Beside the chips: below them on a phone (they sit under the search pill), above them otherwise.
      const r = $('chips').getBoundingClientRect();
      pop.style.top = isSheetMode() ? `${r.bottom + 8}px` : 'auto';
      pop.style.bottom = isSheetMode() ? 'auto' : `${innerHeight - r.top + 8}px`;
    }
    pop.hidden = !open;
    hudBtn.setAttribute('aria-expanded', String(open));
  };
  hudBtn.addEventListener('click', () => setPop(pop.hidden));
  document.addEventListener('pointerdown', (e) => {
    if (!pop.hidden && !pop.contains(e.target) && !hudBtn.contains(e.target)) setPop(false);
  });
  const setText = (el, text) => {
    if (el.textContent !== text) el.textContent = text;
  };

  const ui = {
    settings,
    loadTime: Date.now(),
    simTime() {
      return settings.dateMs ?? ui.loadTime;
    },
    panels,
    onSearchPick: null,
    onInfoClose: null, // the object card was closed by the user
    onHelp: null, // set by the gesture coach to take over the Help button
    scale(depthPc, fovDeg, refName, angular = false) {
      const pxPerRad = innerHeight / 2 / Math.tan((fovDeg * Math.PI) / 360);
      if (angular) {
        // Standing still and zooming like a telescope: a length means nothing, so the
        // bar measures an arc on the sky and the caption gives the field of view.
        const degPerPx = 180 / Math.PI / pxPerRad;
        const n = niceAngle(degPerPx * Math.min(mqShort.matches ? 90 : 140, innerWidth * 0.26));
        $('scale-bar').style.width = `${(n.deg / degPerPx).toFixed(0)}px`;
        setText($('scale-label'), n.label);
        setText($('scale-ref'), `${formatAngle(fovDeg)} field of view`);
        return;
      }
      const pcPerPx = depthPc / pxPerRad;
      if (!Number.isFinite(pcPerPx) || pcPerPx <= 0) return;
      // A shorter bar on narrow screens, so it fits between the on-canvas controls.
      const n = niceLength(pcPerPx * Math.min(mqShort.matches ? 90 : 140, innerWidth * 0.26));
      $('scale-bar').style.width = `${(n.pc / pcPerPx).toFixed(0)}px`;
      setText($('scale-label'), n.label);
      setText($('scale-ref'), refName ? `at ${refName}, ${formatDistance(depthPc)} away` : `${formatDistance(depthPc)} away`);
    },
    // Share of the whole sky on screen (0 to 1).
    skyShare(fraction) {
      const text = formatShare(fraction);
      setText($('hud-share').querySelector('b'), text);
      setText($('pop-share'), text);
    },
    // Share of the stars this view will show that are drawn (0 to 1, 1 = nothing more to come).
    // The bar fills up and then fades, so no bar means no need to wait.
    loadProgress(fraction) {
      const pct = Math.floor(fraction * 100);
      if (pct === ui._loadPct) return;
      ui._loadPct = pct;
      const bar = $('hud-load');
      bar.classList.toggle('done', pct === 100);
      bar.setAttribute('aria-valuenow', pct);
      bar.firstElementChild.style.transform = `scaleX(${pct / 100})`;
      setText($('pop-drawn'), `${pct}%`);
      setText($('pop-drawn-c'), pct === 100 ? 'of visible stars drawn' : 'of visible stars drawn, more coming');
    },
    // Which of the two views is lit in the dock.
    viewMode(fromEarth) {
      for (const [id, on] of [['sky-btn', fromEarth], ['space-btn', !fromEarth]]) {
        $(id).classList.toggle('active', on);
        $(id).setAttribute('aria-pressed', String(on));
      }
    },
    status(msg) {
      const el = $('status');
      $('status-text').textContent = msg;
      // Only work in progress ("Loading...") gets the spinner.
      el.classList.toggle('plain', !/\.\.\.$/.test(msg));
      el.hidden = !msg;
    },
    hud(h) {
      setText($('hud-pos'), h.position);
      setText($('hud-speed'), h.speed);
      // Standing still (sky view, From Earth) the speed says nothing: hide it.
      $('hud-speed').parentElement.hidden = !!h.still;
      setText($('hud-stars').querySelector('b'), h.onScreen.toLocaleString('en-US'));
      $('hud-near').hidden = !h.system;
      if (h.system) setText($('hud-near').querySelector('b'), h.system);
      hudBtn.dataset.tip = `${h.position} from the Sun${h.still ? '' : `, moving ${h.speed}`}, ${h.onScreen.toLocaleString('en-US')} stars on screen`;
      lastHud = h;
      if (!pop.hidden) fillPop(h);
    },
    showObject(obj, extra = {}) {
      const el = $('info');
      if (!obj) return sheets.get('info').close(true);
      const skyOnly = obj.layer === 'sky' && obj.dist_pc == null;
      const isStar = obj.layer !== 'extended';
      const stats = [statCell('distance', skyOnly ? 'Unknown' : formatDistance(extra.distSun), skyOnly ? 'not measured' : 'from Sun')];
      // Sky-only stars carry their brightness as seen from Earth (apparent magnitude).
      if (obj.absmag != null) stats.push(statCell('magnitude', obj.absmag.toFixed(2).replace('-', '−'), skyOnly ? 'as seen from Earth' : 'magnitude'));
      if (obj.teff) stats.push(statCell('temperature', `${Math.round(obj.teff).toLocaleString('en-US')} K`, isStar ? 'temperature' : 'colour'));
      if (obj.radius && isStar) stats.push(statCell('radius', `${obj.radius.toFixed(2)} R☉`, 'radius'));
      if (isStar) stats.push(...starDetails(obj).map((d) => statCell(...d)));
      if (obj.radius && obj.layer === 'extended') stats.push(statCell('radius', formatDistance(obj.radius), 'radius'));
      const planets = (obj.planets || [])
        .map((p) => `<span class="planet-chip"${p.radius_earth ? ` title="${p.radius_earth.toPrecision(2)} Earth radii"` : ''}>${icon('planet')}${escapeHtml(p.name)}${p.a_au ? `<span>${p.a_au.toPrecision(3)} AU</span>` : ''}</span>`)
        .join('');
      el.innerHTML = infoCard({
        kind: obj.source === 'solar' && isStar ? 'sun' : isStar ? 'star' : deepSkyKind(extra.kindLabel || ''),
        name: obj.name || 'Unnamed',
        type: [extra.kindLabel, isStar && variableLabel(obj.variable)].filter(Boolean).join(' · '),
        stats,
        aliases: (obj.aliases || []).filter((a) => a !== obj.name).slice(0, 8),
        planets,
        note: extra.group || (skyOnly ? { group: 'Distance not measured', note: SKY_ONLY_NOTE } : null),
        catalogue: `${obj.source} ${obj.source_id}`,
      });
      if (skyOnly) $('fly-btn').hidden = true;
      else $('fly-btn').addEventListener('click', extra.onFly);
      panels.open('info');
    },
    // A group member that is not in the catalogue (a pulsar or black hole, say).
    showGroupMember(m, group, kindLabel, onFly) {
      $('info').innerHTML = infoCard({
        kind: m.k,
        name: m.n,
        type: kindLabel,
        stats: [statCell('distance', formatDistance(Math.hypot(...m.p)), 'from Sun')],
        aliases: m.ids.filter((a) => a !== m.n),
        note: m.note ? { group: group.title, note: m.note } : null,
      });
      $('fly-btn').addEventListener('click', onFly);
      panels.open('info');
    },
    drawLabels(labels, camera) {
      const layer = $('labels');
      const w = innerWidth, h = innerHeight;
      let html = '';
      const v = new THREE.Vector3();
      for (const l of labels) {
        v.set(...l.pos).applyMatrix4(camera.matrixWorldInverse);
        if (v.z >= 0) continue;
        v.applyMatrix4(camera.projectionMatrix);
        const x = (v.x * 0.5 + 0.5) * w, y = (1 - (v.y * 0.5 + 0.5)) * h;
        if (x < -50 || y < -20 || x > w + 50 || y > h + 20) continue;
        html += `<div class="label ${l.cls}" style="transform:translate(${x.toFixed(0)}px,${y.toFixed(0)}px)">${escapeHtml(l.name)}</div>`;
      }
      // Labels rarely move between frames once the camera rests: skip the DOM work then.
      if (html !== ui._labels) layer.innerHTML = ui._labels = html;
    },
    // The URL holds a place in space and a direction, or only a direction when looking from Earth.
    saveView(controls, fromEarth) {
      const p = controls.position.map((x) => x.toPrecision(10)).join(',');
      const q = controls.quat.toArray().map((x) => x.toFixed(5)).join(',');
      history.replaceState(null, '', fromEarth ? `#q=${q}` : `#p=${p};q=${q}`);
    },
    // 'space', 'earth' or null: what the URL describes.
    restoreView(controls) {
      const m = location.hash.match(/^#(?:p=([^;]+);)?q=([^;]+)/);
      if (!m) return null;
      const p = m[1]?.split(',').map(Number);
      const q = m[2].split(',').map(Number);
      const ok = (v, n) => v.length === n && v.every(Number.isFinite);
      if (!ok(q, 4) || (p && !ok(p, 3))) return null;
      controls.quat.fromArray(q).normalize();
      if (p) controls.position = p;
      return p ? 'space' : 'earth';
    },
  };

  // ------------------------------------------------------------ search
  const input = $('search');
  const results = $('results');
  const clearBtn = $('search-clear');
  let timer = null;
  let seq = 0;
  let rows = []; // [{ li, r }]
  let active = -1;
  const setActive = (i) => {
    active = i;
    rows.forEach((row, j) => row.li.classList.toggle('active', j === i));
    if (i >= 0) {
      rows[i].li.scrollIntoView({ block: 'nearest' });
      input.setAttribute('aria-activedescendant', rows[i].li.id);
    } else input.removeAttribute('aria-activedescendant');
  };
  const closeResults = () => {
    seq++;
    enterPending = false;
    clearTimeout(timer);
    rows = [];
    results.innerHTML = '';
    $('search-busy').hidden = true;
    input.setAttribute('aria-expanded', 'false');
    setActive(-1);
  };
  const pickRow = (row) => {
    closeResults();
    input.value = row.r.name;
    input.blur();
    ui.onSearchPick?.(row.r);
  };
  const resultKind = (r) => {
    if (r.layer === 'stars') return r.source === 'solar' ? ['sun', 'star'] : ['star', 'star'];
    return [KIND_STYLE[deepSkyKind(`${r.name} ${r.match}`)][0], 'deep'];
  };
  const syncSearch = () => {
    clearBtn.hidden = !input.value;
    $('search-key').hidden = !!input.value;
  };
  // Enter pressed before the answer came back: take the first result when it does.
  let enterPending = false;
  input.addEventListener('input', () => {
    syncSearch();
    enterPending = false;
    clearTimeout(timer);
    const q = input.value.trim();
    if (!q) return closeResults();
    timer = setTimeout(async () => {
      const my = ++seq;
      $('search-busy').hidden = false;
      const res = await fetch(`/api/search?q=${encodeURIComponent(q)}`).then((r) => r.json()).catch(() => null);
      if (my !== seq) return;
      $('search-busy').hidden = true;
      if (!res) return;
      results.innerHTML = '';
      rows = res.results.map((r, i) => {
        const li = document.createElement('li');
        const [ic, cls] = resultKind(r);
        li.id = `result-${i}`;
        li.className = cls;
        li.setAttribute('role', 'option');
        li.innerHTML =
          `${icon(ic)}<div class="name">${escapeHtml(r.name)}${r.match !== r.name ? `<span>${escapeHtml(r.match)}</span>` : ''}</div>` +
          `<em>${formatDistance(Math.hypot(r.x, r.y, r.z))}</em>`;
        const row = { li, r };
        li.addEventListener('click', () => pickRow(row));
        results.appendChild(li);
        return row;
      });
      if (!rows.length) results.innerHTML = '<li class="empty" role="option" aria-disabled="true">Nothing by that name</li>';
      input.setAttribute('aria-expanded', 'true');
      setActive(rows.length ? 0 : -1);
      if (enterPending && rows.length) pickRow(rows[0]);
    }, 180);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!rows.length) return;
      e.preventDefault();
      setActive((active + (e.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length);
    } else if (e.key === 'Enter') {
      if (rows[active] || rows[0]) pickRow(rows[active] || rows[0]);
      else if (input.value.trim()) enterPending = true;
    } else if (e.key === 'Escape') {
      e.stopPropagation();
      closeResults();
      input.blur();
    }
  });
  input.addEventListener('focus', () => {
    input.select();
    setPop(false);
  });
  clearBtn.addEventListener('click', () => {
    input.value = '';
    syncSearch();
    closeResults();
    input.focus();
  });
  // A click on the sky (or anywhere else) puts the results away.
  document.addEventListener('pointerdown', (e) => {
    if (results.childElementCount && !$('top').contains(e.target)) closeResults();
  });

  // ------------------------------------------------------------ shortcuts
  addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!pop.hidden) return setPop(false);
      // Tool panels first, then the object card.
      const open = ['help', 'time', 'groups', 'info'].find((n) => panels.isOpen(n));
      if (open) panels.close(open);
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
    if (e.key === '/') {
      e.preventDefault();
      input.focus();
    } else if (e.key === '?') $('help-toggle').click();
    else if (e.code === 'KeyG') $('groups-toggle').click();
    else if (e.code === 'KeyT') $('time-toggle').click();
  });

  queueMicrotask(() => {
    showDate();
    updateInsets();
  });
  return ui;
}

// "in 3 days", "2 years ago": how far the chosen date is from now.
function relativeDate(diffMs) {
  const abs = Math.abs(diffMs);
  const units = [['year', 31557600000], ['month', 2629800000], ['day', 86400000], ['hour', 3600000], ['minute', 60000]];
  for (const [name, ms] of units) {
    if (abs >= ms * 0.96 || name === 'minute') {
      const n = Math.max(1, Math.round(abs / ms));
      const text = `${n.toLocaleString('en-US')} ${name}${n === 1 ? '' : 's'}`;
      return diffMs < 0 ? `${text} ago` : `in ${text}`;
    }
  }
}

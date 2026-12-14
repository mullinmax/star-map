// DOM overlay: search, settings, object panel, labels and status line.

import * as THREE from 'three';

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

export function formatBytes(b) {
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1073741824) return `${(b / 1048576).toFixed(1)} MB`;
  return `${(b / 1073741824).toFixed(2)} GB`;
}

const $ = (id) => document.getElementById(id);

export function setupUI() {
  // Brightness, depth and point budget are automatic; only the date is a setting.
  localStorage.removeItem('starmap.settings');
  const settings = { dateMs: null };

  // Date: fixed at page load unless the user picks one. Nothing moves on its own.
  const dateInput = $('date');
  settings.dateMs = null;
  const showDate = () => {
    const ms = settings.dateMs ?? ui.loadTime;
    const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60000);
    dateInput.value = d.toISOString().slice(0, 16);
    $('date-v').textContent = settings.dateMs == null ? 'now' : '';
  };
  dateInput.addEventListener('change', () => {
    const ms = new Date(dateInput.value).getTime();
    if (Number.isFinite(ms)) settings.dateMs = ms;
    showDate();
    ui.onDateChange?.();
  });
  $('date-now').addEventListener('click', () => {
    settings.dateMs = null;
    ui.loadTime = Date.now();
    showDate();
    ui.onDateChange?.();
  });
  $('settings-toggle').addEventListener('click', () => $('settings').classList.toggle('open'));
  $('help-toggle').addEventListener('click', () => $('help').classList.toggle('open'));

  const ui = {
    settings,
    loadTime: Date.now(),
    simTime() {
      return settings.dateMs ?? ui.loadTime;
    },
    onSearchPick: null,
    scale(depthPc, fovDeg, refName) {
      const pxPerRad = innerHeight / 2 / Math.tan((fovDeg * Math.PI) / 360);
      const pcPerPx = depthPc / pxPerRad;
      if (!Number.isFinite(pcPerPx) || pcPerPx <= 0) return;
      const n = niceLength(pcPerPx * 140);
      $('scale-bar').style.width = `${(n.pc / pcPerPx).toFixed(0)}px`;
      $('scale-label').textContent = n.label;
      $('scale-ref').textContent = refName ? `at ${refName}, ${formatDistance(depthPc)} away` : `at zoom distance ${formatDistance(depthPc)}`;
    },
    status(msg) {
      $('status').textContent = msg;
      $('status').style.display = msg ? 'block' : 'none';
    },
    hud(h) {
      $('hud').innerHTML =
        `<div><b>${h.position}</b> from the Sun</div>` +
        `<div>speed ${h.speed}${h.system ? ` &middot; near ${escapeHtml(h.system)}` : ''}</div>` +
        `<div>On screen: <b>${h.onScreen.toLocaleString()}</b> stars &middot; <b>${h.extOnScreen.toLocaleString()}</b> galaxies, clusters and nebulae</div>` +
        `<div>Loaded: ${h.stars.toLocaleString()} stars to magnitude ${h.depth.toFixed(1)}${h.loading ? ' (loading)' : ''} &middot; ${h.extended.toLocaleString()} deep sky</div>` +
        `<div>Saved in this browser: ${h.cached}</div>` +
        (h.customDate ? `<div>${new Date(h.simTime).toISOString().slice(0, 16).replace('T', ' ')} UTC</div>` : '');
    },
    showObject(obj, extra = {}) {
      const el = $('info');
      if (!obj) {
        el.classList.remove('open');
        return;
      }
      const rows = [];
      rows.push(['Type', extra.kindLabel]);
      rows.push(['Distance from Sun', formatDistance(extra.distSun)]);
      if (obj.absmag != null) rows.push(['Absolute magnitude', obj.absmag.toFixed(2)]);
      if (obj.teff) rows.push([obj.layer === 'stars' ? 'Temperature' : 'Colour temperature', `${Math.round(obj.teff)} K`]);
      if (obj.radius && obj.layer === 'stars') rows.push(['Radius', `${obj.radius.toFixed(2)} R☉`]);
      if (obj.radius && obj.layer === 'extended') rows.push(['Radius', formatDistance(obj.radius)]);
      rows.push(['Catalogue', `${obj.source} ${obj.source_id}`]);
      const planets = (obj.planets || [])
        .map((p) => `<li>${escapeHtml(p.name)} <span>${p.a_au ? p.a_au.toPrecision(3) + ' AU' : ''}${p.radius_earth ? ', ' + p.radius_earth.toPrecision(2) + ' Earth radii' : ''}</span></li>`)
        .join('');
      el.innerHTML =
        `<h2>${escapeHtml(obj.name || 'Unnamed')}</h2>` +
        `<div class="aliases">${obj.aliases.filter((a) => a !== obj.name).slice(0, 8).map(escapeHtml).join(' · ')}</div>` +
        `<table>${rows.map(([k, v]) => `<tr><td>${k}</td><td>${escapeHtml(String(v))}</td></tr>`).join('')}</table>` +
        (planets ? `<h3>Planets</h3><ul>${planets}</ul>` : '') +
        (extra.group ? `<div class="group-note"><b>${escapeHtml(extra.group.group)}</b>: ${escapeHtml(extra.group.note)}</div>` : '') +
        `<button id="fly-btn">Fly there</button>`;
      $('fly-btn').addEventListener('click', extra.onFly);
      el.classList.add('open');
    },
    // A group member that is not in the catalogue (a pulsar or black hole, say).
    showGroupMember(m, group, kindLabel, onFly) {
      const el = $('info');
      el.innerHTML =
        `<h2>${escapeHtml(m.n)}</h2>` +
        `<div class="aliases">${m.ids.filter((a) => a !== m.n).map(escapeHtml).join(' · ')}</div>` +
        `<table><tr><td>Type</td><td>${escapeHtml(kindLabel)}</td></tr>` +
        `<tr><td>Distance from Sun</td><td>${formatDistance(Math.hypot(...m.p))}</td></tr></table>` +
        (m.note ? `<div class="group-note"><b>${escapeHtml(group.title)}</b>: ${escapeHtml(m.note)}</div>` : '') +
        `<button id="fly-btn">Fly there</button>`;
      $('fly-btn').addEventListener('click', onFly);
      el.classList.add('open');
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
      layer.innerHTML = html;
    },
    saveView(controls) {
      const p = controls.position.map((x) => x.toPrecision(10)).join(',');
      const q = controls.quat.toArray().map((x) => x.toFixed(5)).join(',');
      history.replaceState(null, '', `#p=${p};q=${q}`);
    },
    restoreView(controls) {
      const m = location.hash.match(/p=([^;]+);q=([^;]+)/);
      if (!m) return;
      const p = m[1].split(',').map(Number);
      const q = m[2].split(',').map(Number);
      if (p.length === 3 && p.every(Number.isFinite)) controls.position = p;
      if (q.length === 4 && q.every(Number.isFinite)) controls.quat.fromArray(q).normalize();
    },
  };

  // Search box.
  const input = $('search');
  const results = $('results');
  let timer = null;
  let seq = 0;
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const q = input.value.trim();
      if (!q) return (results.innerHTML = '');
      const my = ++seq;
      const res = await fetch(`/api/search?q=${encodeURIComponent(q)}`).then((r) => r.json()).catch(() => null);
      if (my !== seq || !res) return;
      results.innerHTML = '';
      for (const r of res.results) {
        const li = document.createElement('li');
        li.innerHTML = `${escapeHtml(r.name)}${r.match !== r.name ? ` <span>(${escapeHtml(r.match)})</span>` : ''}<em>${formatDistance(Math.hypot(r.x, r.y, r.z))}</em>`;
        li.addEventListener('click', () => {
          results.innerHTML = '';
          input.value = r.name;
          input.blur();
          ui.onSearchPick?.(r);
        });
        results.appendChild(li);
      }
    }, 180);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') results.querySelector('li')?.click();
    if (e.key === 'Escape') {
      results.innerHTML = '';
      input.blur();
    }
  });
  queueMicrotask(showDate);
  return ui;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

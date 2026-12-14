// Star groups: constellations, asterisms, space probe maps and the real stars of
// famous stories.  One group is highlighted at a time, with rings, stick figure
// lines and labels, and two camera views: looking out from the centre of the
// Earth (how the group looks in our sky) and from the side in 3D (how far apart
// its members really are).

import * as THREE from 'three';
import { formatDistance, panels, isSheetMode } from './ui.js';
import { icon } from './icons.js';
import { icrsToGal } from './sky.js';

const CATEGORY_ORDER = ['Stories', 'Space probes', 'Science', 'Asterisms', 'Zodiac', 'Northern constellations', 'Southern constellations'];
// Icon of each category tab.
const CATEGORY_ICON = {
  Stories: 'book', 'Space probes': 'probe', Science: 'telescope', Asterisms: 'asterism',
  Zodiac: 'zodiac', 'Northern constellations': 'north', 'Southern constellations': 'south',
};
const KIND_ICON = { star: 'star', sun: 'sun', pulsar: 'pulsar', blackhole: 'blackhole', browndwarf: 'browndwarf', galaxy: 'galaxy', dso: 'deepsky' };
const KIND_LABEL = {
  star: 'Star', sun: 'The Sun', pulsar: 'Pulsar', blackhole: 'Black hole', browndwarf: 'Brown dwarf',
  galaxy: 'Galaxy', dso: 'Deep sky object',
};
const KIND_COLOR = {
  star: [1.0, 0.82, 0.45], sun: [1.0, 0.95, 0.6], pulsar: [0.75, 0.55, 1.0], blackhole: [1.0, 0.45, 0.4],
  browndwarf: [1.0, 0.6, 0.35], galaxy: [0.55, 0.8, 1.0], dso: [0.55, 0.9, 0.85],
};
const LINE_COLOR = [0.45, 0.65, 1.0];
const DEG = Math.PI / 180;

const ringVertex = /* glsl */ `
attribute vec3 color;
attribute float size;
varying vec3 vColor;
void main() {
  vColor = color;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  gl_PointSize = size;
}
`;
const ringFragment = /* glsl */ `
varying vec3 vColor;
void main() {
  float r = length(gl_PointCoord - 0.5) * 2.0;
  float a = smoothstep(0.62, 0.72, r) * smoothstep(1.0, 0.9, r);
  if (a < 0.02) discard;
  gl_FragColor = vec4(vColor, a * 0.9);
}
`;

const $ = (id) => document.getElementById(id);
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Symmetric 3x3 eigen decomposition (Jacobi).  Returns eigenvectors sorted by eigenvalue, largest first.
function eigen3(a) {
  const m = a.map((r) => r.slice());
  const v = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let sweep = 0; sweep < 30; sweep++) {
    let off = 0;
    for (let p = 0; p < 3; p++) for (let q = p + 1; q < 3; q++) off += m[p][q] * m[p][q];
    if (off < 1e-20) break;
    for (let p = 0; p < 3; p++) {
      for (let q = p + 1; q < 3; q++) {
        if (Math.abs(m[p][q]) < 1e-30) continue;
        const theta = (m[q][q] - m[p][p]) / (2 * m[p][q]);
        const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1), s = t * c;
        for (let k = 0; k < 3; k++) {
          const mkp = m[k][p], mkq = m[k][q];
          m[k][p] = c * mkp - s * mkq;
          m[k][q] = s * mkp + c * mkq;
        }
        for (let k = 0; k < 3; k++) {
          const mpk = m[p][k], mqk = m[q][k];
          m[p][k] = c * mpk - s * mqk;
          m[q][k] = s * mpk + c * mqk;
        }
        for (let k = 0; k < 3; k++) {
          const vkp = v[k][p], vkq = v[k][q];
          v[k][p] = c * vkp - s * vkq;
          v[k][q] = s * vkp + c * vkq;
        }
      }
    }
  }
  return [0, 1, 2]
    .map((i) => ({ value: m[i][i], vec: new THREE.Vector3(v[0][i], v[1][i], v[2][i]).normalize() }))
    .sort((x, y) => y.value - x.value);
}

export class StarGroups {
  // hooks: { build, camera, controls, earthPosition(): Promise<[x,y,z]>, enterEarthView(pos), select(ref), showMember(member, group) }
  constructor(scene, hooks) {
    this.hooks = hooks;
    this.groups = null;
    this.active = null;
    this.focus = -1; // member index picked in the list
    this.lookups = new Map(); // name -> hit, for the current build

    this.points = new THREE.Points(
      new THREE.BufferGeometry(),
      new THREE.ShaderMaterial({ vertexShader: ringVertex, fragmentShader: ringFragment, transparent: true, depthTest: false, depthWrite: false }),
    );
    this.lines = new THREE.LineSegments(
      new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.55, depthTest: false, depthWrite: false }),
    );
    for (const o of [this.points, this.lines]) {
      o.frustumCulled = false;
      o.renderOrder = 50;
      o.visible = false;
      scene.add(o);
    }
    this._bindUI();
  }

  _bindUI() {
    this.category = CATEGORY_ORDER[0];
    this.viewMode = null; // 'earth' | '3d' once a view button was used
    $('groups-toggle').addEventListener('click', async () => {
      // On a phone a shown group opens at its peek: title and the two view buttons.
      panels.toggle('groups', this.active ? 'peek' : 'full');
      if (panels.isOpen('groups') && !this.groups) await this.load();
    });
    $('group-earth').addEventListener('click', () => this.viewFromEarth());
    $('group-3d').addEventListener('click', () => this.view3D());
    $('group-clear').addEventListener('click', () => this.show(null));
    // Back to the list; the group stays on the sky until it is hidden.
    $('group-back').addEventListener('click', () => this._setDetail(false));
    $('group-filter').addEventListener('input', () => this._renderPicker());
    $('group-cats').addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      this.category = b.dataset.cat;
      $('group-filter').value = '';
      this._renderPicker();
      $('group-grid').parentElement.parentElement.scrollTop = 0;
    });
    $('group-grid').addEventListener('click', async (e) => {
      const b = e.target.closest('.tile');
      if (!b) return;
      await this.show(b.dataset.id);
      // Picking a group goes straight to how it looks in our sky.
      this.viewFromEarth();
    });
  }

  async load() {
    if (this.groups) return;
    this._loading ??= import('./groups.json');
    const data = (await this._loading).default;
    this.groups = new Map(data.groups.map((g) => [g.id, g]));
    this.byCat = new Map(CATEGORY_ORDER.map((c) => [c, []]));
    for (const g of data.groups) {
      if (!this.byCat.has(g.category)) this.byCat.set(g.category, []);
      this.byCat.get(g.category).push(g);
    }
    for (const [c, list] of this.byCat) if (!list.length) this.byCat.delete(c);
    if (!this.byCat.has(this.category)) this.category = this.byCat.keys().next().value;
    this._renderPicker();
  }

  // Category chips and the grid of groups.  Typing searches every category.
  _renderPicker() {
    if (!this.groups) return;
    const q = $('group-filter').value.trim().toLowerCase();
    $('group-cats').innerHTML = [...this.byCat.keys()]
      .map((c) => {
        const ic = CATEGORY_ICON[c] || 'groups';
        return `<button type="button" role="tab" data-cat="${escapeHtml(c)}" aria-selected="${!q && c === this.category}" aria-label="${escapeHtml(c)}" data-tip="${escapeHtml(c)}">${icon(ic)}</button>`;
      })
      .join('');
    const tile = (g) => {
      const fig = this._thumb(g) || this._mapThumb(g);
      return `<button type="button" class="tile${this.active === g ? ' on' : ''}" data-id="${escapeHtml(g.id)}"><span class="fig">${fig}</span>${escapeHtml(g.title)}</button>`;
    };
    let html = '';
    if (q) {
      for (const [c, list] of this.byCat) {
        const hits = list.filter((g) => g.title.toLowerCase().includes(q) || g.members.some((m) => m.n.toLowerCase().includes(q)));
        if (hits.length) html += `<h3>${escapeHtml(c)}</h3>${hits.map(tile).join('')}`;
      }
      html ||= '<div class="none">No group by that name</div>';
    } else {
      const list = this.byCat.get(this.category) || [];
      html = `<h3>${escapeHtml(this.category)}<span>${list.length}</span></h3>${list.map(tile).join('')}`;
    }
    $('group-grid').innerHTML = html;
  }

  // A small picture of the stick figure as it appears in the sky (north up), or
  // null when the group has no lines or is spread too wide to draw flat.
  _thumb(g) {
    if (g._thumb !== undefined) return g._thumb;
    g._thumb = null;
    if (!g.lines.length) return null;
    const dirs = g.members.map((m) => new THREE.Vector3(...m.p)).map((v) => (v.lengthSq() > 1e-12 ? v.normalize() : null));
    const centre = dirs.reduce((s, v) => (v ? s.add(v) : s), new THREE.Vector3()).normalize();
    if (dirs.some((v) => v && v.dot(centre) < 0.5)) return null;
    const north = icrsToGal([0, 0, 1]);
    let up = north.clone().addScaledVector(centre, -north.dot(centre));
    if (up.lengthSq() < 1e-6) up = new THREE.Vector3(0, 0, 1).addScaledVector(centre, -centre.z);
    up.normalize();
    const right = new THREE.Vector3().crossVectors(centre, up).normalize();
    const pts = dirs.map((v) => (v ? [v.dot(right) / v.dot(centre), -v.dot(up) / v.dot(centre)] : null));
    const used = pts.filter(Boolean);
    const xs = used.map((p) => p[0]), ys = used.map((p) => p[1]);
    const x0 = Math.min(...xs), y0 = Math.min(...ys);
    const span = Math.max(Math.max(...xs) - x0, Math.max(...ys) - y0, 1e-6);
    const k = 48 / span;
    const ox = 6 + (48 - (Math.max(...xs) - x0) * k) / 2, oy = 6 + (48 - (Math.max(...ys) - y0) * k) / 2;
    const at = (p) => [(ox + (p[0] - x0) * k).toFixed(1), (oy + (p[1] - y0) * k).toFixed(1)];
    let svg = '<svg class="thumb" viewBox="0 0 60 60" aria-hidden="true">';
    for (const [a, b] of g.lines) {
      if (!pts[a] || !pts[b]) continue;
      const [x1, y1] = at(pts[a]), [x2, y2] = at(pts[b]);
      svg += `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>`;
    }
    g.members.forEach((m, i) => {
      if (!pts[i]) return;
      const [x, y] = at(pts[i]);
      // Brighter stars draw larger.
      const r = Math.min(2.6, Math.max(1, 2.7 - (m.mag ?? 3) * 0.4));
      svg += `<circle cx="${x}" cy="${y}" r="${r.toFixed(1)}"/>`;
    });
    return (g._thumb = svg + '</svg>');
  }

  // For groups spread over the whole sky: a little map of the galactic plane around
  // the Sun (centre), with distance on a log scale so near and far both show.
  _mapThumb(g) {
    if (g._map) return g._map;
    const far = g.members.map((m) => Math.hypot(...m.p)).filter((d) => d > 1e-6).map(Math.log10);
    const lo = Math.min(...far), hi = Math.max(...far);
    const at = (m) => {
      const d = Math.hypot(...m.p);
      if (d <= 1e-6) return [30, 30];
      const r = 7 + 19 * (hi > lo ? (Math.log10(d) - lo) / (hi - lo) : 0.6);
      const l = Math.atan2(m.p[1], m.p[0]);
      return [30 - r * Math.sin(l), 30 - r * Math.cos(l)];
    };
    const pts = g.members.map(at);
    let svg = '<svg class="thumb map" viewBox="0 0 60 60" aria-hidden="true"><circle class="ring" cx="30" cy="30" r="27.5"/><circle class="ring" cx="30" cy="30" r="14"/>';
    for (const [a, b] of g.lines) svg += `<line x1="${pts[a][0].toFixed(1)}" y1="${pts[a][1].toFixed(1)}" x2="${pts[b][0].toFixed(1)}" y2="${pts[b][1].toFixed(1)}"/>`;
    svg += '<circle class="sun" cx="30" cy="30" r="2.2"/>';
    g.members.forEach((m, i) => {
      if (m.k !== 'sun') svg += `<circle class="${m.k}" cx="${pts[i][0].toFixed(1)}" cy="${pts[i][1].toFixed(1)}" r="1.7"/>`;
    });
    return (g._map = svg + '</svg>');
  }

  // Switch the panel between the list of groups and the chosen group.
  _setDetail(on) {
    $('groups').classList.toggle('detail', on);
    if (!on) this._renderPicker();
    $('groups').querySelector('.sheet-body').scrollTop = 0;
  }

  _setViewMode(mode) {
    this.viewMode = mode;
    $('group-earth').setAttribute('aria-pressed', String(mode === 'earth'));
    $('group-3d').setAttribute('aria-pressed', String(mode === '3d'));
  }

  async show(id) {
    if (!this.groups && id) await this.load();
    const g = id ? this.groups.get(id) : null;
    this.active = g;
    this.focus = -1;
    this._setViewMode(null);
    $('group-hint').textContent = '';
    $('groups-toggle').classList.toggle('active', !!g);
    this._setDetail(!!g);
    if (!g) {
      this.points.visible = this.lines.visible = false;
      return;
    }
    this._buildGeometry(g);
    this._renderPanel(g);
    await this._resolve(g);
    if (this.active === g) this._renderPanel(g);
  }

  // Look the member names up in the live build so positions match the drawn stars
  // and members can be selected like any other object.
  async _resolve(g) {
    const want = [];
    for (const m of g.members) if (!m.fixed) for (const n of m.ids) if (!this.lookups.has(n)) want.push(n);
    if (want.length) {
      const res = await fetch(`/api/${this.hooks.build}/lookup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ names: want }),
      })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      if (!res) return;
      for (const n of want) this.lookups.set(n, res.results[n] ?? null);
    }
    for (const m of g.members) {
      if (m.fixed || m.ref) continue;
      const hit = m.ids.map((n) => this.lookups.get(n)).find(Boolean);
      if (hit) {
        m.p = [hit.x, hit.y, hit.z];
        m.ref = { layer: hit.layer, node: hit.node, i: hit.i };
      }
    }
  }

  _buildGeometry(g) {
    // Groups without the Sun get an extra ring for it, as a reference in the 3D view.
    this.extraSun = !g.members.some((m) => m.k === 'sun');
    const n = g.members.length + (this.extraSun ? 1 : 0);
    const pg = this.points.geometry;
    pg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
    const col = new Float32Array(n * 3);
    g.members.forEach((m, i) => col.set(KIND_COLOR[m.k] || KIND_COLOR.star, i * 3));
    if (this.extraSun) col.set(KIND_COLOR.sun.map((c) => c * 0.6), g.members.length * 3);
    pg.setAttribute('color', new THREE.BufferAttribute(col, 3));
    pg.setAttribute('size', new THREE.BufferAttribute(new Float32Array(n), 1));
    const lg = this.lines.geometry;
    lg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(g.lines.length * 6), 3));
    const lc = new Float32Array(g.lines.length * 6);
    for (let i = 0; i < g.lines.length * 2; i++) lc.set(LINE_COLOR, i * 3);
    lg.setAttribute('color', new THREE.BufferAttribute(lc, 3));
    this.points.visible = true;
    this.lines.visible = g.lines.length > 0;
  }

  _renderPanel(g) {
    $('group-title').textContent = g.title;
    const d = g.members.filter((m) => m.k !== 'sun').map((m) => Math.hypot(...m.p));
    const what = g.constellation ? `${g.members.length} stars in the stick figure` : `${g.members.length} objects`;
    const range = d.length ? `${formatDistance(Math.min(...d))} to ${formatDistance(Math.max(...d))}` : '';
    $('group-desc').textContent = g.desc || '';
    $('group-stats').innerHTML =
      `<span title="${what}">${icon(g.constellation ? 'star' : 'groups')}${g.members.length}</span>` +
      (range ? `<span title="Distance from the Sun">${icon('distance')}${range}</span>` : '');
    const list = $('group-members');
    list.innerHTML = '';
    g.members.forEach((m, i) => {
      const li = document.createElement('li');
      li.className = m.k + (i === this.focus ? ' focus' : '');
      li.tabIndex = 0;
      li.setAttribute('role', 'button');
      const dist = m.k === 'sun' ? '' : formatDistance(Math.hypot(...m.p));
      li.setAttribute('aria-label', `${m.n}, ${KIND_LABEL[m.k] || m.k}${dist ? `, ${dist}` : ''}. Fly there`);
      li.innerHTML = `${icon(KIND_ICON[m.k] || 'star')}<b>${escapeHtml(m.n)}</b><em>${dist}</em>` + (m.note ? `<div class="note">${escapeHtml(m.note)}</div>` : '');
      li.addEventListener('click', () => this.pickMember(i, true));
      li.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          this.pickMember(i, true);
        }
      });
      list.appendChild(li);
    });
  }

  pickMember(i, fly) {
    const g = this.active;
    if (!g) return;
    this.focus = i;
    const m = g.members[i];
    [...$('group-members').children].forEach((li, j) => li.classList.toggle('focus', j === i));
    if (m.ref) this.hooks.select(m.ref, fly);
    else this.hooks.showMember(m, g, fly);
  }

  // Each frame: camera relative positions in float32 (the camera can be far from the origin).
  update(cam) {
    const g = this.active;
    if (!g) return;
    const pos = this.points.geometry.attributes.position;
    const size = this.points.geometry.attributes.size;
    const dpr = Math.min(devicePixelRatio, 2);
    g.members.forEach((m, i) => {
      pos.setXYZ(i, m.p[0] - cam[0], m.p[1] - cam[1], m.p[2] - cam[2]);
      size.setX(i, (i === this.focus ? 30 : g.constellation ? 16 : 22) * dpr);
    });
    if (this.extraSun) {
      pos.setXYZ(g.members.length, -cam[0], -cam[1], -cam[2]);
      size.setX(g.members.length, 14 * dpr);
    }
    pos.needsUpdate = size.needsUpdate = true;
    if (g.lines.length) {
      const lp = this.lines.geometry.attributes.position;
      g.lines.forEach(([a, b], k) => {
        const pa = g.members[a].p, pb = g.members[b].p;
        lp.setXYZ(2 * k, pa[0] - cam[0], pa[1] - cam[1], pa[2] - cam[2]);
        lp.setXYZ(2 * k + 1, pb[0] - cam[0], pb[1] - cam[1], pb[2] - cam[2]);
      });
      lp.needsUpdate = true;
    }
  }

  labels(cam) {
    const g = this.active;
    if (!g) return [];
    const out = [];
    const named = (m) => !g.constellation || m.ids.length > 1;
    g.members.forEach((m, i) => {
      if (i !== this.focus && !named(m)) return;
      out.push({ name: m.n, pos: [m.p[0] - cam[0], m.p[1] - cam[1], m.p[2] - cam[2]], cls: `group ${m.k}${i === this.focus ? ' focus' : ''}` });
    });
    // The Sun as a reference point, once the camera is well away from it.
    if (this.extraSun && Math.hypot(...cam) > 0.05) out.push({ name: 'Sun', pos: [-cam[0], -cam[1], -cam[2]], cls: 'group sun' });
    if (g.constellation) {
      // The constellation's name, in the middle of its stick figure as seen from the camera.
      const c = new THREE.Vector3();
      for (const m of g.members) c.add(new THREE.Vector3(m.p[0] - cam[0], m.p[1] - cam[1], m.p[2] - cam[2]).normalize());
      const fig = this._framePoints(g);
      const r = fig.reduce((s, p) => s + Math.hypot(p.x - cam[0], p.y - cam[1], p.z - cam[2]), 0) / fig.length;
      out.push({ name: g.title, pos: c.normalize().multiplyScalar(r).toArray(), cls: 'group-title' });
    }
    return out;
  }

  // Members used to frame the camera: drop extreme outliers (M87 in a list of nearby
  // black holes) so they do not shrink everything else to a dot.
  _framePoints(g) {
    const pts = g.members.map((m) => new THREE.Vector3(...m.p));
    const d = pts.map((p) => p.length()).filter((x) => x > 1e-3).sort((a, b) => a - b);
    if (!d.length) return pts;
    const med = d[Math.floor(d.length / 2)];
    return pts.filter((p) => p.length() <= med * 12);
  }

  // The part of the screen the panels leave free: its size as a fraction of the
  // screen, and where its middle sits in normalised device coordinates.
  _freeArea() {
    const r = panels.freeRect();
    return {
      fracX: (r.x1 - r.x0) / innerWidth,
      fracY: (r.y1 - r.y0) / innerHeight,
      ndcX: (r.x0 + r.x1) / innerWidth - 1,
      ndcY: 1 - (r.y0 + r.y1) / innerHeight,
    };
  }

  // Look out from the centre of the Earth, celestial north up, framing the whole group.
  async viewFromEarth() {
    const g = this.active;
    if (!g) return;
    this._setViewMode('earth');
    // On a phone the sheet drops to its peek so the sky shows.
    panels.peek('groups');
    const earth = await this.hooks.earthPosition();
    if (this.active !== g) return;
    const dirs = [];
    for (const p of this._framePoints(g)) {
      const v = new THREE.Vector3(p.x - earth[0], p.y - earth[1], p.z - earth[2]);
      if (v.length() > 1e-3) dirs.push(v.normalize());
    }
    if (!dirs.length) return;
    // A group spread over the whole sky cannot fit one view: frame the patch of sky
    // that holds the most members and say how many are elsewhere.
    const cosCone = Math.cos(42 * DEG);
    let shown = dirs;
    for (const d of dirs) {
      const near = dirs.filter((v) => v.dot(d) >= cosCone);
      if (near.length > (shown === dirs ? 0 : shown.length)) shown = near;
    }
    const centreAll = dirs.reduce((s, v) => s.add(v), new THREE.Vector3()).normalize();
    if (dirs.every((v) => v.dot(centreAll) >= cosCone)) shown = dirs;
    const hidden = dirs.length - shown.length;
    $('group-hint').textContent = hidden ? `${hidden} of ${dirs.length} are in other parts of the sky. Drag to look around, or pick one in the list.` : '';
    if (shown !== dirs) dirs.splice(0, dirs.length, ...shown);
    const centre = dirs.reduce((s, v) => s.add(v), new THREE.Vector3()).normalize();
    const north = icrsToGal([0, 0, 1]);
    let up = north.clone().addScaledVector(centre, -north.dot(centre));
    if (up.lengthSq() < 1e-6) up = new THREE.Vector3(0, 0, 1).addScaledVector(centre, -centre.z);
    up.normalize();
    const right = new THREE.Vector3().crossVectors(centre, up).normalize();
    // Field of view that fits every member horizontally and vertically.
    let tx = 0, ty = 0;
    for (const v of dirs) {
      const z = v.dot(centre);
      if (z <= 0.05) {
        tx = ty = Infinity;
        break;
      }
      tx = Math.max(tx, Math.abs(v.dot(right)) / z);
      ty = Math.max(ty, Math.abs(v.dot(up)) / z);
    }
    const aspect = this.hooks.camera.aspect;
    const free = this._freeArea();
    const half = Math.atan(Math.max(ty / free.fracY, tx / (aspect * free.fracX)) * 1.2);
    const fov = Math.min(Math.max((2 * half) / DEG, 3), 100);
    // Turn away a little so the group sits in the middle of the space the panels leave.
    const yaw = Math.atan(free.ndcX * Math.tan((fov * DEG) / 2) * aspect);
    const pitch = -Math.atan(free.ndcY * Math.tan((fov * DEG) / 2));
    const quat = new THREE.Quaternion()
      .setFromRotationMatrix(new THREE.Matrix4().makeBasis(right, up, centre.clone().negate()))
      .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw))
      .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), pitch));
    this.hooks.flyToView({ pos: earth, quat, fov, target: null, earthView: true });
  }

  // From the side: look along the direction in which the group is thinnest, so its
  // real depth shows, with the Sun included for reference.
  view3D() {
    const g = this.active;
    if (!g) return;
    this._setViewMode('3d');
    panels.peek('groups');
    $('group-hint').textContent = isSheetMode() ? '' : 'Right drag to orbit the group, scroll to zoom.';
    const pts = this._framePoints(g);
    const sun = new THREE.Vector3(0, 0, 0);
    const near = pts.some((p) => p.length() < 1e-3);
    const all = near ? pts : [...pts, sun];
    const c = all.reduce((s, p) => s.add(p), new THREE.Vector3()).divideScalar(all.length);
    const cov = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (const p of all) {
      const d = [p.x - c.x, p.y - c.y, p.z - c.z];
      for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) cov[i][j] += d[i] * d[j];
    }
    const [e0, , e2] = eigen3(cov);
    const right = e0.vec.clone(), fwd = e2.vec.clone();
    const upOf = () => new THREE.Vector3().crossVectors(fwd.clone().negate(), right).normalize();
    // Keep galactic north roughly up, and the Sun on the right.
    if (upOf().z < 0) fwd.negate();
    if (sun.clone().sub(c).dot(right) < 0) {
      right.negate();
      fwd.negate();
    }
    const up = upOf();
    const cam = this.hooks.camera;
    const free = this._freeArea();
    const tanV0 = Math.tan((60 * DEG) / 2), tanV = tanV0 * free.fracY, tanH = tanV0 * cam.aspect * free.fracX;
    let dist = 0;
    for (const p of all) {
      const d = p.clone().sub(c);
      const depth = d.dot(fwd); // positive = farther from the camera
      const need = Math.max(Math.abs(d.dot(right)) / tanH, Math.abs(d.dot(up)) / tanV) * 1.25 - depth;
      dist = Math.max(dist, need);
    }
    dist = Math.max(dist, 1e-3);
    // Shift so the group sits in the middle of the space the panels leave.
    const pos = c
      .clone()
      .addScaledVector(fwd, -dist)
      .addScaledVector(right, -free.ndcX * tanV0 * cam.aspect * dist)
      .addScaledVector(up, -free.ndcY * tanV0 * dist);
    const quat = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(right, up, fwd.clone().negate()));
    this.hooks.flyToView({ pos: pos.toArray(), quat, fov: 60, target: { pos: c.toArray(), radius: 0 }, earthView: false });
  }

  // Screen space hit test for members that are not in the catalogue (pulsars, black holes).
  pick(px, py, camera, cam) {
    const g = this.active;
    if (!g) return -1;
    const v = new THREE.Vector3();
    let best = -1, bestD = 14;
    g.members.forEach((m, i) => {
      if (m.ref) return;
      v.set(m.p[0] - cam[0], m.p[1] - cam[1], m.p[2] - cam[2]).applyMatrix4(camera.matrixWorldInverse);
      if (v.z >= 0) return;
      v.applyMatrix4(camera.projectionMatrix);
      const d = Math.hypot((v.x * 0.5 + 0.5) * innerWidth - px, (1 - (v.y * 0.5 + 0.5)) * innerHeight - py);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    return best;
  }

  noteFor(obj) {
    const g = this.active;
    if (!g || !obj) return null;
    const m = g.members.find((x) => x.ref && x.ref.layer === obj.layer && x.ref.node === obj.node && x.ref.i === obj.i);
    return m?.note ? { group: g.title, note: m.note } : null;
  }
}

export { KIND_LABEL as GROUP_KIND_LABEL };

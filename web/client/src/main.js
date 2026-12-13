import * as THREE from 'three';
import { Fetcher } from './fetcher.js';
import { P2P } from './p2p.js';
import { LayerLOD } from './lod.js';
import { buildStarMesh } from './stars.js';
import { buildExtendedMesh, KIND_LABEL } from './extended.js';
import { createMilkyWay } from './milkyway.js';
import { FlightControls } from './controls.js';
import { SystemView, estimateRadiusRsun } from './system.js';
import { keyForPoint, FLAG_HAS_PLANETS } from './tiles.js';
import { apparentMag } from './shaders.js';
import { formatDistance, formatBytes, setupUI } from './ui.js';
import { createGround, earthPosition, observerFrame } from './sky.js';

const PC_PER_AU = 4.84813681109536e-6;
const PC_PER_RSUN = 2.25461e-8;
const SYSTEM_RANGE_PC = 0.05;

async function loadMeta(status) {
  for (;;) {
    try {
      const res = await fetch('/api/meta');
      if (res.ok) return res.json();
      status(res.status === 503 ? 'Waiting for the collector to finish its first build...' : `Server error ${res.status}`);
    } catch {
      status('Cannot reach the server, retrying...');
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
}

async function main() {
  const ui = setupUI();
  const meta = await loadMeta(ui.status);
  ui.status('');

  const renderer = new THREE.WebGLRenderer({ antialias: false, logarithmicDepthBuffer: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setSize(innerWidth, innerHeight);
  renderer.setClearColor(0x000000);
  document.getElementById('app').appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, innerWidth / innerHeight, 1e-14, 1e12);

  const shared = {
    uStarMagLimit: { value: ui.settings.starLimit },
    uExtMagLimit: { value: ui.settings.extLimit },
    uExposure: { value: ui.settings.exposure },
    uPixelScale: { value: 1 },
    uNearFade: { value: 2e-7 },
    uHide: { value: new THREE.Vector4(0, 0, 0, 999) },
    // Camera position split into float32 high + low parts (see tiles.splitHiLo).
    uCamHi: { value: new THREE.Vector3() },
    uCamLo: { value: new THREE.Vector3() },
  };
  const resize = () => {
    renderer.setSize(innerWidth, innerHeight);
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    shared.uPixelScale.value = (innerHeight * renderer.getPixelRatio()) / 2 / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  };
  addEventListener('resize', resize);
  resize();

  const fetcher = new Fetcher(meta.build);
  let p2p = null;
  if (meta.p2p?.enabled && window.isSecureContext) {
    p2p = new P2P({ build: meta.build, iceServers: meta.p2p.iceServers, provider: fetcher });
    fetcher.p2p = p2p;
    p2p.start();
  }

  const layers = {};
  if (meta.layers.extended) {
    layers.extended = new LayerLOD({
      name: 'extended', meta: meta.layers.extended, fetcher, scene, buildMesh: buildExtendedMesh, shared,
      magLimit: () => shared.uExtMagLimit.value, sizeFactor: 0.6, budget: 600_000,
    });
  }
  if (meta.layers.stars) {
    layers.stars = new LayerLOD({
      name: 'stars', meta: meta.layers.stars, fetcher, scene, buildMesh: buildStarMesh, shared,
      magLimit: () => shared.uStarMagLimit.value, sizeFactor: 6, budget: ui.settings.budget,
    });
  }

  const milkyWay = createMilkyWay(shared);
  scene.add(milkyWay);
  const system = new SystemView(scene, shared);
  const controls = new FlightControls(camera, renderer.domElement);

  // Start a few AU above the Sun looking towards the galactic centre, unless the URL says otherwise.
  controls.position = [0, -2.5e-5, 1.2e-5];
  controls.lookAt([8178, 0, 0]);
  ui.restoreView(controls);

  let simTime = ui.simTime();
  const objectCache = new Map();
  async function getObject(layer, key, i) {
    const id = `${layer}/${key}/${i}`;
    if (!objectCache.has(id)) {
      objectCache.set(
        id,
        fetch(`/api/${meta.build}/object/${layer}/${key}/${i}`).then((r) => (r.ok ? r.json() : null)),
      );
    }
    return objectCache.get(id);
  }

  // ---------------------------------------------------------------- selection
  let selected = null;
  async function select(obj, fly = false) {
    selected = obj;
    ui.showObject(obj, {
      kindLabel: obj.layer === 'extended' ? KIND_LABEL[obj.kind] || 'Deep sky object' : 'Star',
      distSun: Math.hypot(obj.x, obj.y, obj.z),
      onFly: () => flyToObject(obj),
    });
    controls.target = { pos: [obj.x, obj.y, obj.z], radius: objectRadius(obj) };
    if (fly) flyToObject(obj);
  }
  function objectRadius(obj) {
    if (obj.layer === 'extended') return obj.radius || 1;
    return (obj.radius || estimateRadiusRsun(obj.absmag, obj.teff)) * PC_PER_RSUN;
  }
  function flyToObject(obj) {
    let stop;
    if (obj.layer === 'extended') stop = (obj.radius || 1) * 3.5;
    else if (obj.planets?.length) stop = Math.max(...obj.planets.map((p) => p.a_au || 1)) * 2.8 * PC_PER_AU;
    else stop = Math.max(objectRadius(obj) * 40, 3 * PC_PER_AU);
    controls.flyTo([obj.x, obj.y, obj.z], stop, objectRadius(obj));
  }

  // Home: back to the Sun, framed to show the planets.
  async function goHome() {
    const res = await fetch('/api/search?q=sun').then((r) => r.json()).catch(() => null);
    const hit = res?.results.find((r) => r.source === 'solar');
    const obj = hit && (await getObject(hit.layer, hit.node, hit.i));
    if (obj) {
      select(obj, false);
      controls.flyTo([obj.x, obj.y, obj.z], 45 * PC_PER_AU, objectRadius(obj));
    } else {
      controls.flyTo([0, 0, 0], 45 * PC_PER_AU, 0);
    }
  }
  document.getElementById('home-btn').addEventListener('click', goHome);
  addEventListener('keydown', (e) => {
    if (e.code === 'KeyH' && e.target.tagName !== 'INPUT') goHome();
  });

  // Sky from here: stand on Earth at the user's location and look south, 25 degrees up.
  const ground = createGround();
  scene.add(ground);
  let observer = null; // {lat, lon, pos}
  const skyBtn = document.getElementById('sky-btn');
  function placeObserver() {
    if (!observer) return;
    const { zenith, north } = observerFrame(observer.lat, observer.lon, simTime);
    observer.pos = earthPosition(observer.sun, simTime);
    const dir = north.clone().negate().multiplyScalar(Math.cos(25 * Math.PI / 180)).addScaledVector(zenith, Math.sin(25 * Math.PI / 180));
    const m = new THREE.Matrix4().lookAt(new THREE.Vector3(), dir, zenith);
    controls.flight = null;
    controls.target = null;
    controls.position = [...observer.pos];
    controls.quat.setFromRotationMatrix(m);
    controls.zoomDist = 2e-8;
    ground.material.uniforms.uZenith.value.copy(zenith);
    ground.visible = true;
    skyBtn.classList.add('active');
  }
  function leaveObserver() {
    observer = null;
    ground.visible = false;
    skyBtn.classList.remove('active');
  }
  skyBtn.addEventListener('click', () => {
    if (observer) return leaveObserver();
    if (!navigator.geolocation) return ui.status('Location is not available in this browser');
    ui.status('Finding your location...');
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        ui.status('');
        const res = await fetch('/api/search?q=sun').then((r) => r.json()).catch(() => null);
        const hit = res?.results.find((r) => r.source === 'solar');
        const sun = hit && (await getObject(hit.layer, hit.node, hit.i));
        if (!sun) return ui.status('The Sun is missing from the data, so Earth cannot be placed');
        selected = null;
        ui.showObject(null);
        observer = { lat: pos.coords.latitude, lon: pos.coords.longitude, sun };
        placeObserver();
      },
      (err) => {
        ui.status(`Could not get your location: ${err.message}`);
        setTimeout(() => ui.status(''), 4000);
      },
      { enableHighAccuracy: false, timeout: 15000, maximumAge: 600000 },
    );
  });
  ui.onDateChange = () => {
    simTime = ui.simTime();
    placeObserver();
  };

  // Stars currently drawn on screen (in view and above the brightness cut-off).
  const frustum = new THREE.Frustum();
  let onScreen = 0;
  function countOnScreen(cam) {
    if (!layers.stars) return 0;
    camera.updateMatrixWorld();
    frustum.setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    const cutoff = shared.uStarMagLimit.value + 2.5 * Math.log10(shared.uExposure.value / 0.015);
    const v = new THREE.Vector3();
    const box = new THREE.Box3();
    let n = 0;
    for (const node of layers.stars.nodes.values()) {
      if (!node.mesh || !node.mesh.visible) continue;
      const c = node.center, h = node.half;
      box.min.set(c[0] - h - cam[0], c[1] - h - cam[1], c[2] - h - cam[2]);
      box.max.set(c[0] + h - cam[0], c[1] + h - cam[1], c[2] + h - cam[2]);
      if (!frustum.intersectsBox(box)) continue;
      const p = node.tile.positions, mag = node.tile.absmag;
      for (let i = 0, j = 0; i < mag.length; i++, j += 3) {
        const x = p[j] - cam[0], y = p[j + 1] - cam[1], z = p[j + 2] - cam[2];
        const d2 = x * x + y * y + z * z;
        if (mag[i] + 2.5 * Math.log10(Math.max(d2, 1e-24) / 100) > cutoff) continue;
        if (ground.visible && x * ground.material.uniforms.uZenith.value.x + y * ground.material.uniforms.uZenith.value.y + z * ground.material.uniforms.uZenith.value.z < 0) continue;
        if (frustum.containsPoint(v.set(x, y, z))) n++;
      }
    }
    return n;
  }

  ui.onSearchPick = async (r) => {
    const obj = await getObject(r.layer, r.node, r.i);
    if (obj) select(obj, true);
  };

  // Click picking: brightest visible object near the cursor.
  renderer.domElement.addEventListener('pointerup', async (e) => {
    if (controls.moved > 5) return;
    const hit = pick(e.clientX, e.clientY);
    if (!hit) {
      selected = null;
      controls.target = null;
      ui.showObject(null);
      return;
    }
    const obj = await getObject(hit.layer, hit.node.key, hit.i);
    if (obj) select(obj, e.detail >= 2);
  });

  function pick(px, py) {
    const cam = controls.position;
    if (observer && Math.hypot(cam[0] - observer.pos[0], cam[1] - observer.pos[1], cam[2] - observer.pos[2]) > 1e-6) leaveObserver();
    {
      const hx = Math.fround(cam[0]), hy = Math.fround(cam[1]), hz = Math.fround(cam[2]);
      shared.uCamHi.value.set(hx, hy, hz);
      shared.uCamLo.value.set(cam[0] - hx, cam[1] - hy, cam[2] - hz);
    }
    const m = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements;
    const w = innerWidth, h = innerHeight;
    let best = null;
    let bestScore = Infinity;
    for (const [name, lod] of Object.entries(layers)) {
      const limit = name === 'stars' ? shared.uStarMagLimit.value : shared.uExtMagLimit.value;
      for (const o of lod.visibleObjects(cam)) {
        const cw = m[3] * o.x + m[7] * o.y + m[11] * o.z + m[15];
        if (cw <= 0) continue;
        const sx = ((m[0] * o.x + m[4] * o.y + m[8] * o.z + m[12]) / cw * 0.5 + 0.5) * w;
        const sy = (1 - ((m[1] * o.x + m[5] * o.y + m[9] * o.z + m[13]) / cw * 0.5 + 0.5)) * h;
        const dpx = Math.hypot(sx - px, sy - py);
        if (dpx > 24) continue;
        const mag = apparentMag(o.absmag, Math.hypot(o.x, o.y, o.z));
        if (mag > limit + 1) continue;
        const score = dpx + (mag - limit) * 2.5;
        if (score < bestScore) {
          bestScore = score;
          best = { layer: name, node: o.node, i: o.i };
        }
      }
    }
    return best;
  }

  // ---------------------------------------------------------------- loop
  let last = performance.now();
  let lastSlow = 0;
  let systemCheck = 0;
  const v = new THREE.Vector3();

  function frame(now) {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    shared.uStarMagLimit.value = ui.settings.starLimit;
    shared.uExtMagLimit.value = ui.settings.extLimit;
    shared.uExposure.value = ui.settings.exposure;
    if (layers.stars) layers.stars.budget = ui.settings.budget;

    // Speed reference: nearest thing we know about.
    let nearest = Math.min(layers.stars?.nearest ?? Infinity, (layers.extended?.nearest ?? Infinity) * 0.5);
    if (system.active) {
      for (const b of system.bodies) {
        v.copy(b.mesh.position).add(system.group.position);
        nearest = Math.min(nearest, Math.max(v.length(), b.mesh.userData.radius * 2));
      }
    }
    controls.nearest = Number.isFinite(nearest) ? nearest : Math.max(1, Math.hypot(...controls.position) * 0.1);
    controls.update(dt);
    const cam = controls.position;

    for (const lod of Object.values(layers)) lod.update(cam, now);
    milkyWay.update(cam, camera);
    if (ground.visible) ground.update(camera);

    if (now - systemCheck > 400 && layers.stars) {
      systemCheck = now;
      const near = layers.stars.nearestObject(cam, SYSTEM_RANGE_PC);
      if (near) {
        getObject('stars', near.node.key, near.i).then((o) => {
          if (o && Math.hypot(o.x - cam[0], o.y - cam[1], o.z - cam[2]) < SYSTEM_RANGE_PC * 1.5) system.show(o);
        });
      } else if (system.active) {
        const o = system.object;
        if (Math.hypot(o.x - cam[0], o.y - cam[1], o.z - cam[2]) > SYSTEM_RANGE_PC * 2) system.clear();
      }
    }
    system.update(cam, simTime, shared.uPixelScale.value / renderer.getPixelRatio(), !ground.visible);

    if (p2p) {
      const starsMeta = meta.layers.stars;
      if (starsMeta) p2p.setCell(keyForPoint(cam, starsMeta.root_half, 10));
    }

    renderer.render(scene, camera);

    const labels = [];
    if (selected) labels.push({ name: selected.name, pos: [selected.x - cam[0], selected.y - cam[1], selected.z - cam[2]], cls: 'sel' });
    for (const l of system.labels(cam, simTime)) labels.push({ ...l, cls: 'planet' });
    ui.drawLabels(labels, camera);

    if (now - lastSlow > 500) {
      lastSlow = now;
      onScreen = countOnScreen(cam);
      ui.hud({
        position: formatDistance(Math.hypot(...cam)),
        speed: formatDistance((controls.zoomDist ?? controls.nearest) * controls.speedFactor) + '/s',
        onScreen,
        customDate: ui.settings.dateMs != null,
        stars: layers.stars?.visiblePoints ?? 0,
        extended: layers.extended?.visiblePoints ?? 0,
        tiles: (layers.stars?.visibleNodes ?? 0) + (layers.extended?.visibleNodes ?? 0),
        server: formatBytes(fetcher.stats.bytesFromServer),
        peersBytes: p2p ? formatBytes(p2p.stats.bytesFromPeers) : 'off',
        peers: p2p ? p2p.stats.peers : 0,
        served: p2p ? formatBytes(p2p.stats.bytesServed) : '0 B',
        simTime,
        system: system.active ? system.object.name : null,
      });
      ui.saveView(controls);
      if (selected) {
        ui.scale(Math.hypot(selected.x - cam[0], selected.y - cam[1], selected.z - cam[2]), camera.fov, selected.name);
      } else {
        ui.scale(controls.zoomDist ?? controls.nearest, camera.fov, '');
      }
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  window.__starmap = { goHome, controls, layers, fetcher, system, renderer, scene, camera, select, getObject, flyToObject, shared, ui };
}

main();

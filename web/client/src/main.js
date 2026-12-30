import * as THREE from 'three';
import { Fetcher } from './fetcher.js';
import { TileCache } from './tilecache.js';
import { Prefetcher } from './prefetch.js';
import { P2P } from './p2p.js';
import { LayerLOD } from './lod.js';
import { buildStarMesh, faintestDrawn } from './stars.js';
import { buildExtendedMesh, KIND_LABEL } from './extended.js';
import { createMilkyWay } from './milkyway.js';
import { FlightControls } from './controls.js';
import { SystemView, estimateRadiusRsun } from './system.js';
import { keyForPoint, FLAG_HAS_PLANETS } from './tiles.js';
import { apparentMag } from './shaders.js';
import { formatDistance, formatBytes, setupUI } from './ui.js';
import { createGround, earthPosition, icrsToGal, observerFrame } from './sky.js';
import { skyFraction } from './coverage.js';
import { LoadProgress } from './progress.js';
import { StarGroups, GROUP_KIND_LABEL } from './groups.js';
import { setupNav } from './nav.js';
import { azAlt, quatFromAzAlt } from './gyro.js';
import { createPost } from './post.js';

const PC_PER_AU = 4.84813681109536e-6;
const PC_PER_RSUN = 2.25461e-8;
const SYSTEM_RANGE_PC = 0.05;

// Automatic detail: start at roughly naked eye depth and keep loading fainter stars
// while the frame rate and memory allow.
const START_DEPTH = 9;
const MAX_DEPTH = 25;
const POINT_BUDGET = (navigator.deviceMemory ?? 4) >= 8 ? 6_000_000 : (navigator.deviceMemory ?? 4) <= 2 ? 1_500_000 : 3_000_000;
// Auto exposure aims for about this many full brightness stars over the whole sky
// (about 2,500 on a 1000x650 screen at the default field of view).  It is computed
// over the whole sky, not the screen, so turning the camera never changes it.
const SKY_BRIGHT_TARGET = 23000;
// 3D stars kept on hand around the camera while a view from Earth draws the sky layer.
const BACKGROUND_STARS = 150_000;
// Radius of the sphere the sky layer's stars sit on (SKY_RADIUS_PC in the collector's octree.py).
const SKY_RADIUS_PC = 10;
// Where the collector puts the members of the LMC and SMC (CLOUDS in its gaia_mc.py).
const CLOUD_DISTANCES_PC = [49590, 62440];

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
  // Everything is drawn in scene linear HDR and developed by the post chain.
  const post = createPost(renderer);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, innerWidth / innerHeight, 1e-14, 1e12);

  const shared = {
    // Brightness reference (auto exposure): stars at this apparent magnitude draw at full intensity.
    uStarMagLimit: { value: 8.5 },
    uExtMagLimit: { value: 15 },
    uExposure: { value: 1 },
    // Faintest magnitude loaded so far (grows while the view is idle), and the intensity
    // of the faintest dots, lowered when the screen is crowded so it never washes out.
    uLoadLimit: { value: START_DEPTH },
    // Extra depth while zoomed in with a narrow field of view (telescope mode).
    uZoomBoost: { value: 0 },
    uFloor: { value: 0.3 },
    uPixelScale: { value: 1 },
    // Star images are sized in CSS pixels; the largest sprite the GPU allows caps the glare.
    uDpr: { value: 1 },
    uMaxPoint: { value: renderer.getContext().getParameter(renderer.getContext().ALIASED_POINT_SIZE_RANGE)[1] },
    uNearFade: { value: 2e-7 },
    uHide: { value: new THREE.Vector4(0, 0, 0, 999) },
    // Camera position split into float32 high + low parts (see tiles.splitHiLo).
    uCamHi: { value: new THREE.Vector3() },
    uCamLo: { value: new THREE.Vector3() },
    // Most raymarch steps through a galaxy or nebula volume (volume.js).
    volumeSteps: post.tier === 'high' ? 40 : 24,
  };
  const resize = () => {
    renderer.setSize(innerWidth, innerHeight);
    post.setSize();
    shared.uDpr.value = renderer.getPixelRatio();
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    shared.uPixelScale.value = (innerHeight * renderer.getPixelRatio()) / 2 / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  };
  addEventListener('resize', resize);
  resize();

  const cache = new TileCache();
  await cache.ready;
  const fetcher = new Fetcher(meta.build, cache);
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
      magLimit: () => Math.max(15, shared.uLoadLimit.value + 6.5) + shared.uZoomBoost.value, sizeFactor: 0.6, budget: 600_000,
    });
  }
  if (meta.layers.stars) {
    layers.stars = new LayerLOD({
      name: 'stars', meta: meta.layers.stars, fetcher, scene, buildMesh: buildStarMesh, shared,
      magLimit: () => shared.uLoadLimit.value + shared.uZoomBoost.value, maxMag: () => MAX_DEPTH + shared.uZoomBoost.value, sizeFactor: 6, budget: POINT_BUDGET,
      // Maxwell's call: always draw whatever is loaded, also where that lets the cubes of
      // loaded tiles show as denser patches.  `cut: true` hides those instead.
      cut: false,
      // Except in the Magellanic Clouds: a thin sheet of stars at one distance, which the
      // cubes cut into a glaring patchwork.  They are drawn to one even depth.
      shells: CLOUD_DISTANCES_PC,
    });
  }

  // Stars whose distance nobody has measured: only their direction and brightness are
  // known, so they are drawn only when looking out from Earth (Sky from here, From Earth).
  // Their tiles hold directions on a 10 pc sphere with apparent magnitudes, which the
  // star shader then draws exactly as seen from the Sun.
  // Newer builds put every star in that layer, sorted by brightness as seen from Earth
  // (skyAll).  Views from Earth then draw it alone: each tile holds exactly the next
  // brightest stars of its patch of sky.
  const skyAll = !!meta.layers.sky?.all_stars;
  if (meta.layers.sky) {
    layers.sky = new LayerLOD({
      name: 'sky', meta: meta.layers.sky, fetcher, scene, buildMesh: buildStarMesh, shared,
      magLimit: () => shared.uLoadLimit.value + shared.uZoomBoost.value, maxMag: () => MAX_DEPTH + shared.uZoomBoost.value, sizeFactor: 6,
      budget: skyAll ? POINT_BUDGET : POINT_BUDGET / 2,
      // Draw one even depth over the whole sky.  Tiles that clip just a corner of the sphere
      // hold far fainter stars than their neighbours and showed up as bright triangles.
      cut: true, shell: SKY_RADIUS_PC,
    });
  }
  const fromEarth = () => !!(observer || earthView);
  // The star layers on screen right now.
  const starLods = () => {
    if (!fromEarth()) return layers.stars ? [layers.stars] : [];
    return (skyAll ? [layers.sky] : [layers.stars, layers.sky]).filter(Boolean);
  };
  const sumStars = (f) => starLods().reduce((n, l) => n + f(l), 0);

  // Fill the browser cache around home in the background whenever the viewer is idle.
  const prefetcher = new Prefetcher({ fetcher, cache, meta, sky: skyAll });

  const milkyWay = createMilkyWay(shared, post.tier);
  scene.add(milkyWay);
  const system = new SystemView(scene, shared);
  const controls = new FlightControls(camera, renderer.domElement);
  controls.onFovChange = resize;
  // Turning a phone on its side changes how wide the view may be.
  addEventListener('resize', () => {
    if (!controls.fovZoom || camera.fov <= controls.fovLimit()) return;
    camera.fov = controls.fovLimit();
    resize();
  });

  // The 3D view starts a few AU above the Sun looking towards the galactic centre.
  controls.position = [0, -2.5e-5, 1.2e-5];
  controls.lookAt([8178, 0, 0]);
  // Where "3D" goes: that spot, or the last place in space before looking from Earth.
  let spaceView = { pos: [...controls.position], quat: controls.quat.clone() };
  const rememberSpace = () => {
    if (!fromEarth() && !controls.flight) spaceView = { pos: [...controls.position], quat: controls.quat.clone() };
  };
  // The app opens looking out from Earth (see openEarthView) unless the URL names a place in space.
  const restored = ui.restoreView(controls);
  controls.fovZoom = restored !== 'space';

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
    if (obj.layer === 'sky' && obj.dist_pc == null) {
      // Direction only: there is nowhere to fly to or orbit around.
      ui.showObject(obj, { group: groups.noteFor(obj), kindLabel: 'Star, distance not measured' });
      controls.target = null;
      return;
    }
    ui.showObject(obj, {
      group: groups.noteFor(obj),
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

  let sunFound = null;
  async function getSun() {
    if (sunFound) return sunFound;
    const res = await fetch('/api/search?q=sun').then((r) => r.json()).catch(() => null);
    const hit = res?.results?.find((r) => r.source === 'solar');
    const sun = hit ? await getObject(hit.layer, hit.node, hit.i).catch(() => null) : null;
    if (sun) sunFound = sun;
    return sun;
  }

  // Home: back to the Sun, framed to show the planets.
  async function goHome() {
    const obj = await getSun();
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
  const spaceBtn = document.getElementById('space-btn');
  // keepView: the date changed while standing here, so keep facing the same compass
  // direction and height above the horizon (the ground does not move, the sky does).
  function placeObserver(keepView = false) {
    if (!observer) return;
    const view = (keepView && observer.frame && azAlt(controls.quat, observer.frame)) || { az: 180, alt: 25 };
    const frame = observerFrame(observer.lat, observer.lon, simTime);
    const { zenith, north } = frame;
    observer.frame = frame;
    observer.pos = earthPosition(observer.sun, simTime);
    controls.flight = null;
    controls.target = null;
    controls.position = [...observer.pos];
    quatFromAzAlt(view.az, view.alt, frame, controls.quat);
    controls.zoomDist = 2e-8;
    controls.fovZoom = true;
    controls.upAxis = zenith.clone();
    ground.material.uniforms.uZenith.value.copy(zenith);
    ground.material.uniforms.uNorth.value.copy(north);
    ground.visible = true;
  }
  function leaveObserver() {
    observer = null;
    controls.fovZoom = false;
    controls.upAxis = null;
    if (camera.fov !== 60) {
      camera.fov = 60;
      resize();
    }
    ground.visible = false;
  }
  // Stand at the user's location.  `keepView` keeps facing the same part of the sky if it is up.
  function standAt(coords, sun, keepView = false) {
    rememberSpace();
    leaveEarthView();
    selected = null;
    ui.showObject(null);
    observer = { lat: coords.latitude, lon: coords.longitude, sun };
    if (keepView) {
      const frame = observerFrame(observer.lat, observer.lon, simTime);
      if (azAlt(controls.quat, frame).alt > 0) observer.frame = frame;
    }
    placeObserver(keepView);
  }
  const locate = () =>
    new Promise((resolve, reject) => {
      if (!navigator.geolocation) return reject(new Error('Location is not available in this browser'));
      navigator.geolocation.getCurrentPosition((pos) => resolve(pos.coords), (err) => reject(new Error(`Could not get your location: ${err.message}`)), {
        enableHighAccuracy: false, timeout: 15000, maximumAge: 600000,
      });
    });
  skyBtn.addEventListener('click', async () => {
    if (observer) return placeObserver(); // already there: face south again
    let problem = '';
    ui.status('Finding your location...');
    try {
      const coords = await locate();
      const sun = await getSun();
      if (sun) standAt(coords, sun);
      else problem = 'The Sun is missing from the data, so Earth cannot be placed';
    } catch (err) {
      problem = err.message;
    }
    ui.status(problem);
    if (!problem) return;
    setTimeout(() => ui.status(''), 4000);
    // Without a location there is no horizon, but the sky from Earth still works.
    if (!fromEarth()) openEarthView(await earthNow());
  });
  // Star groups, and their "From Earth" view: looking out from the centre of the Earth
  // with no ground, scroll zooming like a telescope until the camera moves away.
  let earthView = null; // {pos}
  function leaveEarthView() {
    if (!earthView) return;
    earthView = null;
    controls.fovZoom = false;
    controls.maxFov = 0;
    // A flight that animates the field of view takes care of it.
    if (camera.fov !== 60 && controls.flight?.fov1 == null) {
      camera.fov = 60;
      resize();
    }
  }
  async function earthNow() {
    const sun = await getSun();
    return sun ? earthPosition(sun, simTime) : [0, 0, 0];
  }
  function enterEarthView(pos) {
    earthView = { pos: [...pos] };
    controls.fovZoom = true;
    controls.maxFov = camera.fov;
  }
  // The sky from Earth at once, without a flight: straight away from the Sun (the middle of
  // the midnight sky) with celestial north up, or in the direction `quat` looks.
  function openEarthView(pos, quat = null) {
    rememberSpace();
    selected = null;
    ui.showObject(null);
    controls.flight = null;
    controls.target = null;
    controls.position = [...pos];
    if (quat) controls.quat.copy(quat);
    else {
      // The Sun sits at the origin, so Earth's own position points away from it.
      const away = new THREE.Vector3(...pos).normalize();
      if (!away.lengthSq()) away.set(1, 0, 0);
      controls.quat.setFromRotationMatrix(new THREE.Matrix4().lookAt(new THREE.Vector3(), away, icrsToGal([0, 0, 1])));
    }
    enterEarthView(pos);
  }
  function flyToView(v) {
    rememberSpace();
    if (observer) leaveObserver();
    selected = null;
    ui.showObject(null);
    controls.flyToView({
      ...v,
      onDone: () => {
        if (v.earthView) enterEarthView(v.pos);
        // No zoom distance of its own: speed and scroll follow the surroundings again.
        else if (!v.target) controls.zoomDist = null;
      },
    });
    controls.flight.toEarth = v.earthView;
    leaveEarthView();
  }
  spaceBtn.addEventListener('click', () => {
    if (!fromEarth() && !controls.flight?.toEarth) return;
    // With a star group on show, 3D means that group from the side.
    if (groups.active) groups.view3D();
    else flyToView({ ...spaceView, fov: 60 });
  });
  const groups = new StarGroups(scene, {
    build: meta.build,
    camera,
    earthPosition: earthNow,
    flyToView,
    async select(ref, fly) {
      const obj = await getObject(ref.layer, ref.node, ref.i);
      if (obj) select(obj, fly);
    },
    showMember(m, g, fly) {
      selected = { name: m.n, x: m.p[0], y: m.p[1], z: m.p[2] };
      controls.target = { pos: [...m.p], radius: 0 };
      ui.showGroupMember(m, g, GROUP_KIND_LABEL[m.k] || 'Object', () => flyToPoint(m.p));
      if (fly) flyToPoint(m.p);
    },
  });
  function flyToPoint(p) {
    const d = Math.hypot(p[0] - controls.position[0], p[1] - controls.position[1], p[2] - controls.position[2]);
    controls.flyTo([...p], Math.max(Math.hypot(...p) * 0.02, Math.min(d * 0.1, 1)), 0);
  }

  // The object card was closed by hand: drop the selection with it.
  ui.onInfoClose = () => {
    selected = null;
    controls.target = null;
  };

  // Thumbstick, sky compass, gyro mode and the gesture coach.
  setupNav({ controls, camera, ui, getFrame: () => (observer ? observerFrame(observer.lat, observer.lon, simTime) : null) });

  ui.onDateChange = () => {
    simTime = ui.simTime();
    placeObserver(true);
    // Earth moves along its orbit; so does the view from it.
    if (earthView) {
      const view = earthView;
      earthNow().then((pos) => {
        if (earthView !== view || controls.flight) return;
        controls.position = [...pos];
        view.pos = pos;
      });
    }
  };

  // Stars on screen (for the HUD): every star the shader draws inside the view, however
  // faint, counted with the shader's own rule.
  const frustum = new THREE.Frustum();
  let onScreen = 0;
  function countOnScreen(cam) {
    camera.updateMatrixWorld();
    frustum.setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    const zen = ground.material.uniforms.uZenith.value;
    const v = new THREE.Vector3();
    const box = new THREE.Box3();
    let n = 0;
    for (const lod of starLods()) {
      const cutoffFor = (shown) => faintestDrawn({
        magLimit: shared.uStarMagLimit.value, exposure: shared.uExposure.value, floor: shared.uFloor.value, shown,
      });
      const cutoff = cutoffFor(lod.shown), shellCutoff = cutoffFor(lod.even);
      for (const node of lod.nodes.values()) {
        if (!node.mesh || !node.mesh.visible) continue;
        const c = node.center, h = node.half;
        box.min.set(c[0] - h - cam[0], c[1] - h - cam[1], c[2] - h - cam[2]);
        box.max.set(c[0] + h - cam[0], c[1] + h - cam[1], c[2] + h - cam[2]);
        if (!frustum.intersectsBox(box)) continue;
        const p = node.tile.positions, mag = node.tile.absmag, shell = node.tile.shell;
        for (let i = 0, j = 0; i < mag.length; i++, j += 3) {
          const x = p[j] - cam[0], y = p[j + 1] - cam[1], z = p[j + 2] - cam[2];
          const d2 = x * x + y * y + z * z;
          if (d2 < 1e-14) continue; // the star the camera sits at (drawn by the system view)
          const m = mag[i] + 2.5 * Math.log10(Math.max(d2, 1e-24) / 100);
          if (m > (shell?.[i] ? shellCutoff : cutoff)) continue;
          if (ground.visible && x * zen.x + y * zen.y + z * zen.z < 0) continue;
          if (!frustum.containsPoint(v.set(x, y, z))) continue;
          n++;
        }
      }
    }
    return n;
  }

  // Deep sky objects visible on screen, using the same rules as their shader.
  function countExtendedOnScreen(cam) {
    if (!layers.extended) return 0;
    const ref = shared.uExtMagLimit.value;
    const pxScale = shared.uPixelScale.value / renderer.getPixelRatio();
    const zen = ground.material.uniforms.uZenith.value;
    const v = new THREE.Vector3();
    let n = 0;
    for (const node of layers.extended.nodes.values()) {
      if (!node.mesh || !node.mesh.visible) continue;
      const t = node.tile, p = t.positions;
      for (let i = 0, j = 0; i < t.count; i++, j += 3) {
        const k = t.kind[2 * i];
        if (k === 6 || k > 16) continue;
        const x = p[j] - cam[0], y = p[j + 1] - cam[1], z = p[j + 2] - cam[2];
        const d = Math.hypot(x, y, z);
        const flux = Math.pow(2, -1.3287712 * (apparentMag(t.absmag[i], d) - ref));
        const rpx = (t.radius[i] / Math.max(d, 1e-9)) * pxScale;
        if (flux < 0.003 || (flux < 0.01 && rpx < 2)) continue;
        if (ground.visible && x * zen.x + y * zen.y + z * zen.z < 0) continue;
        if (frustum.containsPoint(v.set(x, y, z)) || rpx > 50) n++;
      }
    }
    return n;
  }

  // Auto exposure and auto depth.
  let fps = 60;
  let depthTick = 0;
  let slowTick = 0;
  let exposureGoal = shared.uStarMagLimit.value;
  let expRef = exposureGoal;
  let deepestLoaded = shared.uLoadLimit.value;
  let floorGoal = shared.uFloor.value;
  const HIST_MIN = -10, HIST_STEP = 0.25, HIST_N = 160;
  const hist = new Float64Array(HIST_N);
  // Whole sky magnitude histogram of the loaded stars (sampled), independent of where the camera points.
  function updateExposureGoal(cam) {
    const lods = starLods();
    if (!lods.length) return;
    deepestLoaded = Math.max(deepestLoaded, shared.uLoadLimit.value);
    hist.fill(0);
    const total = Math.max(1, sumStars((l) => l.visiblePoints));
    const stride = Math.max(1, Math.floor(total / 400_000));
    const zen = ground.material.uniforms.uZenith.value;
    for (const [lod, node] of lods.flatMap((l) => [...l.nodes.values()].map((n) => [l, n]))) {
      if (!node.mesh || !node.mesh.visible) continue;
      const p = node.tile.positions, mag = node.tile.absmag, shell = node.tile.shell;
      for (let i = 0, j = 0; i < mag.length; i += stride, j += 3 * stride) {
        const x = p[j] - cam[0], y = p[j + 1] - cam[1], z = p[j + 2] - cam[2];
        const d2 = x * x + y * y + z * z;
        if (d2 < 1e-14) continue;
        // On the ground only the upper half of the sky counts; double it to stay comparable.
        let w = stride;
        if (ground.visible) {
          if (x * zen.x + y * zen.y + z * zen.z < 0) continue;
          w *= 2;
        }
        const m = mag[i] + 2.5 * Math.log10(d2 / 100);
        if (shell?.[i] && m > lod.even) continue; // loaded but not drawn
        hist[Math.min(HIST_N - 1, Math.max(0, Math.floor((m - HIST_MIN) / HIST_STEP)))] += w;
      }
    }
    // Stars are drawn in CSS pixels, so a phone screen holds far fewer of them than a
    // monitor before the field turns to porridge: scale the target with the screen area.
    const brightTarget = SKY_BRIGHT_TARGET * Math.min(1.5, Math.max(0.3, (innerWidth * innerHeight) / 1_300_000));
    let acc = 0, goal = deepestLoaded;
    for (let i = 0; i < HIST_N; i++) {
      acc += hist[i];
      if (acc >= brightTarget) {
        goal = HIST_MIN + (i + 1) * HIST_STEP;
        break;
      }
    }
    goal = Math.min(Math.max(goal, 1), deepestLoaded);
    // Ignore small wobbles so the exposure only moves when the surroundings really change.
    if (Math.abs(goal - exposureGoal) > 0.35) exposureGoal = goal;
    // Faint dots: visible when sparse, dimmer when they would cover the screen.  Uses the
    // sky average density so it does not change as the camera turns.
    let faint = 0;
    const cut = Math.min(Math.max(...lods.map((l) => l.shown)), shared.uLoadLimit.value + shared.uZoomBoost.value + 0.75);
    for (let i = 0; i < HIST_N && HIST_MIN + i * HIST_STEP < cut; i++) faint += hist[i];
    const vfov = THREE.MathUtils.degToRad(camera.fov);
    const hfov = 2 * Math.atan(Math.tan(vfov / 2) * camera.aspect);
    const screenSr = 4 * Math.asin(Math.sin(hfov / 2) * Math.sin(vfov / 2));
    const pixels = innerWidth * innerHeight; // star sizes are in CSS pixels
    const coverage = (faint * (screenSr / (4 * Math.PI)) * 6) / pixels;
    floorGoal = Math.min(0.3, 0.12 / Math.max(coverage, 1e-6));
  }
  function autoDepth(dt, now) {
    fps += (1 / Math.max(dt, 1e-3) - fps) * Math.min(1, dt * 2);
    expRef += (exposureGoal - expRef) * Math.min(1, dt * 0.6);
    // A narrow field gathers fainter light, like a telescope.
    const boost = shared.uZoomBoost.value * 0.75;
    shared.uStarMagLimit.value = expRef + boost;
    shared.uExtMagLimit.value = expRef + 6.5 + boost;
    shared.uFloor.value += (floorGoal - shared.uFloor.value) * Math.min(1, dt * 0.6);
    const lods = starLods();
    if (now - depthTick < 250 || !lods.length || window.__starmapFixedDepth) return;
    depthTick = now;
    const depth = shared.uLoadLimit;
    // The fullest layer on screen sets the pace.
    const stars = {
      pending: sumStars((l) => l.pending), skipped: sumStars((l) => l.skipped),
      fill: Math.max(...lods.map((l) => l.visiblePoints / l.budget)),
    };
    const busy = stars.pending > 0 || fetcher.busy;
    const fill = stars.fill;
    if (now - slowTick > 1000 && (fps < 20 || stars.skipped) && depth.value > 7) {
      // Too slow, or more stars than the budget holds: back off (at most once a second,
      // so the frame rate has time to answer).
      slowTick = now;
      depth.value -= 0.5;
    } else if (!busy && fps > 30 && !stars.skipped && fill < 0.9 && depth.value < MAX_DEPTH) {
      // Go deeper as soon as the last step has arrived.  A magnitude deeper is at most
      // four times the stars, so the step is sized to land safely inside the budget:
      // big jumps while the view is nearly empty (far from home), small ones near the limit.
      const step = Math.log(0.8 / Math.max(fill, 1e-4)) / Math.log(4);
      depth.value = Math.min(MAX_DEPTH, depth.value + Math.min(2, Math.max(0.1, step)));
    }
  }

  // What the camera is looking at: the system it is in, else a typical distance of the
  // bright stars near the middle of the screen.
  controls.focus = () => {
    const cam = controls.position;
    if (system.active) {
      const o = system.object;
      const d = Math.hypot(o.x - cam[0], o.y - cam[1], o.z - cam[2]);
      if (d < SYSTEM_RANGE_PC) return Math.max(d, 1e-7);
    }
    const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(controls.quat);
    const cosCone = Math.cos((20 * Math.PI) / 180);
    const limit = shared.uStarMagLimit.value + 2;
    const dists = [];
    for (const lod of Object.values(layers)) {
      for (const o of lod.visibleObjects(cam)) {
        const d = Math.hypot(o.x, o.y, o.z);
        if (d < 1e-7 || (o.x * fwd.x + o.y * fwd.y + o.z * fwd.z) / d < cosCone) continue;
        if (lod === layers.stars && apparentMag(o.absmag, d) > limit) continue;
        dists.push(d);
      }
    }
    if (dists.length < 5) return null;
    dists.sort((a, b) => a - b);
    return dists[Math.floor(dists.length * 0.25)];
  };

  ui.onSearchPick = async (r) => {
    const obj = await getObject(r.layer, r.node, r.i);
    if (obj) select(obj, true);
  };

  // Click picking: brightest visible object near the cursor.
  renderer.domElement.addEventListener('pointerup', async (e) => {
    // Pointer events have no click count, so the controls count taps (mouse and touch).
    if (!controls.tap) return;
    const twice = controls.tap.count >= 2;
    const gi = groups.pick(e.clientX, e.clientY, camera, controls.position);
    if (gi >= 0) return groups.pickMember(gi, twice);
    const hit = pick(e.clientX, e.clientY);
    if (!hit) {
      selected = null;
      controls.target = null;
      ui.showObject(null);
      return;
    }
    const obj = await getObject(hit.layer, hit.node.key, hit.i);
    if (obj) select(obj, twice);
  });

  function pick(px, py) {
    const cam = controls.position;
    const m = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements;
    const w = innerWidth, h = innerHeight;
    let best = null;
    let bestScore = Infinity;
    for (const [name, lod] of Object.entries(layers)) {
      const limit = name !== 'extended' ? Math.min(shared.uLoadLimit.value + shared.uZoomBoost.value, shared.uStarMagLimit.value + 3) : shared.uExtMagLimit.value;
      for (const o of lod.visibleObjects(cam)) {
        const cw = m[3] * o.x + m[7] * o.y + m[11] * o.z + m[15];
        if (cw <= 0) continue;
        const sx = ((m[0] * o.x + m[4] * o.y + m[8] * o.z + m[12]) / cw * 0.5 + 0.5) * w;
        const sy = (1 - ((m[1] * o.x + m[5] * o.y + m[9] * o.z + m[13]) / cw * 0.5 + 0.5)) * h;
        const dpx = Math.hypot(sx - px, sy - py);
        const dist = Math.hypot(o.x, o.y, o.z);
        // Extended objects can be clicked anywhere on their visible disc.
        const rpx = o.radius ? (o.radius / Math.max(dist, 1e-12)) * (shared.uPixelScale.value / renderer.getPixelRatio()) : 0;
        if (o.kind === 6 || o.kind > 16) continue;
        if (dpx > Math.max(24, rpx * 0.8)) continue;
        const mag = apparentMag(o.absmag, dist);
        if (mag > limit + 1 && rpx < 5) continue;
        const score = (rpx > 24 ? (dpx / rpx) * 24 + 12 : dpx) + Math.min(0, mag - limit) * 2.5;
        if (score < bestScore) {
          bestScore = score;
          best = { layer: name, node: o.node, i: o.i };
        }
      }
    }
    return best;
  }

  // ---------------------------------------------------------------- loop
  const progress = new LoadProgress();
  let last = performance.now();
  let lastSlow = 0;
  let lastExposure = 0;
  const viewFrustum = new THREE.Frustum();
  const cullBox = new THREE.Box3();
  let systemCheck = 0;
  const v = new THREE.Vector3();

  // Resolution governor: the photographic pipeline is fragment heavy, so when a device
  // cannot hold about 30 fps the drawing buffer shrinks a step (never below 1x on desktop,
  // 0.75x on phones) instead of the whole view stuttering.  It only ever steps down.
  let slowMs = 0, frameMs = 16;
  const minRatio = Math.min(matchMedia('(pointer: coarse)').matches ? 0.75 : 1, renderer.getPixelRatio());
  function govern(rawDt) {
    if (rawDt > 1 || document.hidden) return; // tab was in the background
    frameMs += (rawDt * 1000 - frameMs) * 0.1;
    slowMs = frameMs > 36 ? slowMs + rawDt * 1000 : 0;
    const r = renderer.getPixelRatio();
    if (slowMs > 2500 && r > minRatio) {
      renderer.setPixelRatio(Math.max(minRatio, r * 0.8));
      resize();
      slowMs = 0;
      frameMs = 16;
    }
  }
  function frame(now) {
    govern((now - last) / 1000);
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;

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
    ui.skyShare(skyFraction(camera.fov, camera.aspect, controls.quat, ground.visible ? ground.material.uniforms.uZenith.value : null));
    if (observer && Math.hypot(cam[0] - observer.pos[0], cam[1] - observer.pos[1], cam[2] - observer.pos[2]) > 1e-6) leaveObserver();
    if (earthView && Math.hypot(cam[0] - earthView.pos[0], cam[1] - earthView.pos[1], cam[2] - earthView.pos[2]) > 1e-6) leaveEarthView();
    ui.viewMode(fromEarth());
    groups.update(cam);
    // Every shader draws relative to the camera, so this must follow the camera each frame.
    {
      const hx = Math.fround(cam[0]), hy = Math.fround(cam[1]), hz = Math.fround(cam[2]);
      shared.uCamHi.value.set(hx, hy, hz);
      shared.uCamLo.value.set(cam[0] - hx, cam[1] - hy, cam[2] - hz);
    }
    autoDepth(dt, now);

    // A narrow field of view (telescope mode) reaches deeper.
    shared.uZoomBoost.value = camera.fov < 59.9 ? 5 * Math.log10(60 / camera.fov) : 0;
    camera.updateMatrixWorld();
    viewFrustum.setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    const inView = (center, half) => {
      cullBox.min.set(center[0] - half - cam[0], center[1] - half - cam[1], center[2] - half - cam[2]);
      cullBox.max.set(center[0] + half - cam[0], center[1] + half - cam[1], center[2] + half - cam[2]);
      return viewFrustum.intersectsBox(cullBox);
    };
    // Telescope mode loads only what is inside the narrow view.  Otherwise the whole sky
    // is loaded (turning must not change it), but what is in view is fetched first.
    const cull = camera.fov < 40 ? inView : null;
    // On a flight, start fetching what the destination needs right away.
    const dest = controls.flightEnd();
    const earth = fromEarth();
    for (const [name, lod] of Object.entries(layers)) {
      if (name === 'sky' && !earth) {
        lod.hide(now);
        // Flying back to Earth: its sky is on the way before the camera arrives.
        if (dest && controls.flight.toEarth) lod.preload(dest, now);
      } else if (name === 'stars' && earth && skyAll) {
        // Not drawn from Earth.  Keep the stars right around the camera coming in behind
        // everything else, so the first moment of a trip into 3D is not empty.
        lod.hide(now);
        lod.preload(cam, now, BACKGROUND_STARS, 100);
      } else {
        if (dest && name !== 'sky') lod.preload(dest, now);
        lod.update(cam, now, cull, inView);
      }
    }
    // Stars drawn out of those this view will end up with (the depth stops growing at 90% of the budget).
    ui.loadProgress(progress.update(now, shared.uLoadLimit.value, [layers.stars, layers.sky].filter(Boolean).map((l) => ({
      shown: l.visiblePoints, remaining: l.remaining, missing: l.missing, target: l.budget * 0.9,
    }))));
    if (!sumStars((l) => l.pending) && !layers.extended?.pending) prefetcher.tick();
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
      } else if (earth && skyAll) {
        // The 3D stars around the camera may not be loaded in this view: ask for the Sun by name.
        getSun().then((o) => o && fromEarth() && !system.active && system.show(o));
      }
    }
    system.update(cam, simTime, shared.uPixelScale.value / renderer.getPixelRatio(), !ground.visible && !earthView);

    if (p2p) {
      const starsMeta = meta.layers.stars;
      if (starsMeta) p2p.setCell(keyForPoint(cam, starsMeta.root_half, 10));
    }

    post.render(scene, camera);

    const labels = groups.labels(cam);
    if (selected) labels.push({ name: selected.name, pos: [selected.x - cam[0], selected.y - cam[1], selected.z - cam[2]], cls: 'sel' });
    for (const l of system.labels(cam, simTime)) labels.push({ ...l, cls: 'planet' });
    ui.drawLabels(labels, camera);

    if (now - lastSlow > 500) {
      lastSlow = now;
      onScreen = countOnScreen(cam);
      const extOnScreen = countExtendedOnScreen(cam);
      if (now - lastExposure > 1500) {
        lastExposure = now;
        updateExposureGoal(cam);
      }
      ui.hud({
        position: formatDistance(Math.hypot(...cam)),
        speed: formatDistance((controls.zoomDist ?? controls.nearest) * controls.speedFactor) + '/s',
        onScreen,
        still: controls.fovZoom,
        extOnScreen,
        customDate: ui.settings.dateMs != null,
        stars: sumStars((l) => l.visiblePoints),
        extended: layers.extended?.visiblePoints ?? 0,
        tiles: sumStars((l) => l.visibleNodes) + (layers.extended?.visibleNodes ?? 0),
        depth: shared.uLoadLimit.value,
        loading: sumStars((l) => l.pending) > 0,
        cached: cache.db ? formatBytes(Math.max(0, cache.bytes)) : 'off',
        server: formatBytes(fetcher.stats.bytesFromServer),
        peersBytes: p2p ? formatBytes(p2p.stats.bytesFromPeers) : 'off',
        peers: p2p ? p2p.stats.peers : 0,
        served: p2p ? formatBytes(p2p.stats.bytesServed) : '0 B',
        simTime,
        system: system.active ? system.object.name : null,
      });
      ui.saveView(controls, fromEarth());
      if (controls.fovZoom) {
        ui.scale(1, camera.fov, '', true);
      } else if (selected) {
        ui.scale(Math.hypot(selected.x - cam[0], selected.y - cam[1], selected.z - cam[2]), camera.fov, selected.name);
      } else {
        ui.scale(controls.zoomDist ?? controls.nearest, camera.fov, '');
      }
    }
    requestAnimationFrame(frame);
  }
  if (restored !== 'space') {
    openEarthView(await earthNow(), restored === 'earth' ? controls.quat : null);
    standIfAllowed();
  }
  last = performance.now();
  requestAnimationFrame(frame);
  // Where the browser already shares the location, open on the ground with the horizon.
  // Never ask on load: the first visit gets the whole sky, and the sky button asks.
  async function standIfAllowed() {
    const opened = earthView, quat = controls.quat.clone();
    const allowed = await navigator.permissions?.query({ name: 'geolocation' }).catch(() => null);
    if (allowed?.state !== 'granted') return;
    const [coords, sun] = await Promise.all([locate().catch(() => null), getSun()]);
    // Leave the view alone once the user has started to look around.
    if (!coords || !sun || earthView !== opened || controls.flight || selected || !controls.quat.equals(quat) || camera.fov !== 60) return;
    standAt(coords, sun, restored === 'earth');
  }
  window.__starmap = { groups, cache, prefetcher, goHome, controls, layers, fetcher, system, renderer, scene, camera, select, getObject, flyToObject, shared, ui };
}

main();

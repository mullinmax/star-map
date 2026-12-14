// HDR pipeline: the sky is rendered scene linear into a half float target, then
// bloomed (downsample / upsample pyramid), tone mapped with a filmic curve, given a
// hint of vignette and sensor grain, dithered and encoded to sRGB.
// Overlays (constellation lines, markers, orbit paths) are UI, not light: they are
// drawn straight to the screen afterwards so the tone curve never dims them.

import * as THREE from 'three';

export const OVERLAY_LAYER = 1;

// Phones and low memory devices get a shorter, cheaper bloom chain.
export function pickTier() {
  const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  return coarse || (navigator.deviceMemory ?? 4) <= 2 ? 'low' : 'high';
}

const fsVertex = /* glsl */ `
varying vec2 vUv;
void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

// 13 tap downsample (Jimenez, "Next generation post processing in Call of Duty"): wide
// enough that a one pixel star does not flicker as it crosses texel boundaries.
const downWide = /* glsl */ `
uniform sampler2D tMap;
uniform vec2 uTexel;
varying vec2 vUv;
vec3 s(float x, float y) { return min(texture2D(tMap, vUv + vec2(x, y) * uTexel).rgb, vec3(4000.0)); }
void main() {
  vec3 a = s(-2.0, 2.0), b = s(0.0, 2.0), c = s(2.0, 2.0);
  vec3 d = s(-2.0, 0.0), e = s(0.0, 0.0), f = s(2.0, 0.0);
  vec3 g = s(-2.0, -2.0), h = s(0.0, -2.0), i = s(2.0, -2.0);
  vec3 j = s(-1.0, 1.0), k = s(1.0, 1.0), l = s(-1.0, -1.0), m = s(1.0, -1.0);
  vec3 col = e * 0.125 + (a + c + g + i) * 0.03125 + (b + d + f + h) * 0.0625 + (j + k + l + m) * 0.125;
  gl_FragColor = vec4(col, 1.0);
}
`;

// 4 tap box: every source texel is covered exactly once.
const downBox = /* glsl */ `
uniform sampler2D tMap;
uniform vec2 uTexel;
varying vec2 vUv;
vec3 s(float x, float y) { return min(texture2D(tMap, vUv + vec2(x, y) * uTexel).rgb, vec3(4000.0)); }
void main() {
  gl_FragColor = vec4((s(-0.5, -0.5) + s(0.5, -0.5) + s(-0.5, 0.5) + s(0.5, 0.5)) * 0.25, 1.0);
}
`;

// 3x3 tent upsample of the coarser level, added to this level (additive blending).
const upTent = /* glsl */ `
uniform sampler2D tMap;
uniform vec2 uTexel;
varying vec2 vUv;
vec3 s(float x, float y) { return texture2D(tMap, vUv + vec2(x, y) * uTexel).rgb; }
void main() {
  vec3 col = s(0.0, 0.0) * 4.0 + (s(-1.0, 0.0) + s(1.0, 0.0) + s(0.0, -1.0) + s(0.0, 1.0)) * 2.0
           + s(-1.0, -1.0) + s(1.0, -1.0) + s(-1.0, 1.0) + s(1.0, 1.0);
  gl_FragColor = vec4(col * 0.0625, 1.0);
}
`;

const composite = /* glsl */ `
uniform sampler2D tScene;
uniform sampler2D tBloom;
uniform float uBloom;
uniform float uGain;
uniform float uGrain;
uniform float uAspect;
uniform float uFrame;
varying vec2 vUv;

// ACES filmic fit (Stephen Hill): highlights roll off and desaturate to white, like film.
vec3 aces(vec3 c) {
  const mat3 IN = mat3(0.59719, 0.07600, 0.02840, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777);
  const mat3 OUT = mat3(1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602);
  c = IN * c;
  vec3 a = c * (c + 0.0245786) - 0.000090537;
  vec3 b = c * (0.983729 * c + 0.4329510) + 0.238081;
  return clamp(OUT * (a / b), 0.0, 1.0);
}

vec3 srgb(vec3 c) {
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

float hash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

void main() {
  vec3 col = min(texture2D(tScene, vUv).rgb, vec3(4000.0));
  col += texture2D(tBloom, vUv).rgb * uBloom;
  // Lens falloff towards the corners, kept to a few percent.
  vec2 q = (vUv - 0.5) * vec2(uAspect, 1.0);
  col *= 1.0 - 0.32 * smoothstep(0.25, 1.1, dot(q, q) * 1.6);
  col = aces(col * uGain);
  vec2 px = gl_FragCoord.xy + fract(uFrame * vec2(0.618, 0.755)) * 64.0;
  float n1 = hash(px), n2 = hash(px + 71.3);
  // Shot noise scales with the signal's square root; strongest in the midtones' shadow side.
  float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
  col += (n1 - 0.5) * uGrain * sqrt(l + 0.002) * (1.0 - l);
  col = srgb(max(col, 0.0));
  // Triangular dither, one 8 bit step wide, hides banding in the smooth glows.
  col += (n1 + n2 - 1.0) / 255.0;
  gl_FragColor = vec4(col, 1.0);
}
`;

function pass(fragmentShader, uniforms, additive = false) {
  return new THREE.ShaderMaterial({
    vertexShader: fsVertex,
    fragmentShader,
    uniforms,
    depthTest: false,
    depthWrite: false,
    transparent: additive,
    blending: additive ? THREE.AdditiveBlending : THREE.NoBlending,
  });
}

export function createPost(renderer, tier = pickTier()) {
  const gl = renderer.getContext();
  // Rendering to half float needs one of these extensions; without it fall back to
  // 8 bit, where highlights clip at 1 before the bloom (still a picture, less glow).
  const hdr = !!(gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'));
  const type = hdr ? THREE.HalfFloatType : THREE.UnsignedByteType;
  const levels = tier === 'high' ? 6 : 4;
  const opts = { type, format: THREE.RGBAFormat, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false, stencilBuffer: false };

  const scene = new THREE.WebGLRenderTarget(1, 1, { ...opts, depthBuffer: true });
  const mips = [];
  for (let i = 0; i < levels; i++) mips.push(new THREE.WebGLRenderTarget(1, 1, opts));

  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), null);
  quad.frustumCulled = false;
  const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const down = pass(tier === 'high' ? downWide : downBox, { tMap: { value: null }, uTexel: { value: new THREE.Vector2() } });
  const up = pass(upTent, { tMap: { value: null }, uTexel: { value: new THREE.Vector2() } }, true);
  const out = pass(composite, {
    tScene: { value: scene.texture },
    tBloom: { value: mips[0].texture },
    // Each level adds the same energy, which gives the long 1/r glare tail of real optics.
    uBloom: { value: (hdr ? 0.09 : 0.25) / levels },
    uGain: { value: 1.0 },
    uGrain: { value: tier === 'high' ? 0.05 : 0.035 },
    uAspect: { value: 1 },
    uFrame: { value: 0 },
  });

  const draw = (material, target) => {
    quad.material = material;
    renderer.setRenderTarget(target);
    renderer.render(quad, cam);
  };

  const size = new THREE.Vector2();
  let frame = 0;
  return {
    tier,
    hdr,
    setSize() {
      renderer.getDrawingBufferSize(size);
      let w = size.x, h = size.y;
      scene.setSize(w, h);
      out.uniforms.uAspect.value = w / h;
      for (const m of mips) {
        w = Math.max(1, w >> 1);
        h = Math.max(1, h >> 1);
        m.setSize(w, h);
      }
    },
    render(world, camera) {
      // Anything in the overlay band of render orders is UI (see groups.js).
      const kids = world.children;
      for (let i = 0; i < kids.length; i++) {
        const o = kids[i];
        if (o.renderOrder >= 50 && o.renderOrder < 100) o.layers.set(OVERLAY_LAYER);
      }
      camera.layers.set(0);
      renderer.setRenderTarget(scene);
      renderer.render(world, camera);

      let src = scene;
      for (let i = 0; i < levels; i++) {
        down.uniforms.tMap.value = src.texture;
        down.uniforms.uTexel.value.set(1 / src.width, 1 / src.height);
        draw(down, mips[i]);
        src = mips[i];
      }
      const auto = renderer.autoClear;
      renderer.autoClear = false;
      for (let i = levels - 1; i > 0; i--) {
        up.uniforms.tMap.value = mips[i].texture;
        up.uniforms.uTexel.value.set(1 / mips[i].width, 1 / mips[i].height);
        draw(up, mips[i - 1]);
      }
      out.uniforms.uFrame.value = frame = (frame + 1) % 1024;
      draw(out, null);

      // The screen's depth buffer still holds last frame's overlays.
      renderer.clearDepth();
      camera.layers.set(OVERLAY_LAYER);
      renderer.render(world, camera);
      camera.layers.set(0);
      renderer.autoClear = auto;
    },
  };
}

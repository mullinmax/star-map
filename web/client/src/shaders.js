// Shared GLSL snippets.

export const COMMON = /* glsl */ `
const float LN10 = 2.302585093;

float log10f(float x) { return log(x) / LN10; }

// Apparent magnitude -> linear flux relative to the magnitude limit (1.0 at the limit).
float fluxAt(float absmag, float distPc, float magLimit) {
  float m = absmag + 5.0 * log10f(max(distPc, 1e-12) / 10.0);
  return exp2(-1.3287712 * (m - magLimit));
}

// Approximate blackbody colour (Tanner Helland fit), normalised to max channel 1.
vec3 blackbody(float teff) {
  float t = clamp(teff, 1000.0, 40000.0) / 100.0;
  vec3 c;
  c.r = t <= 66.0 ? 1.0 : clamp(1.292936186 * pow(t - 60.0, -0.1332047592), 0.0, 1.0);
  c.g = t <= 66.0 ? clamp(0.3900815788 * log(t) - 0.6318414438, 0.0, 1.0)
                  : clamp(1.129890861 * pow(t - 60.0, -0.0755148492), 0.0, 1.0);
  c.b = t >= 66.0 ? 1.0 : (t <= 19.0 ? 0.0 : clamp(0.5432067891 * log(t - 10.0) - 1.19625408914, 0.0, 1.0));
  // Eyes see stars less saturated than the raw Planck colour.
  float l = dot(c, vec3(0.299, 0.587, 0.114));
  c = mix(vec3(l), c, 0.75);
  return c / max(max(c.r, c.g), max(c.b, 1e-3));
}

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash12(i), hash12(i + vec2(1, 0)), u.x),
             mix(hash12(i + vec2(0, 1)), hash12(i + vec2(1, 1)), u.x), u.y);
}

float fbm(vec2 p) {
  float s = 0.0, a = 0.5;
  for (int i = 0; i < 5; i++) { s += a * vnoise(p); p = p * 2.03 + 17.1; a *= 0.5; }
  return s;
}
`;

// JS mirror of the GLSL helpers, for CPU side decisions and picking.
export function apparentMag(absmag, distPc) {
  return absmag + 5 * Math.log10(Math.max(distPc, 1e-12) / 10);
}

export function blackbodyRGB(teff) {
  const t = Math.min(Math.max(teff, 1000), 40000) / 100;
  const clamp = (v) => Math.min(Math.max(v, 0), 1);
  let r, g, b;
  r = t <= 66 ? 1 : clamp(1.292936186 * Math.pow(t - 60, -0.1332047592));
  g = t <= 66 ? clamp(0.3900815788 * Math.log(t) - 0.6318414438) : clamp(1.129890861 * Math.pow(t - 60, -0.0755148492));
  b = t >= 66 ? 1 : t <= 19 ? 0 : clamp(0.5432067891 * Math.log(t - 10) - 1.19625408914);
  const l = 0.299 * r + 0.587 * g + 0.114 * b;
  r = l + (r - l) * 0.75;
  g = l + (g - l) * 0.75;
  b = l + (b - l) * 0.75;
  const m = Math.max(r, g, b, 1e-3);
  return [r / m, g / m, b / m];
}

// How much of the whole sky (the full celestial sphere) a view covers.

import * as THREE from 'three';

// Fraction (0 to 1) of the sphere seen through a rectangular screen: vertical field of
// view in degrees, screen aspect and camera quaternion.  With a zenith (standing on the
// ground) whatever lies below the horizon is ground, not sky, and does not count.
export function skyFraction(fovDeg, aspect, quat = null, zenith = null) {
  const y = Math.tan((fovDeg * Math.PI) / 360), x = y * aspect;
  let poly = [[-x, -y], [x, -y], [x, y], [-x, y]].map(([a, b]) => new THREE.Vector3(a, b, -1).normalize());
  if (zenith) {
    const up = zenith.clone().applyQuaternion(quat.clone().invert());
    poly = clip(poly, up);
  }
  // Solid angle of the polygon as a fan of triangles (Van Oosterom and Strackee), which
  // stays accurate for the tiny fields of a telescope view.
  const cross = new THREE.Vector3();
  let sr = 0;
  for (let i = 2; i < poly.length; i++) {
    const a = poly[0], b = poly[i - 1], c = poly[i];
    sr += 2 * Math.atan2(cross.crossVectors(b, c).dot(a), 1 + a.dot(b) + b.dot(c) + c.dot(a));
  }
  return Math.abs(sr) / (4 * Math.PI);
}

// The part of a spherical polygon on the `up` side of the horizon.
function clip(poly, up) {
  const out = [];
  poly.forEach((a, i) => {
    const b = poly[(i + 1) % poly.length];
    const ha = a.dot(up), hb = b.dot(up);
    if (ha >= 0) out.push(a);
    if (ha >= 0 !== hb >= 0) out.push(a.clone().multiplyScalar(hb).addScaledVector(b, -ha).multiplyScalar(Math.sign(hb - ha)).normalize());
  });
  return out;
}

// "12%", "4.2%", "0.031%", "0.00000045%": two significant figures below ten percent,
// with as many decimals as that takes, so a telescope view never reads as zero.
export function formatShare(fraction) {
  const p = Number((fraction * 100).toPrecision(2));
  if (p <= 0) return '0%';
  return `${p.toFixed(p >= 10 ? 0 : 1 - Math.floor(Math.log10(p)))}%`;
}

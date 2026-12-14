// Device orientation to camera maths for "point at the sky", kept free of DOM so
// it can be tested in node.
//
// Frames: the sensor reports the phone in an east/north/up frame (x east, y north,
// z up) as intrinsic Z-X'-Y'' angles alpha, beta, gamma.  The phone's own axes are
// x right, y towards its top edge, z out of the screen.  A three.js camera looks
// along -z with +y up, so a camera looking out of the back of the phone shares the
// phone's axes and only the screen rotation has to be undone.

import * as THREE from 'three';

const DEG = Math.PI / 180;
const Z = new THREE.Vector3(0, 0, 1);
const euler = new THREE.Euler();
const qScreen = new THREE.Quaternion();

// Camera orientation in the east/north/up frame.  screenAngle is
// screen.orientation.angle (0 portrait, 90 with the top edge to the left).
export function deviceQuat(alpha, beta, gamma, screenAngle = 0, out = new THREE.Quaternion()) {
  euler.set(beta * DEG, gamma * DEG, alpha * DEG, 'ZXY');
  return out.setFromEuler(euler).multiply(qScreen.setFromAxisAngle(Z, -screenAngle * DEG));
}

// Rotation taking east/north/up to world axes, for an observer {zenith, north}.
export function frameQuat(frame, out = new THREE.Quaternion()) {
  const east = new THREE.Vector3().crossVectors(frame.north, frame.zenith).normalize();
  return out.setFromRotationMatrix(new THREE.Matrix4().makeBasis(east, frame.north, frame.zenith));
}

// World camera quaternion for a sensor reading.  yawOffset (degrees, clockwise seen
// from above) is the user's correction on top of the compass.
export function skyQuat(frame, alpha, beta, gamma, screenAngle = 0, yawOffset = 0, out = new THREE.Quaternion()) {
  deviceQuat(alpha - yawOffset, beta, gamma, screenAngle, out);
  return out.premultiply(frameQuat(frame, qScreen));
}

// Compass based alpha (degrees, counter clockwise, 0 = top edge north) from an
// orientation event, or null when the event only knows a relative heading.
// iOS reports the true heading separately; elsewhere absolute events say so.
export function absoluteAlpha(e) {
  if (Number.isFinite(e.webkitCompassHeading)) return (360 - e.webkitCompassHeading) % 360;
  if (e.absolute && Number.isFinite(e.alpha)) return e.alpha;
  return null;
}

// Signed shortest difference a - b in degrees, in [-180, 180).
export function angleDiff(a, b) {
  return ((((a - b + 180) % 360) + 360) % 360) - 180;
}

// Where a camera quaternion looks: azimuth (degrees clockwise from north, east = 90)
// and altitude above the horizon.
export function azAlt(quat, frame) {
  const f = new THREE.Vector3(0, 0, -1).applyQuaternion(quat);
  const east = new THREE.Vector3().crossVectors(frame.north, frame.zenith);
  const alt = Math.asin(Math.max(-1, Math.min(1, f.dot(frame.zenith)))) / DEG;
  const az = (Math.atan2(f.dot(east), f.dot(frame.north)) / DEG + 360) % 360;
  return { az, alt };
}

// Level camera quaternion looking at an azimuth and altitude.
export function quatFromAzAlt(az, alt, frame, out = new THREE.Quaternion()) {
  const east = new THREE.Vector3().crossVectors(frame.north, frame.zenith);
  const a = az * DEG, h = alt * DEG;
  const dir = new THREE.Vector3()
    .addScaledVector(frame.north, Math.cos(a) * Math.cos(h))
    .addScaledVector(east, Math.sin(a) * Math.cos(h))
    .addScaledVector(frame.zenith, Math.sin(h));
  return out.setFromRotationMatrix(new THREE.Matrix4().lookAt(new THREE.Vector3(), dir, frame.zenith));
}

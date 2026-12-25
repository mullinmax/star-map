import test from 'node:test';
import assert from 'node:assert/strict';
import { starDetails, variableLabel } from '../src/stardetails.js';

test('a star without details adds nothing', () => {
  assert.deepEqual(starDetails({ mass_msun: null, age_gyr: null, lum_lsun: null, mh: null, rv_kms: null }), []);
  assert.deepEqual(starDetails({}), []);
});

test('values read naturally', () => {
  const got = starDetails({ mass_msun: 1.524, lum_lsun: 12345, age_gyr: 0.25, mh: 0, rv_kms: -7.25 });
  assert.deepEqual(got.map((d) => d[1]), ['1.52 M☉', '12,300 L☉', '250 Myr', '100%', '7.3 km/s']);
  assert.equal(got.at(-1)[2], 'approaching');
  assert.equal(starDetails({ lum_lsun: 0.00123 })[0][1], '0.00123 L☉');
  assert.equal(starDetails({ rv_kms: 0 })[0][1], '0.0 km/s');
});

test('variability classes', () => {
  assert.equal(variableLabel(''), '');
  assert.equal(variableLabel(null), '');
  assert.equal(variableLabel('RR'), 'RR Lyrae variable');
  assert.equal(variableLabel('DSCT|GDOR|SXPHE'), 'Pulsating variable');
  assert.equal(variableLabel('SOMETHING_NEW'), 'Variable star');
});

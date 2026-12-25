// The measured properties Gaia DR4 adds to a star's card.  Every one is optional.

// Three significant digits without exponents: 0.0123, 1.52, 48.7, 12,300.
function compact(v) {
  const r = Number(v.toPrecision(3));
  return r.toLocaleString('en-US', { maximumSignificantDigits: 3 });
}

/** Icon, text and caption for each value the star has. */
export function starDetails(obj) {
  const out = [];
  if (obj.mass_msun > 0) out.push(['mass', `${compact(obj.mass_msun)} M☉`, 'mass']);
  if (obj.lum_lsun > 0) out.push(['sun', `${compact(obj.lum_lsun)} L☉`, 'light output']);
  if (obj.age_gyr > 0) {
    out.push(['time', obj.age_gyr < 1 ? `${compact(obj.age_gyr * 1000)} Myr` : `${compact(obj.age_gyr)} Gyr`, 'age']);
  }
  if (obj.mh != null) out.push(['asterism', `${compact(100 * 10 ** obj.mh)}%`, "Sun's metals"]);
  if (obj.rv_kms != null) {
    const v = Math.abs(obj.rv_kms);
    out.push(['speed', `${v < 10 ? v.toFixed(1) : Math.round(v)} km/s`, obj.rv_kms < 0 ? 'approaching' : 'receding']);
  }
  return out;
}

const VARIABLES = {
  ACV: 'Rotating variable', ACYG: 'Pulsating variable', BCEP: 'Pulsating variable', CEP: 'Cepheid variable',
  CV: 'Cataclysmic variable', DSCT: 'Pulsating variable', ECL: 'Eclipsing binary', ELL: 'Stretched binary',
  LPV: 'Long period variable', RR: 'RR Lyrae variable', RS: 'Active binary', SOLAR_LIKE: 'Starspot variable',
  SPB: 'Pulsating variable', WD: 'Variable white dwarf', YSO: 'Young variable star',
};

/** Plain name of a Gaia variability class such as "RR" or "DSCT|GDOR|SXPHE"; '' for a steady star. */
export function variableLabel(cls) {
  if (!cls) return '';
  const known = String(cls).split('|').map((c) => VARIABLES[c.trim().toUpperCase()]).find(Boolean);
  return known || 'Variable star';
}

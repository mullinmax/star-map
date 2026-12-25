// One icon set for the whole interface: 24px grid, 1.75 stroke, round caps and
// joins, drawn in currentColor.  `f` marks the few solid shapes (dots, discs).

const f = 'fill="currentColor" stroke="none"';
const dot = (x, y, r = 1.1) => `<circle cx="${x}" cy="${y}" r="${r}" ${f}/>`;
const n = (v) => +v.toFixed(2);
// Four pointed star centred on (x, y) with arm length s.
const sparkle = (x, y, s) =>
  `<path d="M${x} ${n(y - s)}c${n(s * 0.12)} ${n(s * 0.6)} ${n(s * 0.28)} ${n(s * 0.76)} ${s} ${s}c${n(-s * 0.72)} ${n(s * 0.24)} ${n(-s * 0.88)} ${n(s * 0.4)} ${-s} ${s}c${n(-s * 0.12)} ${n(-s * 0.6)} ${n(-s * 0.28)} ${n(-s * 0.76)} ${-s} ${-s}c${n(s * 0.72)} ${n(-s * 0.24)} ${n(s * 0.88)} ${n(-s * 0.4)} ${s} ${-s}z"/>`;
const SUN =
  '<circle cx="12" cy="12" r="3.75"/><path d="M12 2.75v2.5M12 18.75v2.5M2.75 12h2.5M18.75 12h2.5M5.46 5.46l1.77 1.77M16.77 16.77l1.77 1.77M18.54 5.46l-1.77 1.77M7.23 16.77l-1.77 1.77"/>';

const ICONS = {
  // ---- chrome
  search: '<circle cx="10.75" cy="10.75" r="6.5"/><path d="M15.6 15.6 20.5 20.5"/>',
  close: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
  plus: '<path d="M12 5.5v13M5.5 12h13"/>',
  minus: '<path d="M5.5 12h13"/>',
  'chevron-left': '<path d="M14.5 5.5 8 12l6.5 6.5"/>',
  'chevron-right': '<path d="M9.5 5.5 16 12l-6.5 6.5"/>',
  'chevron-up': '<path d="M5.5 14.5 12 8l6.5 6.5"/>',
  'chevron-down': '<path d="M5.5 9.5 12 16l6.5-6.5"/>',
  eye: '<path d="M2.75 12c2.3-4.2 5.4-6.3 9.25-6.3S18.95 7.8 21.25 12c-2.3 4.2-5.4 6.3-9.25 6.3S5.05 16.2 2.75 12z"/><circle cx="12" cy="12" r="2.75"/>',
  'eye-off':
    '<path d="M9.9 5.95A9.3 9.3 0 0 1 12 5.7c3.85 0 6.95 2.1 9.25 6.3a14.6 14.6 0 0 1-2.5 3.4M15.6 17.5a8.6 8.6 0 0 1-3.6.8c-3.85 0-6.95-2.1-9.25-6.3a14 14 0 0 1 3.5-4.3"/><path d="M10 10.1a2.75 2.75 0 0 0 3.9 3.9M4 4l16 16"/>',
  // ---- dock
  home: SUN,
  sun: SUN,
  sky: `<path d="M2.75 19c3-1.7 6.1-2.5 9.25-2.5s6.25.8 9.25 2.5"/>${sparkle(12, 8.25, 4.25)}${dot(5.25, 9.5, 1)}${dot(19, 11.75, 1)}${dot(17.5, 4.5, 0.8)}`,
  groups: `<path d="M4.25 16.75 9.5 7.75l5 6 5.25-8M14.5 13.75l2.75 5.75"/>${dot(4.25, 16.75, 1.6)}${dot(9.5, 7.75, 1.6)}${dot(14.5, 13.75, 1.6)}${dot(19.75, 5.75, 1.6)}${dot(17.25, 19.5, 1.6)}`,
  time: '<circle cx="12" cy="12" r="8.75"/><path d="M12 7.25V12l3.25 2"/>',
  help: `<circle cx="12" cy="12" r="8.75"/><path d="M9.5 9.6a2.6 2.6 0 1 1 3.9 2.25c-.9.5-1.4 1.1-1.4 2.15"/>${dot(12, 16.9, 1)}`,
  // ---- actions and views
  fly: '<path d="M20.25 3.75 3.75 10.4l6.9 2.95 2.95 6.9z"/><path d="m10.65 13.35 4.1-4.1"/>',
  locate: `<circle cx="12" cy="12" r="6.25"/><path d="M12 2.75v3M12 18.25v3M2.75 12h3M18.25 12h3"/>${dot(12, 12, 1.5)}`,
  earth:
    '<circle cx="12" cy="12" r="8.75"/><path d="M3.25 12h17.5M12 3.25c2.5 2.5 3.75 5.4 3.75 8.75S14.5 18.25 12 20.75C9.5 18.25 8.25 15.35 8.25 12S9.5 5.75 12 3.25z"/>',
  cube: '<path d="m12 3 7.75 4.4v9.2L12 21l-7.75-4.4V7.4z"/><path d="M4.25 7.4 12 11.8l7.75-4.4M12 11.8V21"/>',
  now: '<path d="M4.2 9.5A8.4 8.4 0 1 1 3.6 12"/><path d="M3.75 4.75V9.5H8.5"/><path d="M12 8v4l2.75 1.75"/>',
  calendar: '<rect x="3.75" y="5.25" width="16.5" height="15" rx="2.5"/><path d="M3.75 10h16.5M8 3.25v3.5M16 3.25v3.5"/>',
  download: '<path d="M12 3.75v11M7.5 10.5 12 15l4.5-4.5M4.75 19.75h14.5"/>',
  database:
    '<ellipse cx="12" cy="6.25" rx="7.25" ry="3"/><path d="M4.75 6.25v11.5c0 1.65 3.25 3 7.25 3s7.25-1.35 7.25-3V6.25"/><path d="M4.75 12c0 1.65 3.25 3 7.25 3s7.25-1.35 7.25-3"/>',
  tag: `<path d="M3.75 11.6V5.25a1.5 1.5 0 0 1 1.5-1.5h6.35a1.5 1.5 0 0 1 1.06.44l7.15 7.15a1.5 1.5 0 0 1 0 2.12l-6.35 6.35a1.5 1.5 0 0 1-2.12 0l-7.15-7.15a1.5 1.5 0 0 1-.44-1.06z"/>${dot(8, 8, 1.2)}`,
  // ---- measures
  distance: '<path d="M3.75 12h16.5M3.75 7.5v9M20.25 7.5v9M9.25 10v2M14.75 10v2"/>',
  temperature: `<path d="M9.75 13.9V5.5a2.25 2.25 0 0 1 4.5 0v8.4a4.25 4.25 0 1 1-4.5 0z"/><path d="M12 9v6.5"/>${dot(12, 17.4, 1.5)}`,
  radius: `<circle cx="12" cy="12" r="8.75"/><path d="M12 12l6.1-6.1"/>${dot(12, 12, 1.4)}`,
  magnitude: `<circle cx="12" cy="12" r="8.75"/><path d="M12 3.25a8.75 8.75 0 0 1 0 17.5z" fill="currentColor"/>`,
  mass: '<path d="M7.25 9h9.5l2.5 11.25H4.75z"/><circle cx="12" cy="6" r="2.75"/>',
  share: '<circle cx="12" cy="12" r="8.75"/><path d="M12 12V3.25A8.75 8.75 0 0 1 20.75 12z" fill="currentColor"/>',
  speed: `<path d="M5.1 17.5a8.75 8.75 0 1 1 13.8 0"/><path d="m12 13.25 3.75-4.75"/>${dot(12, 13.25, 1.4)}`,
  // ---- kinds of object
  star: sparkle(12, 12, 8.75),
  galaxy: `<g transform="translate(12 12) rotate(-24) scale(1.16 .7) translate(-12 -12)"><path vector-effect="non-scaling-stroke" d="M13.9 12c0-3.4-3-5.4-6-4.2-3.3 1.3-4.6 5.1-2.9 8.4"/><path vector-effect="non-scaling-stroke" d="M10.1 12c0 3.4 3 5.4 6 4.2 3.3-1.3 4.6-5.1 2.9-8.4"/></g>${dot(12, 12, 1.7)}`,
  deepsky: `<ellipse cx="12" cy="12" rx="9" ry="4.25" transform="rotate(-28 12 12)"/>${dot(12, 12, 1.6)}${dot(5.5, 6, 0.9)}${dot(18.75, 18, 0.9)}`,
  nebula: `<path d="M7.4 18.25a4.2 4.2 0 0 1-.9-8.3 5.6 5.6 0 0 1 10.8-1.3 4.85 4.85 0 0 1-.35 9.6z"/>${dot(9.5, 13.75, 1)}${dot(13, 11.25, 1.3)}${dot(15.25, 14.75, 0.9)}`,
  cluster: `<circle cx="12" cy="12" r="2.4"/><circle cx="6.25" cy="7.5" r="1.5"/><circle cx="17.75" cy="7" r="1.75"/><circle cx="6.75" cy="17" r="1.75"/><circle cx="17.5" cy="16.75" r="1.4"/>${dot(12, 4.5, 0.9)}${dot(12.25, 19.75, 0.9)}${dot(3.5, 12.25, 0.8)}${dot(20.75, 12, 0.8)}`,
  planet:
    '<circle cx="12" cy="12" r="5"/><path d="M7.3 13.7c-3 1.8-4.75 3.5-4.3 4.4.7 1.3 5.4-.2 10.4-3.3s8.3-6.7 7.6-8c-.45-.9-2.75-.6-5.9.7"/>',
  pulsar: `<circle cx="12" cy="12" r="2.4"/><path d="M13.9 10.1 18 6M10.1 13.9 6 18"/><path d="M14.9 3.9a8.6 8.6 0 0 1 5.2 5.2M9.1 20.1a8.6 8.6 0 0 1-5.2-5.2"/>`,
  blackhole: `<circle cx="12" cy="12" r="3.4" ${f}/><ellipse cx="12" cy="12" rx="9.25" ry="3.5" transform="rotate(-20 12 12)"/><path d="M6.6 8.2a6.6 6.6 0 0 1 9.4-1.5M17.4 15.8a6.6 6.6 0 0 1-9.4 1.5"/>`,
  browndwarf: '<circle cx="12" cy="12" r="8.75"/><path d="M4.2 9.25h15.6M3.6 13.5h16.8M7 17.75h10"/>',
  probe:
    '<g transform="rotate(-45 12 12)"><rect x="9.4" y="8.75" width="5.2" height="6.5" rx="1.2"/><rect x="1.9" y="9.9" width="5.2" height="4.2" rx=".8"/><rect x="16.9" y="9.9" width="5.2" height="4.2" rx=".8"/><path d="M7.1 12h2.3M14.6 12h2.3M12 15.25v2M9.6 19.6a2.4 2.4 0 0 1 4.8 0"/></g>',
  book: '<path d="M3.75 5.6c2.75-1 5.5-.65 8.25 1 2.75-1.65 5.5-2 8.25-1v12.65c-2.75-1-5.5-.65-8.25 1-2.75-1.65-5.5-2-8.25-1z"/><path d="M12 6.6v12.65"/>',
  telescope: `<path d="m3.6 13.1 11.9-6.9 2.25 3.9-11.9 6.9z"/><path d="m15.5 6.2 2.6-1.5 2.25 3.9-2.6 1.5M10.4 14.5 8 20.5M11.9 13.6l3.6 6.9"/>`,
  asterism: `<path d="M12 5.5 5.5 17.5h13z"/>${dot(12, 5.5, 1.75)}${dot(5.5, 17.5, 1.75)}${dot(18.5, 17.5, 1.75)}`,
  zodiac: `<circle cx="12" cy="12" r="8.75"/><ellipse cx="12" cy="12" rx="8.75" ry="3.1" transform="rotate(-23.5 12 12)"/>${dot(6.4, 14.45, 1.7)}`,
  north: `<circle cx="12" cy="12" r="8.75"/><path d="M3.25 12a8.75 8.75 0 0 1 17.5 0c-2.5 1.65-5.4 2.5-8.75 2.5S5.75 13.65 3.25 12z" fill="currentColor" fill-opacity=".32"/>`,
  south: `<circle cx="12" cy="12" r="8.75"/><path d="M3.25 12a8.75 8.75 0 0 0 17.5 0c-2.5-1.65-5.4-2.5-8.75-2.5S5.75 10.35 3.25 12z" fill="currentColor" fill-opacity=".32"/>`,
  // ---- input devices, for the controls card
  mouse: '<rect x="6.75" y="3.25" width="10.5" height="17.5" rx="5.25"/><path d="M12 7.25v3"/>',
  'mouse-right': '<rect x="6.75" y="3.25" width="10.5" height="17.5" rx="5.25"/><path d="M12 3.25v7h5.25" /><path d="M12.9 4.1h1.6a2.4 2.4 0 0 1 1.9 2.4v2.9h-3.5z" fill="currentColor" stroke="none"/>',
  tap: `<circle cx="12" cy="12" r="6.25"/>${dot(12, 12, 2.25)}`,
  drag: `<path d="M12 3.25v5M12 15.75v5M3.25 12h5M15.75 12h5M9.5 5.5 12 3l2.5 2.5M9.5 18.5 12 21l2.5-2.5M5.5 9.5 3 12l2.5 2.5M18.5 9.5 21 12l-2.5 2.5"/>${dot(12, 12, 1.5)}`,
  pinch: `<path d="M7.4 16.6 3.75 20.25M3.75 16.5v3.75H7.5M16.6 7.4l3.65-3.65M16.5 3.75h3.75V7.5"/><circle cx="9.75" cy="14.25" r="1.9"/><circle cx="14.25" cy="9.75" r="1.9"/>`,
  orbit: `<ellipse cx="12" cy="12" rx="9.25" ry="4.5" transform="rotate(-24 12 12)"/>${dot(12, 12, 2.25)}${dot(19.6, 7.4, 1.6)}`,
};

export const ICON_NAMES = Object.keys(ICONS);

export function icon(name, cls = '') {
  const body = ICONS[name] || ICONS.star;
  return `<svg class="ic${cls ? ' ' + cls : ''}" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`;
}

// Fill every `data-icon` placeholder under `root` (static markup in index.html).
export function mountIcons(root = document) {
  for (const el of root.querySelectorAll('[data-icon]')) {
    if (!el.querySelector('svg')) el.insertAdjacentHTML('afterbegin', icon(el.dataset.icon));
  }
}

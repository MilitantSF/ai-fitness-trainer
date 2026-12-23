/**
 * Phase 3.5: one small inline SVG line-icon set shared by navigation, badges, menus and
 * status marks. Icons are decorative; the control or row they sit in carries the label.
 */
const ICON_PATHS = {
  home: '<path d="M3.5 11 12 4l8.5 7"/><path d="M5.5 9.8V20h13V9.8"/><path d="M10 20v-5.5h4V20"/>',
  bell: '<path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/><path d="M12 3.5V5"/>',
  dumbbell: '<path d="M2.5 12h2M19.5 12h2M8.5 12h7"/><rect x="4.5" y="8.5" width="2" height="7" rx="1"/><rect x="6.5" y="6" width="2.5" height="12" rx="1"/><rect x="15" y="6" width="2.5" height="12" rx="1"/><rect x="17.5" y="8.5" width="2" height="7" rx="1"/>',
  history: '<path d="M4 12a8 8 0 1 0 2.6-5.9L4 8.5"/><path d="M4 4v4.5h4.5"/><path d="M12 7.5V12l3 2"/>',
  trophy: '<path d="M7.5 4h9v5.5a4.5 4.5 0 0 1-9 0z"/><path d="M7.5 5.5H4V7a3.5 3.5 0 0 0 3.7 3.5M16.5 5.5H20V7a3.5 3.5 0 0 1-3.7 3.5"/><path d="M12 14v3.5M8.5 20h7M9.5 20c0-1.6 1-2.5 2.5-2.5s2.5.9 2.5 2.5"/>',
  bandage: '<rect x="2.6" y="8" width="18.8" height="8" rx="4" transform="rotate(-45 12 12)"/><path d="M9.2 9.2l5.6 5.6M12 9.6v.01M14.4 12v.01M9.6 12v.01M12 14.4v.01"/>',
  settings: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  user: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20c.6-3.7 3.3-5.5 7-5.5s6.4 1.8 7 5.5"/>',
  target: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="4"/><path d="M12 12v.01"/>',
  link: '<path d="M10 14a4 4 0 0 0 6 .4l2.6-2.6a4 4 0 0 0-5.7-5.7L11.5 7.5"/><path d="M14 10a4 4 0 0 0-6-.4l-2.6 2.6a4 4 0 0 0 5.7 5.7l1.4-1.4"/>',
  archive: '<rect x="3.5" y="4.5" width="17" height="4.5" rx="1.2"/><path d="M5 9v9.5a1.5 1.5 0 0 0 1.5 1.5h11a1.5 1.5 0 0 0 1.5-1.5V9M10 13h4"/>',
  legs: '<path d="M8 3.5h8l1 7-1.5 10M8 3.5l-1 7L8.5 20.5M12 8l-.8 12.5M12 8l.8 12.5"/>',
  core: '<path d="M7 3.5c1.5 4 1.5 13 0 17M17 3.5c-1.5 4-1.5 13 0 17M12 6v12M9 9.5h6M9 14h6"/>',
  heart: '<path d="M12 20s-7.5-4.6-7.5-10A4.2 4.2 0 0 1 12 7.4 4.2 4.2 0 0 1 19.5 10c0 5.4-7.5 10-7.5 10z"/><path d="M7 12.5h2.5l1.5-2.5 2 4.5 1.3-2H17"/>',
  flame: '<path d="M12 3.5c.5 3.5 5.5 5.2 5.5 10.2A5.5 5.5 0 0 1 12 19.5a5.5 5.5 0 0 1-5.5-5.8c0-2.2 1.2-3.5 2.2-4.7.3 1.5 1 2.2 1.8 2.5C10.3 8.8 10.7 5.8 12 3.5z"/>',
  check: '<path d="M5.5 12.5l4.2 4.2L18.5 8"/>',
  checkCircle: '<circle cx="12" cy="12" r="8.5"/><path d="M8 12.3l2.8 2.8L16 9.7"/>',
  save: '<path d="M5 4.5h11l3.5 3.5V19a.5.5 0 0 1-.5.5H5a.5.5 0 0 1-.5-.5V5A.5.5 0 0 1 5 4.5z"/><path d="M8 4.5V9h7V4.5M8 19.5V13.5h8v6"/>',
  close: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
  chevron: '<path d="M9 5.5l6.5 6.5L9 18.5"/>',
  alert: '<path d="M12 4 3 19.5h18z"/><path d="M12 10v4.5M12 17v.01"/>',
  info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 8v.01"/>',
  arrowUp: '<path d="M12 19V5.5M6.5 11 12 5.5 17.5 11"/>',
  arrowDown: '<path d="M12 5v13.5M6.5 13l5.5 5.5 5.5-5.5"/>',
  push: '<path d="M4 12h11M10.5 7.5 15 12l-4.5 4.5M19.5 5v14"/>',
  pull: '<path d="M20 12H9M13.5 7.5 9 12l4.5 4.5M4.5 5v14"/>',
  body: '<circle cx="12" cy="4.8" r="2.1"/><path d="M4.5 9.5c5 1.3 10 1.3 15 0M12 10.3v4.2M12 14.5 8.5 21M12 14.5l3.5 6.5"/>',
  bar: '<path d="M4 5h16M8.5 5v4.5M15.5 5v4.5M8.5 9.5c0 2 1.5 2.5 3.5 2.5s3.5-.5 3.5-2.5M12 12v8"/>',
  moon: '<path d="M19.5 14.3A8 8 0 0 1 9.7 4.5a8 8 0 1 0 9.8 9.8z"/>',
  lock: '<rect x="5.5" y="10.5" width="13" height="9.5" rx="2.2"/><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5"/>',
  grip: '<path d="M9 6v.01M15 6v.01M9 12v.01M15 12v.01M9 18v.01M15 18v.01" stroke-width="2.8"/>',
  minus: '<path d="M6 12h12"/>'
} as const;

export type IconName = keyof typeof ICON_PATHS;

export function icon(name: IconName, className = ""): string {
  return `<svg class="icon${className ? " " + className : ""}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${ICON_PATHS[name]}</svg>`;
}

/** Rounded-square cyan-tinted icon badge used on list rows. */
export function iconBadge(name: IconName): string {
  return `<span class="icon-badge" aria-hidden="true">${icon(name)}</span>`;
}

/** Inline icons, one stroke weight. Decorative: always paired with text or a label. */
const PATHS = {
  approve: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  changes: '<path d="M12 5v8M12 18.5v.01"/>',
  comment: '<path d="M4 5.5h16v11H10l-4.5 3.5v-3.5H4z"/>',
  running: '<path d="M12 4a8 8 0 1 0 8 8"/>',
  failed: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
  none: '<path d="M6 12h12"/>',
  external: '<path d="M9 5H5v14h14v-4M13 5h6v6M19 5l-9 9"/>',
  back: '<path d="M14.5 6l-6 6 6 6"/>',
  copy: '<path d="M9 9h10v10H9zM15 9V5H5v10h4"/>',
  rerun: '<path d="M19 12a7 7 0 1 1-2.2-5.1M19 4v4.5h-4.5"/>',
};

export function icon(name) {
  return `<svg class="icon icon-${name}" viewBox="0 0 24 24" aria-hidden="true">${PATHS[name] ?? ''}</svg>`;
}

/** Small status glyphs are SVG so the measurement UI also works before icon fonts load. */
const paths: Record<string, string> = {
  'bx-refresh': 'M20 7v5h-5M4 17v-5h5M6.1 7a7 7 0 0 1 11.6-1L20 9M4 15l2.3 3A7 7 0 0 0 18 17',
  'bx-time-five': 'M12 8v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0',
  'bx-info-circle': 'M12 11v6M12 7h.01M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0',
  'bx-error-circle': 'M12 7v6M12 17h.01M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0',
  'bx-code-block': 'm8 7-5 5 5 5m8-10 5 5-5 5m-3-14-2 18',
  'bx-hard-drive': 'M5 4h14l3 11v5H2v-5L5 4Zm-3 11h20M16 17.5h.01M19 17.5h.01',
  'bx-server': 'M3 3h18v7H3V3Zm0 11h18v7H3v-7ZM6 6.5h.01M6 17.5h.01M16 6.5h2M16 17.5h2',
  'bx-task': 'M9 3H5v18h14V3h-4M9 2h6v4H9V2Zm0 12 2 2 5-5',
  'bx-plug': 'M9 3v5m6-5v5M6 8h12v3a6 6 0 0 1-12 0V8Zm6 9v5',
  'bx-chevron-down': 'm6 9 6 6 6-6',
  'bx-pause': 'M8 5v14M16 5v14',
  'bx-play': 'm8 4 12 8-12 8V4Z',
  'bx-stats': 'M4 19V9m8 10V4m8 15v-7M2 22h20',
  'bx-pulse': 'M2 12h5l3-8 4 16 3-8h5',
};
export function statusIcon(name: keyof typeof paths): SVGSVGElement {
  const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [key, value] of Object.entries({ class: 'ps-icon', viewBox: '0 0 24 24', width: '20', height: '20', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false' })) node.setAttribute(key, value);
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', paths[name] ?? paths['bx-pulse']!); node.append(path); return node;
}

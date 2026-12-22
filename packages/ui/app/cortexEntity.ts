import { h } from '../src/dom';

/** Shared animated Cortex identity for the hub and voice calls. */
export function cortexEntity(): HTMLElement {
  return h('div', { class: 'hub-entity', 'aria-hidden': 'true' },
    h('div', { class: 'hub-entity__glow' }),
    h('div', { class: 'hub-blob' },
      ...[1, 2, 3, 4].map(layer => h('div', { class: `hub-blob__layer hub-blob__layer--${layer}` })),
      h('div', { class: 'hub-blob__core' })));
}

/** ContentTrail's #gooey SVG filter for the Cortex blob. */
export function gooeyFilter(id = 'hub-gooey'): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'hub-filters');
  svg.setAttribute('aria-hidden', 'true');
  const defs = document.createElementNS(ns, 'defs');
  const filter = document.createElementNS(ns, 'filter');
  filter.setAttribute('id', id);
  const blur = document.createElementNS(ns, 'feGaussianBlur');
  blur.setAttribute('in', 'SourceGraphic');
  blur.setAttribute('stdDeviation', '19');
  blur.setAttribute('result', 'blur');
  const matrix = document.createElementNS(ns, 'feColorMatrix');
  matrix.setAttribute('in', 'blur');
  matrix.setAttribute('mode', 'matrix');
  matrix.setAttribute('values', '1 0 0 0 0  0 1 0 11 0  0 0 1 0 0  0 0 0 16 -9');
  matrix.setAttribute('result', 'gooey');
  const composite = document.createElementNS(ns, 'feComposite');
  composite.setAttribute('in', 'SourceGraphic');
  composite.setAttribute('in2', 'gooey');
  composite.setAttribute('operator', 'atop');
  filter.append(blur, matrix, composite);
  defs.appendChild(filter);
  svg.appendChild(defs);
  return svg;
}

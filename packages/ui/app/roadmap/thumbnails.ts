/**
 * Small pictures at the end of a part's title (Roadmap design §5.3): up to three from the latest
 * try-out of its linked work, so the person sees at a glance that it has a face. A click opens the
 * picture large over the page; the row's title is not edited. Hidden on narrow screens (roadmap.css).
 */
import { m } from '@orqestria/i18n';
import type { OrqestriaClient } from '../../src/client/api';
import { h } from '../../src/dom';
import { showPictureLightbox } from '../attachments';

const SHOWN = 3;

export function renderThumbs(title: string, ids: string[], client: OrqestriaClient): HTMLElement {
  const box = h('span', { class: 'rm-thumbs', 'aria-label': m.roadmap_thumbs({ title }) });
  const visible = ids.slice(0, SHOWN);
  visible.forEach((id, index) => {
    const button = h('button', { type: 'button', class: 'rm-thumb', 'aria-label': m.roadmap_thumb_open({ title, n: index + 1 }) }, picture(client, id, 'rm-thumb__img'));
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      openPicture(client, ids, index, title);
    });
    box.append(button);
  });
  return box;
}

function picture(client: OrqestriaClient, id: string, className: string): HTMLImageElement {
  const img = h('img', { class: className, alt: '', decoding: 'async' });
  client.attachmentUrl(id).then((url) => {
    img.src = url;
  }, () => img.classList.add('is-broken'));
  return img;
}

/** The picture full size, as the task screenshots open (the lightbox's own look). */
function openPicture(client: OrqestriaClient, ids: string[], index: number, title: string): void {
  showPictureLightbox(
    client,
    ids.map((id) => ({
      id,
      name: title,
      render: () => picture(client, id, 'cai-lightbox__img'),
    })),
    index,
  );
}

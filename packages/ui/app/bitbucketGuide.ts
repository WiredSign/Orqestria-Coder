/** Provider screenshots are captured separately; no credentials or account details are included. */
import { m } from '@orqestria/i18n';
import { h, icon } from '../src/dom';

export const BITBUCKET_TOKEN_SETTINGS = 'https://id.atlassian.com/manage-profile/security/api-tokens';
export const BITBUCKET_WORKSPACE_ADMIN = 'https://admin.atlassian.com/';
export type BitbucketScreenshot = 'token-start' | 'token-details' | 'token-app' | 'token-scopes' | 'token-review' | 'token-review-create' | 'oauth-approve';
export type BitbucketTokenStep = 'token-start' | 'token-details' | 'token-app' | 'token-scope-entry' | 'token-scopes' | 'token-review' | 'token-paste';

export const bitbucketScopeGroups = (create: boolean): readonly (readonly string[])[] => [
  ['read:user:bitbucket', 'read:workspace:bitbucket'],
  ['read:repository:bitbucket', 'write:repository:bitbucket'],
  ...(create ? [['admin:repository:bitbucket']] : []),
];

export function bitbucketScreenshot(key: BitbucketScreenshot): HTMLElement {
  const caption = {
    'token-start': m.gitconnect_bitbucket_image_start(),
    'token-details': m.gitconnect_bitbucket_image_details(),
    'token-app': m.gitconnect_bitbucket_image_app(),
    'token-scopes': m.gitconnect_bitbucket_image_scopes(),
    'token-review': m.gitconnect_bitbucket_image_review(),
    'token-review-create': m.gitconnect_bitbucket_image_review(),
    'oauth-approve': m.gitconnect_bitbucket_image_oauth(),
  }[key];
  const source = `/git-hosting/bitbucket/${key}.jpg`;
  const image = h('img', { src: source, alt: caption, decoding: 'async' });
  const enlarge = h('button', { type: 'button', class: 'cai-button git-connect__zoom' }, icon('bx-zoom-in'), m.gitconnect_bitbucket_image_enlarge());
  enlarge.addEventListener('click', () => openScreenshot(source, caption, enlarge));
  const unavailable = h('p', { class: 'git-connect__note', hidden: true }, m.gitconnect_bitbucket_image_unavailable());
  image.addEventListener('error', () => { image.hidden = true; enlarge.hidden = true; unavailable.hidden = false; }, { once: true });
  return h('figure', { class: 'git-connect__screenshot' }, image, unavailable, enlarge,
    h('figcaption', {}, caption, h('span', {}, m.gitconnect_bitbucket_image_language())));
}

/** Uses the existing attachment lightbox pattern and keeps keyboard focus inside the setup flow. */
function openScreenshot(source: string, caption: string, opener: HTMLButtonElement): void {
  const owner = opener.closest('dialog');
  const close = h('button', { type: 'button', class: 'cai-lightbox__btn', title: m.common_close(), 'aria-label': m.common_close() }, icon('bx-x'));
  const figure = h('figure', { class: 'cai-lightbox__figure' }, h('img', { class: 'cai-lightbox__img', src: source, alt: caption }),
    h('figcaption', { class: 'cai-lightbox__bar' }, h('span', { class: 'cai-lightbox__name' }, caption), close));
  const dialog = h('dialog', { class: 'cai-lightbox', 'aria-label': caption }, figure);
  const ownerClosed = () => dialog.close();
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (event) => { if (event.target === dialog || event.target === figure) dialog.close(); });
  dialog.addEventListener('close', () => { dialog.remove(); owner?.removeEventListener('close', ownerClosed); if (opener.isConnected) opener.focus(); }, { once: true });
  owner?.addEventListener('close', ownerClosed, { once: true });
  document.body.append(dialog); dialog.showModal(); close.focus({ preventScroll: true });
}

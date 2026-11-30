// Подписки на магазины: свежие объявления тех, на кого подписан пользователь.
import { api, auth } from '../api.js';
import { authForm } from '../auth.js';
import { t } from '../i18n.js';
import { $, emptyState, esc, feed } from '../ui.js';

export default function subscriptions({ root, alive, rerender, onLeave }) {
  root.innerHTML = `
    <div class="page-head wide stack">
      <nav class="crumbs" aria-label="${esc(t('mySubs'))}"><a href="/">${esc(t('crumbHome'))}</a><span>/</span><a href="/me">${esc(t('me'))}</a><span>/</span><b>${esc(t('mySubs'))}</b></nav>
      <h1>${esc(t('mySubs'))}</h1>
      <p class="muted">${esc(t('mySubsHint'))}</p>
    </div>`;
  if (!auth.signedIn()) {
    root.insertAdjacentHTML('beforeend', '<div class="narrow login-slot"></div>');
    authForm($('.login-slot', root), { note: t('authSubs'), onDone: rerender });
    return;
  }
  root.insertAdjacentHTML('beforeend', '<div class="feed"></div>');
  const empty = emptyState(t('emptySubs'), t('emptySubsHint'), `<a class="btn" href="/">${esc(t('toHome'))}</a>`);
  onLeave(feed($('.feed', root), () => api('/follows'), { alive, empty }));
}

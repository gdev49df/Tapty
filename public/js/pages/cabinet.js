// Кабинет продавца: что настроено, сколько объявлений и как их смотрят.
import { api, auth } from '../api.js';
import { authForm } from '../auth.js';
import { icon } from '../icons.js';
import { t } from '../i18n.js';
import { $, errorText, esc, priceText } from '../ui.js';

export default async function cabinet({ root, alive, rerender }) {
  root.innerHTML = `
    <div class="page-head wide stack">
      <nav class="crumbs"><a href="/">${esc(t('crumbHome'))}</a><span>/</span><a href="/me">${esc(t('me'))}</a><span>/</span><b>${esc(t('cabinet'))}</b></nav>
      <h1>${esc(t('cabinet'))}</h1>
    </div>
    <div class="cab"></div>`;
  const box = $('.cab', root);
  if (!auth.signedIn()) {
    box.className = 'narrow login-slot';
    authForm(box, { note: t('authWhy'), onDone: rerender });
    return;
  }
  try {
    const [{ items }, { shop }] = await Promise.all([api('/mine'), api('/shop')]);
    if (!alive()) return;
    const live = items.filter((i) => i.status === 'active');
    const sum = (key) => items.reduce((n, i) => n + (i[key] || 0), 0);
    const steps = [
      [Boolean(shop), '/shop', 'store', 'cabStepShop', 'cabStepShopD'],
      [items.length > 0, '/new', 'plus', 'cabStepAd', 'cabStepAdD'],
    ];
    const todo = steps.filter(([done]) => !done);
    box.innerHTML = `
      ${
        todo.length
          ? `<section class="cab-card"><h2>${esc(t('cabSetup'))}</h2><ul class="menu">${todo
              .map(([, href, ic, title, text]) => `<li><a href="${href}">${icon(ic)}<span>${esc(t(title))}<small class="sub">${esc(t(text))}</small></span>${icon('next')}</a></li>`)
              .join('')}</ul></section>`
          : ''
      }
      <div class="cab-stats">${[
        ['cabAds', live.length],
        ['statViews', sum('views')],
        ['statFavs', sum('favs')],
        ['statContacts', sum('contacts')],
      ]
        .map(([key, n]) => `<div><span>${esc(t(key))}</span><b>${n}</b></div>`)
        .join('')}</div>
      <section class="cab-card"><h2>${esc(t('cabTop'))}</h2>${
        items.length
          ? `<ul class="cab-list">${[...items]
              .sort((a, b) => (b.views || 0) - (a.views || 0))
              .slice(0, 10)
              .map((i) => `<li><a href="/item/${i.id}"><span>${esc(i.title)}<small>${esc(priceText(i))}</small></span><b>${icon('eye')}${i.views || 0}</b></a></li>`)
              .join('')}</ul>`
          : `<p class="muted">${esc(t('cabEmpty'))}</p>`
      }</section>`;
  } catch (e) {
    if (alive()) box.innerHTML = `<p class="muted">${esc(errorText(e))}</p>`;
  }
}

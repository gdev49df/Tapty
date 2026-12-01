// Кабинет продавца: слева карточка продавца, справа вкладки «Обзор», «Товары», «Статистика» и «Профиль».
import { api, auth, currentUser } from '../api.js';
import { authForm } from '../auth.js';
import { icon } from '../icons.js';
import { t } from '../i18n.js';
import { $, $$, errorText, esc, initial, priceText } from '../ui.js';
import myShop from './myshop.js';

const TABS = [
  ['', 'cbOverview'],
  ['ads', 'cbProducts'],
  ['stats', 'cbStats'],
  ['profile', 'cbProfile'],
];

export default async function cabinet(ctx) {
  const { root, alive, rerender, params } = ctx;
  const tab = TABS.some(([id]) => id === (params[0] || '')) ? params[0] || '' : '';
  const tabName = t(TABS.find(([id]) => id === tab)[1]);
  root.innerHTML = `
    <div class="page-head wide stack">
      <nav class="crumbs"><a href="/">${esc(t('crumbHome'))}</a><span>/</span><a href="/me">${esc(t('me'))}</a><span>/</span>${
        tab ? `<a href="/cabinet">${esc(t('cabinet'))}</a><span>/</span><b>${esc(tabName)}</b>` : `<b>${esc(t('cabinet'))}</b>`
      }</nav>
    </div>
    <div class="cab-shell"></div>`;
  const shell = $('.cab-shell', root);
  if (!auth.signedIn()) {
    shell.className = 'narrow login-slot';
    authForm(shell, { note: t('authWhy'), onDone: rerender });
    return;
  }

  let items;
  let shop;
  let user;
  try {
    [{ items }, { shop }, user] = await Promise.all([api('/mine'), api('/shop'), currentUser()]);
  } catch (e) {
    if (alive()) shell.innerHTML = `<p class="muted">${esc(errorText(e))}</p>`;
    return;
  }
  if (!alive()) return;

  const live = items.filter((i) => i.status === 'active');
  const name = shop?.name || user?.name || '';
  const showcase = shop?.status === 'approved' ? `/shop/${shop.id}` : '/cabinet/profile';
  shell.innerHTML = `
    <aside class="cab-side">
      <span class="avatar cab-avatar" aria-hidden="true">${shop?.logo ? `<img src="/p/${shop.logo}/t" alt="">` : initial(name)}</span>
      <small>${esc(t('cabinet'))}</small>
      <strong>${esc(name)}</strong>
      <span class="cab-count">${live.length} ${esc(t('cbOnSale'))}</span>
      <a class="btn wide" href="/new">${icon('plus')}${esc(t('cbNewItem'))}</a>
      <a class="btn ghost wide" href="${showcase}">${esc(t('cbShowcase'))}</a>
    </aside>
    <div class="cab-main">
      <nav class="cab-tabs" aria-label="${esc(t('cabinet'))}">${TABS.map(
        ([id, key]) => `<a href="/cabinet${id ? `/${id}` : ''}"${id === tab ? ' aria-current="page"' : ''}>${esc(t(key))}</a>`
      ).join('')}</nav>
      <div class="cab-pane"></div>
    </div>`;
  const pane = $('.cab-pane', shell);
  const sum = (key) => items.reduce((n, i) => n + (i[key] || 0), 0);
  const stat = (key, n) => `<div><span>${esc(t(key))}</span><b>${n.toLocaleString('ru-RU')}</b></div>`;

  if (tab === 'profile') {
    await myShop({ ...ctx, root: pane, embedded: true, back: () => {} });
    return;
  }

  if (tab === 'ads') {
    const groups = {
      active: (i) => i.status === 'active',
      review: (i) => i.status === 'hidden' && !i.hideReason,
      off: (i) => i.status !== 'active' && !(i.status === 'hidden' && !i.hideReason),
    };
    let current = 'active';
    const draw = () => {
      const list = items.filter(groups[current]);
      pane.innerHTML = `
        <div class="cab-title"><h2>${esc(t('cbMyAds'))}</h2><a class="btn small" href="/new">${icon('plus')}${esc(t('cbCreate'))}</a></div>
        <div class="cab-chips" role="group">${[['active', 'cbActive'], ['review', 'cbReview'], ['off', 'cbInactive']]
          .map(([id, key]) => `<button type="button" data-g="${id}" aria-pressed="${id === current}">${esc(t(key))}<b>${items.filter(groups[id]).length}</b></button>`)
          .join('')}</div>
        ${
          list.length
            ? `<ul class="cab-ads">${list
                .map(
                  (i) => `<li><a href="/item/${i.id}" class="cab-ad">
                    <span class="my-photo">${i.photo ? `<img src="/p/${i.photo}/t" alt="" loading="lazy">` : icon('camera')}</span>
                    <span><strong>${esc(i.title)}</strong><b>${esc(priceText(i))}</b><small class="st-${i.status}">${esc(t(`st_${i.status}`))}</small></span>
                    <span class="cab-ad-views">${icon('eye')}${i.views || 0}</span></a>
                    <a class="btn small ghost" href="/edit/${i.id}">${esc(t('edit'))}</a></li>`
                )
                .join('')}</ul>`
            : `<div class="cab-empty"><b>${esc(t(`cbNone_${current}`))}</b><p>${esc(t('cbNoneHint'))}</p></div>`
        }`;
      $$('[data-g]', pane).forEach((b) => (b.onclick = () => ((current = b.dataset.g), draw())));
    };
    draw();
    return;
  }

  if (tab === 'stats') {
    pane.innerHTML = `
      <h2 class="cab-h">${esc(t('cbStatsTitle'))}</h2>
      <div class="cab-stats three">${stat('statViews', sum('views'))}${stat('statFavs', sum('favs'))}${stat('statContacts', sum('contacts'))}</div>
      <section class="cab-card"><h2>${esc(t('cabTop'))}</h2>${
        items.length
          ? `<ul class="cab-list">${[...items]
              .sort((a, b) => (b.views || 0) - (a.views || 0))
              .slice(0, 20)
              .map((i) => `<li><a href="/item/${i.id}"><span>${esc(i.title)}<small>${esc(priceText(i))}</small></span><b>${icon('eye')}${i.views || 0}<i>${icon('heart')}${i.favs || 0}</i></b></a></li>`)
              .join('')}</ul>`
          : `<p class="muted">${esc(t('cabEmpty'))}</p>`
      }</section>`;
    return;
  }

  // Обзор: что осталось настроить и общие цифры
  const steps = [
    [Boolean(shop?.logo), '/cabinet/profile', 'cbStPhoto', 'cbStPhotoD'],
    [Boolean(shop?.city), '/cabinet/profile', 'cbStCity', 'cbStCityD'],
    [Boolean(shop?.phone), '/cabinet/profile', 'cbStContacts', 'cbStContactsD'],
    [Boolean(shop?.about), '/cabinet/profile', 'cbStAbout', 'cbStAboutD'],
    [items.length > 0, '/new', 'cbStAd', 'cbStAdD'],
  ];
  const done = steps.filter(([ok]) => ok).length;
  pane.innerHTML = `
    ${
      done < steps.length
        ? `<section class="cab-card cab-setup">
            <div class="cab-setup-head"><h2>${esc(t('cbSetup'))}</h2><span>${done} ${esc(t('cbOf'))} ${steps.length}</span></div>
            <div class="cab-bar"><i></i></div>
            <ul class="cab-steps">${steps
              .map(([ok, href, title, text]) => `<li${ok ? ' class="done"' : ''}><a href="${href}">
                <span class="cab-check">${ok ? icon('check') : ''}</span>
                <span><strong>${esc(t(title))}</strong><small>${esc(t(text))}</small></span>${ok ? '' : icon('next')}</a></li>`)
              .join('')}</ul>
          </section>`
        : ''
    }
    <h2 class="cab-h">${esc(t('cbStatsTitle'))}</h2>
    <div class="cab-stats">${stat('cabAds', live.length)}${stat('statViews', sum('views'))}${stat('statFavs', sum('favs'))}${stat('statContacts', sum('contacts'))}</div>`;
  // inline-стили запрещены политикой безопасности страницы, поэтому ширина задаётся из кода
  const bar = $('.cab-bar i', pane);
  if (bar) bar.style.width = `${(done / steps.length) * 100}%`;
}

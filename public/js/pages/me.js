import { api, currentUser, signOut } from '../api.js';
import { authForm, codeSheet, deleteSheet, passwordSheet } from '../auth.js';
import { askDeleteListing } from '../dialogs.js';
import { icon } from '../icons.js';
import { lang, t } from '../i18n.js';
import { setTheme, themeMode } from '../theme.js';
import { store } from '../store.js';
import { disablePush, enablePush, pushStatus } from '../push.js';
import { $, $$, cityName, cityOptions, dateText, errorText, esc, hiddenWhy, initial, pick, priceText, sheet, toast } from '../ui.js';

export default async function me({ root, alive, rerender }) {
  root.innerHTML = `
    <div class="page-head"><h1>${esc(t('me'))}</h1></div>
    <div class="narrow">
      <section class="account"></section>
      <div class="groups"></div>
      <section id="ads" hidden><h2>${esc(t('myAds'))}</h2><div class="mine"><p class="muted">…</p></div></section>
      <p class="credit">Разработано gDev</p>
    </div>`;

  drawMenu();
  const list = $('.mine', root);
  const account = $('.account', root);

  try {
    const user = await currentUser();
    if (!alive()) return;
    if (user) {
      account.innerHTML = `
        <div class="seller">
          <span class="avatar" aria-hidden="true">${initial(user.name)}</span>
          <div><strong>${esc(user.name)}</strong><small>${esc(user.google ? user.email : user.login)}</small></div>
          <button class="icon-btn" data-logout aria-label="${esc(t('logout'))}">${icon('logout')}</button>
        </div>
        <ul class="menu">
          ${
            user.google
              ? ''
              : `<li><button data-security="password">${icon('lock')}<span>${esc(t('changePassword'))}</span><small></small>${icon('next')}</button></li>
                 <li><button data-security="code">${icon('key')}<span>${esc(t('codeTitle'))}</span><small${user.recovery ? '' : ' class="todo"'}>${esc(t(user.recovery ? 'codeExists' : 'codeMissing'))}</small>${icon('next')}</button></li>`
          }
          <li><button class="danger" data-security="delete">${icon('trash')}<span>${esc(t('deleteAccount'))}</span><small></small>${icon('next')}</button></li>
        </ul>`;
      drawMenu(user);
      paintPush();
      $('#ads', root).hidden = false;
      const security = { password: () => passwordSheet(user), code: () => codeSheet(user, rerender), delete: () => deleteSheet(user, rerender) };
      $$('[data-security]', account).forEach((b) => {
        b.onclick = security[b.dataset.security];
      });
      $('[data-logout]', account).onclick = async () => {
        await signOut();
        rerender();
      };
      // состояние магазина подгружается следом и не задерживает список объявлений
      api('/shop')
        .then(({ shop }) => {
          if (!alive() || !shop) return;
          const row = $('[data-shop]', root);
          $('span', row).textContent = t('shopMine');
          const state = $('small', row);
          state.textContent = t(`shopSt_${shop.status}`);
          if (shop.status === 'rejected') state.className = 'todo';
        })
        .catch(() => {});
    } else {
      account.classList.add('auth-window');
      $('.page-head h1', root).textContent = t('signIn');
      authForm(account, { note: t('authWhy'), onDone: rerender });
    }
  } catch (e) {
    if (!alive()) return;
    account.innerHTML = `<p class="muted">${esc(errorText(e))}</p>`;
  }
  if (!$('#ads', root).hidden) await loadMine();

  async function loadMine() {
    let items;
    try {
      ({ items } = await api('/mine'));
    } catch (e) {
      if (!alive()) return;
      list.innerHTML = `<p>${esc(errorText(e))}</p><button class="btn ghost">${esc(t('retry'))}</button>`;
      $('button', list).onclick = loadMine;
      return;
    }
    if (!alive()) return;
    const count = $('[data-ads-count]', root);
    if (count) count.textContent = items.length || '';
    if (!items.length) {
      list.innerHTML = `<p class="muted">${esc(t('noAds'))}</p><a class="btn" href="/new">${icon('plus')}${esc(t('postAd'))}</a>`;
      return;
    }
    const button = (id, action, text, cls = 'ghost') => `<button class="btn small ${cls}" data-id="${id}" data-action="${action}">${esc(text)}</button>`;
    list.innerHTML = items
      .map((i) => {
        const actions = [];
        if (i.status === 'active') actions.push(button(i.id, 'sold', t('sold')));
        if (i.status === 'sold') actions.push(button(i.id, 'restore', t('restore'), ''));
        if (i.status === 'expired') actions.push(button(i.id, 'extend', t('extend'), ''));
        if (i.status !== 'hidden') {
          actions.push(`<a class="btn small ghost" href="/edit/${i.id}">${esc(t('edit'))}</a>`);
          actions.push(button(i.id, 'delete', t('remove')));
        }
        const state = i.status === 'active' ? `${t('activeUntil')} ${dateText(i.expiresAt)}` : t(`st_${i.status}`);
        return `<article class="my">
          <a href="/item/${i.id}" class="my-main">
            <span class="my-photo">${i.photo ? `<img src="/p/${i.photo}/t" alt="" loading="lazy">` : icon('camera')}</span>
            <span><strong>${esc(i.title)}</strong><b>${esc(priceText(i))}</b>
              <small class="st-${i.status}">${esc(state)}</small></span>
          </a>
          ${i.status === 'hidden' ? hiddenWhy(i.hideReason) : ''}
          <dl class="my-stats">${[['eye', 'statViews', i.views], ['heart', 'statFavs', i.favs], ['phone', 'statContacts', i.contacts]]
            .map(([ic, key, n]) => `<div><dt>${esc(t(key))}</dt><dd>${icon(ic)}${n}</dd></div>`)
            .join('')}</dl>
          <div class="my-actions">${actions.join('')}</div>
        </article>`;
      })
      .join('');
  }

  list.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const { id, action } = btn.dataset;
    const run = async () => {
      btn.disabled = true;
      try {
        if (action === 'delete') {
          await api(`/listings/${id}`, { method: 'DELETE' });
          toast(t('removed'));
        } else {
          await api(`/listings/${id}/status`, { method: 'POST', body: { action } });
          toast(t('saved'));
        }
        await loadMine();
      } catch (err) {
        btn.disabled = false;
        toast(errorText(err));
      }
    };
    if (action !== 'delete') return run();
    askDeleteListing(run);
  });

  function drawMenu(user = null) {
    const menu = $('.groups', root);
    const city = store.get('city', '');
    const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
    const inner = (ic, text, value, extra = '') => `${icon(ic)}<span>${esc(text)}</span><small${extra}>${esc(value)}</small>${icon('next')}`;
    const link = (href, ic, text, value = '', attrs = '') => `<li><a href="${href}"${attrs}>${inner(ic, text, value)}</a></li>`;
    const row = (name, ic, text, value = '') => `<li><button data-menu="${name}">${inner(ic, text, value)}</button></li>`;
    const group = (title, rows) => `<section><h2>${esc(title)}</h2><ul class="menu">${rows.join('')}</ul></section>`;
    menu.innerHTML = [
      user &&
        group(t('gSell'), [
          `<li><a href="/shop" data-shop>${inner('store', t('shopProfile'), '')}</a></li>`,
          `<li><button data-menu="ads">${icon('grid')}<span>${esc(t('myAds'))}</span><small data-ads-count></small>${icon('next')}</button></li>`,
          link('/cabinet', 'sliders', t('cabinet')),
        ]),
      user && group(t('gBuy'), [link('/fav', 'heart', t('fav')), link('/subscriptions', 'pushpin', t('mySubs')), link('/chats', 'chat', t('messages'))]),
      group(t('gLook'), [
        row('theme', 'moon', t('themeSite'), t({ auto: 'themeAuto', light: 'themeLight', dark: 'themeDark' }[themeMode()])),
        row('lang', 'globe', t('language'), lang() === 'kk' ? 'Қазақша' : 'Русский'),
        row('city', 'pin', t('city'), city ? cityName(city) : t('allKz')),
        user && row('push', 'bell', t('notifs')),
        standalone ? '' : row('install', 'download', t('install')),
      ]),
      group(t('support'), [link('https://t.me/ssllxxxas', 'chat', t('supportTg'), '', ' target="_blank" rel="noopener"')]),
      group(t('gInfo'), [link('/docs', 'file', t('allDocs'))]),
    ]
      .filter(Boolean)
      .join('');
    menu.onclick = async (e) => {
      const name = e.target.closest('[data-menu]')?.dataset.menu;
      if (name === 'ads') $('#ads', root).scrollIntoView({ behavior: 'smooth', block: 'start' });
      if (name === 'city') {
        const value = await pick(t('chooseCity'), [{ value: '', label: t('allKz') }, ...cityOptions()], city);
        if (value !== undefined) (store.set('city', value), rerender());
      }
      if (name === 'lang') {
        const value = await pick(t('language'), [{ value: 'ru', label: 'Русский' }, { value: 'kk', label: 'Қазақша' }], lang());
        if (value) (store.set('lang', value), rerender());
      }
      if (name === 'theme') {
        const value = await pick(t('theme'), [{ value: 'auto', label: t('themeAuto') }, { value: 'light', label: t('themeLight') }, { value: 'dark', label: t('themeDark') }], themeMode());
        if (value) {
          setTheme(value);
          $('[data-menu="theme"] small', root).textContent = t({ auto: 'themeAuto', light: 'themeLight', dark: 'themeDark' }[themeMode()]);
        }
      }
      if (name === 'install') install();
      if (name === 'push') togglePush();
    };
  }

  const pushText = { on: 'notifsOn', off: 'notifsOff', denied: 'notifsDenied', unsupported: 'notifsNone' };
  async function paintPush() {
    const small = $('[data-menu="push"] small', root);
    if (!small) return;
    const status = await pushStatus();
    if (alive() && small.isConnected) small.textContent = t(pushText[status]);
  }
  async function togglePush() {
    const status = await pushStatus();
    if (status === 'denied' || status === 'unsupported') {
      sheet(`<p>${esc(t(status === 'denied' ? 'notifsDeniedHelp' : 'notifsNoneHelp'))}</p>`, { title: t('notifs') });
      return;
    }
    try {
      if (status === 'on') await disablePush();
      else await enablePush();
    } catch (e) {
      sheet(`<p>${esc(errorText(e))}</p>`, { title: t('notifs') });
    }
    paintPush();
  }

  async function install() {
    if (window.installPrompt) {
      window.installPrompt.prompt();
      window.installPrompt = null;
      return;
    }
    const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    sheet(
      ios
        ? `<ol class="steps"><li>${icon('share')}<span>${esc(t('iosStep1'))}</span></li><li>${icon('squareplus')}<span>${esc(t('iosStep2'))}</span></li></ol>`
        : `<p>${esc(t('androidStep'))}</p>`,
      { title: t('install') }
    );
  }
}

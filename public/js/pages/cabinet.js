// Кабинет продавца: слева карточка продавца, справа вкладки «Обзор», «Товары», «Статистика» и «Профиль».
import { api, auth, currentUser } from '../api.js';
import { authForm } from '../auth.js';
import { icon } from '../icons.js';
import { label, lang, t } from '../i18n.js';
import { store } from '../store.js';
import { $, $$, errorText, esc, initial, priceText, toast } from '../ui.js';
import { CITIES, LIMITS } from '../catalog.js';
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
    await drawProfile(ctx, pane, shop);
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
    drawStats(pane, items, alive);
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


// ——— Статистика по дням ———
const METRICS = [
  ['views', 'statViews'],
  ['favs', 'statFavs'],
  ['chats', 'statChats'],
  ['contacts', 'statContacts'],
];
const DAY_MS = 86400000;

async function drawStats(pane, items, alive) {
  let days = Number(store.get('statDays')) || 30;
  let metric = 'views';
  let data = null;
  const load = async () => {
    pane.innerHTML = `<h2 class="cab-h">${esc(t('cbStatsTitle'))}</h2><div class="skeleton cab-skel"></div>`;
    try {
      data = await api(`/stats?days=${days}`);
    } catch (e) {
      if (alive()) pane.innerHTML = `<p class="muted">${esc(errorText(e))}</p>`;
      return;
    }
    if (alive()) draw();
  };
  const fmt = (n) => Number(n).toLocaleString('ru-RU');
  const date = (i) => new Date(data.from * 1000 + i * DAY_MS).toLocaleDateString(lang() === 'kk' ? 'kk-KZ' : 'ru-RU', { day: 'numeric', month: 'short' });
  const change = (k) => {
    const now = data.total[k], was = data.before[k];
    if (!was && !now) return '';
    if (!was) return `<i class="up">+${fmt(now)}</i>`;
    const pct = Math.round(((now - was) / was) * 100);
    return `<i class="${pct >= 0 ? 'up' : 'down'}">${pct >= 0 ? '+' : ''}${pct}%</i>`;
  };
  const draw = () => {
    const values = data.series[metric];
    const max = Math.max(1, ...values);
    const top = niceMax(max);
    const W = 720, H = 220, L = 36, B = 24, T = 8, R = 4;
    const iw = W - L - R, ih = H - T - B, step = iw / values.length, bar = Math.max(2, Math.min(18, step * 0.62));
    const grid = [0, 0.5, 1].map((f) => {
      const y = T + ih - ih * f;
      return `<line x1="${L}" x2="${W - R}" y1="${y}" y2="${y}" class="ch-grid"/><text x="${L - 6}" y="${y + 4}" class="ch-lab" text-anchor="end">${fmt(Math.round(top * f))}</text>`;
    }).join('');
    const every = days === 7 ? 1 : days === 30 ? 5 : 15;
    const bars = values.map((v, i) => {
      const h = v ? Math.max(3, (v / top) * ih) : 0;
      const x = L + step * i + (step - bar) / 2;
      return `<rect class="ch-hit" data-i="${i}" x="${L + step * i}" y="${T}" width="${step}" height="${ih}"/>${h ? `<rect class="ch-bar${i === values.length - 1 ? ' now' : ''}" x="${x}" y="${T + ih - h}" width="${bar}" height="${h}" rx="${Math.min(4, bar / 2)}"/>` : ''}`;
    }).join('');
    const ticks = values.map((_, i) => ((values.length - 1 - i) % every === 0 ? `<text x="${L + step * i + step / 2}" y="${H - 6}" class="ch-lab" text-anchor="middle">${esc(date(i))}</text>` : '')).join('');
    const sums = data.total;
    const empty = !sums[metric];
    pane.innerHTML = `
      <div class="cab-statshead">
        <h2 class="cab-h">${esc(t('cbStatsTitle'))}</h2>
        <div class="cab-seg" role="group">${[7, 30, 90].map((d) => `<button data-d="${d}" aria-pressed="${d === days}">${d} ${esc(t('statDaysShort'))}</button>`).join('')}</div>
      </div>
      <div class="cab-metrics">${METRICS.map(([k, label]) => `<button data-m="${k}" aria-pressed="${k === metric}"><span>${esc(t(label))}</span><b>${fmt(sums[k])}</b><small>${change(k)}${data.before[k] ? ` ${esc(t('statVsPrev'))}` : ''}</small></button>`).join('')}</div>
      <section class="cab-card cab-chart">
        <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(t(METRICS.find(([k]) => k === metric)[1]))}">${grid}${bars}${ticks}</svg>
        <div class="ch-tip" hidden></div>
        ${empty ? `<p class="muted ch-empty">${esc(t('statNoData'))}</p>` : ''}
        ${data.first && data.first > data.from ? `<small class="muted">${esc(t('statSince'))} ${esc(new Date(data.first * 1000).toLocaleDateString(lang() === 'kk' ? 'kk-KZ' : 'ru-RU', { day: 'numeric', month: 'long' }))}</small>` : ''}
      </section>
      <section class="cab-card"><h2>${esc(t('cabTop'))}</h2>${
        data.items.length
          ? `<ul class="cab-list">${data.items.map((i) => `<li><a href="/item/${i.id}"><span>${esc(i.title)}</span><b>${icon('eye')}${fmt(i.views)}<i>${icon('heart')}${fmt(i.favs)}</i></b></a></li>`).join('')}</ul>`
          : `<p class="muted">${esc(t('cabEmpty'))}</p>`
      }</section>`;
    $$('[data-d]', pane).forEach((b) => (b.onclick = () => ((days = Number(b.dataset.d)), store.set('statDays', days), load())));
    $$('[data-m]', pane).forEach((b) => (b.onclick = () => ((metric = b.dataset.m), draw())));
    const tip = $('.ch-tip', pane), box = $('.cab-chart', pane);
    $$('.ch-hit', pane).forEach((r) => {
      const show = () => {
        const i = Number(r.dataset.i), rb = r.getBoundingClientRect(), bb = box.getBoundingClientRect();
        tip.hidden = false;
        tip.innerHTML = `<b>${fmt(values[i])}</b> ${esc(t(METRICS.find(([k]) => k === metric)[1]).toLowerCase())}<small>${esc(date(i))}</small>`;
        tip.style.left = `${Math.min(Math.max(rb.left + rb.width / 2 - bb.left, 60), bb.width - 60)}px`;
        tip.style.top = `${rb.top - bb.top + 8}px`;
      };
      r.onmouseenter = show;
      r.onclick = show;
      r.onmouseleave = () => (tip.hidden = true);
    });
  };
  await load();
}

// Округляет верх шкалы до «красивого» числа, чтобы подписи не прыгали.
function niceMax(n) {
  if (n <= 4) return 4;
  const p = 10 ** Math.floor(Math.log10(n));
  for (const m of [1, 2, 4, 5, 10]) if (m * p >= n) return m * p;
  return n;
}


// ——— Профиль: частный или магазин ———
async function drawProfile(ctx, pane, shop) {
  let kind = shop ? 'shop' : store.get('profileKind') === 'shop' ? 'shop' : 'private';
  const draw = () => {
    pane.innerHTML = `
      <div class="cab-kind" role="group" aria-label="${esc(t('cbKind'))}">
        ${[['private', 'cbKindPrivate'], ['shop', 'cbKindShop']].map(([k, key]) => `<button data-k="${k}" aria-pressed="${k === kind}">${esc(t(key))}</button>`).join('')}
      </div>
      <p class="muted cab-kind-note">${esc(t(kind === 'shop' ? 'cbKindShopNote' : 'cbKindPrivateNote'))}</p>
      <div class="cab-kind-body"></div>`;
    $$('[data-k]', pane).forEach((b) => (b.onclick = () => { kind = b.dataset.k; store.set('profileKind', kind); draw(); }));
    const body = $('.cab-kind-body', pane);
    if (kind === 'shop') myShop({ ...ctx, root: body, embedded: true, back: () => {} });
    else privateForm(ctx, body);
  };
  draw();
}

async function privateForm({ alive }, box) {
  let profile;
  try {
    ({ profile } = await api('/profile'));
  } catch (e) {
    if (alive()) box.innerHTML = `<p class="muted">${esc(errorText(e))}</p>`;
    return;
  }
  if (!alive()) return;
  box.innerHTML = `
    <form class="form cab-private" novalidate>
      <label class="field"><span>${esc(t('city'))}</span>
        <select class="input" name="city"><option value="">${esc(t('choose'))}</option>
        ${CITIES.map((c) => `<option value="${c.id}"${profile.city === c.id ? ' selected' : ''}>${esc(label(c))}</option>`).join('')}</select></label>
      <label class="field"><span>${esc(t('cbAboutMe'))}</span>
        <textarea class="input" name="about" rows="4" maxlength="${LIMITS.profileAboutMax}" placeholder="${esc(t('cbAboutMeHint'))}">${esc(profile.about)}</textarea></label>
      <p class="form-error" role="alert"></p>
      <button class="btn wide submit">${esc(t('save'))}</button>
    </form>`;
  const form = $('form', box);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const btn = $('.submit', form);
    btn.disabled = true;
    $('.form-error', form).textContent = '';
    try {
      await api('/profile', { method: 'PUT', body: { city: form.elements.city.value, about: form.elements.about.value } });
      toast(t('saved'));
    } catch (err) {
      $('.form-error', form).textContent = errorText(err);
    }
    btn.disabled = false;
  };
}

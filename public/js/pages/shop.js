// Страница магазина: кто он, где находится и все его объявления.
import { api, auth } from '../api.js';
import { icon } from '../icons.js';
import { shareSheet } from '../share.js';
import { adsCount, reviewsCount, t } from '../i18n.js';
import { $, cardHtml, cityName, copyText, emptyState, errorText, esc, phoneText, ratingText, shopBadge, shopLogo, sinceText, skeleton, stars, sheet, toast, verifiedBadge } from '../ui.js';

// Карточка магазина: на странице магазина и в предпросмотре у модератора.
export function shopCard(shop, seller, ads, { reviewsAt = '', actions = '' } = {}) {
  const place = [cityName(shop.city), shop.address].filter(Boolean).join(', ');
  return `
    <section class="shop-card">
      <div class="shop-top">
        ${shopLogo(shop)}
        <div><h2>${esc(shop.name)}</h2>${shopBadge()}</div>
      </div>
      ${
        seller.reviews && reviewsAt
          ? `<a class="rating" href="${reviewsAt}">${stars(seller.rating)}<b>${esc(ratingText(seller.rating))}</b><span>${esc(reviewsCount(seller.reviews))}</span></a>`
          : ''
      }
      ${seller.verified ? verifiedBadge() : ''}
      <p class="desc">${esc(shop.about)}</p>
      <p class="meta">${icon('pin')}${esc(place)}</p>
      ${shop.hours ? `<p class="meta">${icon('clock')}${esc(shop.hours)}</p>` : ''}
      <p class="muted small">${esc(sinceText(shop.since))} · ${esc(adsCount(ads))}</p>
      ${actions}
    </section>`;
}

export default async function shopPage({ root, params, alive, back }) {
  // в ссылке — короткое имя магазина (/store/имя) или номер из старых ссылок (/shop/12)
  let key = params[0];
  try {
    key = decodeURIComponent(key);
  } catch {}
  root.innerHTML = `
    <div class="page-head wide"><button class="icon-btn" data-back aria-label="${esc(t('back'))}">${icon('back')}</button><h1>${esc(t('shop'))}</h1></div>
    <div class="shop-page"><div class="grid">${skeleton(4)}</div></div>`;
  $('[data-back]', root).onclick = back;
  const box = $('.shop-page', root);

  let data;
  try {
    data = await api(`/shops/${encodeURIComponent(key)}`);
  } catch (e) {
    if (!alive()) return;
    box.innerHTML = emptyState(
      e.status === 404 ? t('shopNotFound') : errorText(e),
      '',
      `<a class="btn" href="/">${esc(t('toHome'))}</a>`
    );
    return;
  }
  if (!alive()) return;
  const { shop, seller, items } = data;
  const id = shop.id;
  const canonical = `/store/${encodeURIComponent(shop.slug)}`;
  if (location.pathname !== canonical) history.replaceState(history.state, '', canonical);
  const actions = `
      <div class="shop-actions">
        ${shop.mine ? `<a class="btn" href="/cabinet/profile">${icon('edit')}${esc(t('edit'))}</a>` : `<button type="button" class="btn" data-call>${icon('phone')}${esc(t('shopPhoneShow'))}</button>`}
        ${shop.mine ? '' : `<button type="button" class="btn ghost" data-follow aria-pressed="${Boolean(shop.following)}">${esc(t(shop.following ? 'following' : 'follow'))}</button>`}
        <button type="button" class="btn ghost" data-share>${icon('share')}${esc(t('share'))}</button>
      </div>`;
  // с карточки магазина оценка ведёт к отзывам продавца
  const reviewsAt = items.length ? `/seller/${items[0].id}` : '';
  box.innerHTML = `
    ${shopCard(shop, seller, items.length, { reviewsAt, actions })}
    ${items.length ? `<div class="grid">${items.map(cardHtml).join('')}</div>` : `<p class="muted">${esc(t('shopEmpty'))}</p>`}`;

  const followBtn = $('[data-follow]', box);
  if (followBtn)
    followBtn.onclick = async () => {
      if (!auth.signedIn()) return toast(t('authSubs'));
      const on = followBtn.getAttribute('aria-pressed') !== 'true';
      try {
        await api(`/shops/${id}/follow`, { method: on ? 'PUT' : 'DELETE' });
        followBtn.setAttribute('aria-pressed', on);
        followBtn.textContent = t(on ? 'following' : 'follow');
      } catch (e) {
        toast(errorText(e));
      }
    };

  $('[data-share]', box).onclick = () =>
    shareSheet({
      title: shop.name,
      text: [shop.name, cityName(shop.city)].filter(Boolean).join(' · '),
      url: `${location.origin}${canonical}`,
    });

  $('[data-call]', box)?.addEventListener('click', async () => {
    const s = sheet('<p class="muted">…</p>', { title: shop.name });
    try {
      const { phone } = await api(`/shops/${id}/contact`, { method: 'POST' });
      s.body.innerHTML = `
        <p class="phone">${esc(phoneText(phone))}</p>
        <div class="stack">
          <a class="btn" href="tel:+${phone}">${icon('phone')}${esc(t('call'))}</a>
          <button class="btn ghost" data-copy>${icon('copy')}${esc(t('copyNumber'))}</button>
        </div>
        <p class="safety">${icon('shield')}<span>${esc(t('safety'))}</span></p>`;
      $('[data-copy]', s.body).onclick = () => copyText(`+${phone}`);
    } catch (e) {
      s.body.innerHTML = `<p>${esc(errorText(e))}</p>`;
    }
  });
}

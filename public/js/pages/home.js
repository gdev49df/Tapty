import { api } from '../api.js';
import { CATEGORIES } from '../catalog.js';
import { label, t } from '../i18n.js';
import { icon } from '../icons.js';
import { seenStrip } from '../recent.js';
import { store } from '../store.js';
import { $, $$, closeSheet, emptyState, esc, feed, sheet } from '../ui.js';

// Лента сохраняется, чтобы после просмотра товара вернуться на то же место.
let cache = null;

// Семь категорий на виду, остальные открываются плиткой «Другое».
const MAIN = ['clothes', 'electronics', 'transport', 'realty', 'kids', 'home_garden', 'jobs'];
// Для этих категорий картинки нет, вместо неё значок.
const ICONS = ['other'];
// Имя файла картинки, если оно не совпадает с id категории.
const PICTURES = { electronics: 'gadgets' };

const art = (id) =>
  ICONS.includes(id)
    ? `<span><img class="cat-icon" src="/img/cat/${id}.svg" alt="" width="44" height="44" decoding="async"></span>`
    : `<span><img src="/img/cat/${PICTURES[id] || id}.webp" alt="" width="300" height="300" decoding="async"></span>`;

const tile = (c, selected) =>
  `<button class="cat" data-cat="${c.id}" aria-pressed="${c.id === selected}">${art(c.id)}${esc(label(c))}</button>`;

export default function home({ root, alive, onLeave, restored, go }) {
  const city = store.get('city', '');
  const cat = cache?.cat ?? '';
  if (!restored || !cache || cache.city !== city) cache = { city, cat, state: { items: [], next: 0 } };

  const main = CATEGORIES.filter((c) => MAIN.includes(c.id));
  const rest = CATEGORIES.filter((c) => !MAIN.includes(c.id));
  const hidden = (id) => rest.some((c) => c.id === id);

  root.innerHTML = `
    <div class="cats" role="group" aria-label="${esc(t('category'))}">
      ${main.map((c) => tile(c, cat)).join('')}
      <button class="cat" data-more aria-haspopup="dialog" aria-current="${hidden(cat)}">${art('other')}${esc(label(CATEGORIES.find((c) => c.id === 'other')))}</button>
    </div>
    <form class="ask">
      <a class="ask-head" href="/assistant"><img src="/img/logo.webp" alt="" width="48" height="48"><span><strong>${esc(t('aiTitle'))}</strong><small>${esc(t('aiTeaser'))}</small></span></a>
      <div class="ask-field">
        <input name="q" maxlength="200" autocomplete="off" enterkeyhint="search" placeholder="${esc(t('aiHome'))}" aria-label="${esc(t('aiInput'))}">
        <button class="ai-send" aria-label="${esc(t('aiFind'))}">${icon('send')}</button>
      </div>
    </form>
    <section class="seen" hidden></section>
    <div class="feed-head"><h1></h1><span></span></div>
    <div class="feed"></div>`;

  let stop = () => {};
  const start = () => {
    stop();
    const entry = cache;
    const { cat: current, state } = entry;
    const title = () => {
      $('.feed-head h1', root).textContent = label(CATEGORIES.find((c) => c.id === current)) || t('allAds');
      $('.feed-head span', root).textContent = entry.total ?? '';
    };
    title();
    stop = feed(
      $('.feed', root),
      async (offset) => {
        const data = await api(`/listings?${new URLSearchParams({ offset, city, cat: current })}`);
        if (data.total != null) entry.total = data.total;
        if (alive() && cache === entry) title();
        return data;
      },
      {
        state,
        alive: () => alive() && cache.state === state,
        empty: emptyState(t('emptyFeed'), t('emptyFeedHint'), `<a class="btn" href="/new">${esc(t('postAd'))}</a>`),
      }
    );
  };
  start();
  onLeave(() => stop());
  // при выбранной категории недавние только мешали бы
  const recent = $('.seen', root);
  seenStrip(recent, () => alive() && !cache.cat);

  // просьбу можно написать прямо на главной: чат откроется уже с ответом
  $('.ask', root).onsubmit = (e) => {
    e.preventDefault();
    const text = e.target.elements.q.value.trim();
    go(text ? `/assistant?q=${encodeURIComponent(text)}` : '/assistant');
  };

  const cats = $('.cats', root);
  // Повторное нажатие на выбранную категорию снимает фильтр.
  const choose = (id) => {
    const value = id === cache.cat ? '' : id;
    cache = { city, cat: value, state: { items: [], next: 0 } };
    $$('[data-cat]', cats).forEach((b) => b.setAttribute('aria-pressed', b.dataset.cat === value));
    $('[data-more]', cats).setAttribute('aria-current', hidden(value));
    recent.hidden = Boolean(value) || !recent.childElementCount;
    start();
  };
  // после возврата на главную выбранная плитка снова на виду
  $('[aria-pressed="true"], [aria-current="true"]', cats)?.scrollIntoView({ block: 'nearest', inline: 'center' });
  cats.addEventListener('click', (e) => {
    const btn = e.target.closest('.cat');
    if (!btn) return;
    if (btn.dataset.cat) return choose(btn.dataset.cat);
    const { body } = sheet(`<div class="cats">${rest.map((c) => tile(c, cache.cat)).join('')}</div>`, { title: t('moreCats') });
    body.addEventListener('click', (ev) => {
      const picked = ev.target.closest('[data-cat]');
      if (!picked) return;
      closeSheet();
      choose(picked.dataset.cat);
    });
  });
}

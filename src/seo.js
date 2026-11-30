// Страницы категорий и городов на русском и казахском, которые находит поиск:
// /cat/электроника, /cat/electronics/astana, /city/astana и то же с /kk/ в начале.
// Сайт строит их скриптами, а здесь отдаётся готовый html: заголовок, описание, список объявлений.
import { CATEGORIES, CITIES } from '../public/js/catalog.js';
import { now } from './util.js';
import { escHtml, render, shell } from './pages.js';
import { slugOf } from './shops.js';

const LISTED = 24;
const SHOWN = "status = 'active' AND expires_at > ?";

// /kk/cat/electronics/astana → { lang: 'kk', cat, city }. Неизвестные названия — не страница.
export function parse(path) {
  const m = /^(\/kk)?\/(cat|city)\/([a-z_]+)(?:\/([a-z]+))?\/?$/.exec(path);
  if (!m) return null;
  const [, kk, kind, first, second] = m;
  const cat = kind === 'cat' ? CATEGORIES.find((c) => c.id === first) : null;
  const city = CITIES.find((c) => c.id === (kind === 'cat' ? second : first));
  if ((kind === 'cat' && !cat) || (kind === 'city' && (!city || second)) || (second && !city)) return null;
  return { lang: kk ? 'kk' : 'ru', cat, city };
}

const name = (x, lang) => x[lang];
export const address = (origin, lang, cat, city) =>
  `${origin}${lang === 'kk' ? '/kk' : ''}${cat ? `/cat/${cat.id}${city ? `/${city.id}` : ''}` : `/city/${city.id}`}`;

const TEXT = {
  ru: {
    title: (what) => `${what} — объявления | tapty.`,
    all: 'Казахстан',
    h1: (what) => what,
    desc: (what, n) => `${n ? `Актуальных объявлений: ${n}. ` : ''}${what}. Покупайте и продавайте на tapty.: объявление за минуту, без лишних шагов.`,
    list: 'Свежие объявления',
    more: 'Смотрите также',
    empty: 'Здесь пока нет объявлений.',
    ads: 'Все объявления',
    free: 'Даром',
    negotiable: 'Цена договорная',
    swap: 'Обмен',
  },
  kk: {
    title: (what) => `${what} — хабарландырулар | tapty.`,
    all: 'Қазақстан',
    h1: (what) => what,
    desc: (what, n) => `${n ? `Өзекті хабарландырулар: ${n}. ` : ''}${what}. tapty. арқылы сатып алыңыз және сатыңыз: хабарландыру бір минутта.`,
    list: 'Жаңа хабарландырулар',
    more: 'Мыналарды да қараңыз',
    empty: 'Мұнда әзірге хабарландыру жоқ.',
    ads: 'Барлық хабарландырулар',
    free: 'Тегін',
    negotiable: 'Баға келісімді',
    swap: 'Айырбас',
  },
};

const price = (row, lang) => {
  const tx = TEXT[lang];
  if (row.price_type === 'free') return tx.free;
  if (row.price_type === 'negotiable') return tx.negotiable;
  return row.price ? `${row.price.toLocaleString('ru-RU')} ₸` : tx.swap;
};

// Сколько объявлений в каждом сочетании «категория, город»: из этого видно, какие страницы не пустые.
export async function counts(env) {
  const { results } = await env.DB.prepare(`SELECT category, city, COUNT(*) AS n FROM listings WHERE ${SHOWN} GROUP BY category, city`)
    .bind(now())
    .all();
  return results;
}

export async function seoPage(env, url, found) {
  const { lang, cat, city } = found;
  const tx = TEXT[lang];
  const where = [SHOWN];
  const args = [now()];
  if (cat) (where.push('category = ?'), args.push(cat.id));
  if (city) (where.push('city = ?'), args.push(city.id));
  const [{ results: rows }, total, all] = await Promise.all([
    env.DB.prepare(`SELECT id, title, price, price_type, city FROM listings WHERE ${where.join(' AND ')} ORDER BY bumped_at DESC, id DESC LIMIT ${LISTED}`)
      .bind(...args)
      .all(),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM listings WHERE ${where.join(' AND ')}`).bind(...args).first(),
    counts(env),
  ]);
  const what = [cat && name(cat, lang), city && name(city, lang)].filter(Boolean).join(', ') || tx.all;
  const n = total.n;
  const page = (c, s, l = lang) => address(url.origin, l, c, s);

  // куда ещё пойти отсюда: соседние города той же категории или категории того же города
  const links = [];
  const add = (href, text, count) => links.push(`<li><a href="${escHtml(href)}">${escHtml(text)}</a> <small>${count}</small></li>`);
  if (cat && city) add(page(cat), `${name(cat, lang)}, ${tx.all}`, all.filter((r) => r.category === cat.id).reduce((a, r) => a + r.n, 0));
  if (cat && city) add(page(null, city), name(city, lang), all.filter((r) => r.city === city.id).reduce((a, r) => a + r.n, 0));
  if (cat && !city) {
    for (const r of all.filter((r) => r.category === cat.id).sort((a, b) => b.n - a.n).slice(0, 12)) {
      const s = CITIES.find((c) => c.id === r.city);
      if (s) add(page(cat, s), `${name(cat, lang)}, ${name(s, lang)}`, r.n);
    }
  }
  if (!cat) {
    for (const r of all.filter((r) => r.city === city.id).sort((a, b) => b.n - a.n).slice(0, 13)) {
      const c = CATEGORIES.find((x) => x.id === r.category);
      if (c) add(page(c, city), `${name(c, lang)}, ${name(city, lang)}`, r.n);
    }
  }

  const html = `<div class="seo">
    <h1>${escHtml(tx.h1(what))}</h1>
    ${rows.length ? `<h2>${escHtml(tx.list)}</h2><ul>${rows.map((r) => `<li><a href="/item/${r.id}">${escHtml(r.title)}</a>, ${escHtml(price(r, lang))}${r.city !== city?.id ? `, ${escHtml(name(CITIES.find((c) => c.id === r.city) || { [lang]: '' }, lang))}` : ''}</li>`).join('')}</ul>` : `<p>${escHtml(tx.empty)}</p>`}
    ${links.length ? `<h2>${escHtml(tx.more)}</h2><ul>${links.join('')}</ul>` : ''}
    <p><a href="/">${escHtml(tx.ads)}</a></p>
  </div>`;

  const here = page(cat, city);
  return render(await shell(env, url), {
    title: tx.title(what),
    description: tx.desc(what, n),
    url: here,
    canonical: here,
    lang,
    // у пустой страницы нечего показывать в поиске
    robots: n ? undefined : 'noindex',
    alternates: [['ru', page(cat, city, 'ru')], ['kk', page(cat, city, 'kk')], ['x-default', page(cat, city, 'ru')]],
    html,
  });
}

// Карта сайта: главная, непустые страницы категорий и городов на двух языках, магазины и объявления.
export async function sitemap(env, url) {
  const t = now();
  const [all, shops, items] = await Promise.all([
    counts(env),
    env.DB.prepare(`SELECT name FROM shops s WHERE status = 'approved' AND NOT EXISTS (SELECT 1 FROM bans WHERE value IN (s.owner, s.phone))`).all(),
    env.DB.prepare(`SELECT id, bumped_at FROM listings WHERE ${SHOWN} ORDER BY bumped_at DESC LIMIT 20000`).bind(t).all(),
  ]);
  const urls = [[`${url.origin}/`, null]];
  const cats = new Set();
  const cities = new Set();
  for (const r of all) (cats.add(r.category), cities.add(r.city));
  for (const lang of ['ru', 'kk']) {
    for (const c of CATEGORIES.filter((x) => cats.has(x.id))) urls.push([address(url.origin, lang, c, null), null]);
    for (const s of CITIES.filter((x) => cities.has(x.id))) urls.push([address(url.origin, lang, null, s), null]);
    for (const r of all) {
      const c = CATEGORIES.find((x) => x.id === r.category);
      const s = CITIES.find((x) => x.id === r.city);
      if (c && s) urls.push([address(url.origin, lang, c, s), null]);
    }
  }
  for (const s of shops.results) urls.push([`${url.origin}/store/${encodeURIComponent(slugOf(s.name))}`, null]);
  for (const i of items.results) urls.push([`${url.origin}/item/${i.id}`, new Date(i.bumped_at * 1000).toISOString().slice(0, 10)]);
  const body = urls.map(([loc, mod]) => `<url><loc>${escHtml(loc)}</loc>${mod ? `<lastmod>${mod}</lastmod>` : ''}</url>`).join('');
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${body}</urlset>`, {
    headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600' },
  });
}

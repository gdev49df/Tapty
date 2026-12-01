import {
  ALL_PRICE_TYPES, AREAS, CATEGORIES, CITIES, CONDITIONS, LIMITS, PRICE_TYPES, REPORT_REASONS, categoryId, normalizePhone, payRules,
} from '../public/js/catalog.js';
import { DAY, fail, json, limit, hit, normalizeText, now, readJson } from './util.js';
import { deleteOrphans, deletePhotos } from './photos.js';
import { SESSION_DAYS, requireUser } from './auth.js';
import { rating, sellerReviews } from './reviews.js';
import { needles, sameProduct, signature } from './same.js';
import { isBanned } from './bans.js';
import { newAd } from './push.js';
import { profileOf } from './profile.js';
import { moderateListing } from './ai.js';
import { matcher, stopWords } from './site.js';

const PAGE = 20;
const HIDE_AFTER_REPORTS = 5;
export const CARD = 'id, title, price, price_type, city, area, district, condition, photos, bumped_at, old_price, unit';
const priced = (type) => type === 'fixed' || type === 'bargain';

export const parsePhotos = (row) => {
  try {
    return JSON.parse(row.photos);
  } catch {
    return [];
  }
};

export const card = (row) => ({
  id: row.id,
  title: row.title,
  price: row.price,
  priceType: row.price_type,
  oldPrice: row.old_price,
  unit: row.unit,
  city: row.city,
  area: row.area,
  district: row.district,
  condition: row.condition,
  bumpedAt: row.bumped_at,
  photo: parsePhotos(row)[0] || null,
});

// review — ждёт проверки из-за стоп-слов или нейросети: в базе это скрытое объявление с отметкой held.
export const publicStatus = (row) => {
  if (row.status === 'hidden' && row.held) return 'review';
  return row.status === 'active' && row.expires_at <= now() ? 'expired' : row.status;
};

const detail = (row) => ({
  ...card(row),
  description: row.description,
  category: row.category,
  name: row.name,
  photos: parsePhotos(row),
  status: publicStatus(row),
  views: row.views,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
});

export const own = (row) => ({
  ...detail(row),
  phone: row.phone,
  whatsapp: Boolean(row.whatsapp),
  telegram: row.telegram,
  hideReason: row.hide_reason,
});

export async function listListings(env, url) {
  const p = url.searchParams;
  const where = ["status = 'active'", 'expires_at > ?'];
  const args = [now()];

  if (p.has('ids')) {
    const ids = p.get('ids').split(',').map(Number).filter(Number.isInteger).slice(0, 60);
    if (!ids.length) return json({ items: [], next: null });
    const { results } = await env.DB.prepare(
      `SELECT ${CARD} FROM listings WHERE id IN (${ids.map(() => '?').join(',')}) AND ${where.join(' AND ')}`
    )
      .bind(...ids, ...args)
      .all();
    const byId = new Map(results.map((r) => [r.id, card(r)]));
    return json({ items: ids.map((id) => byId.get(id)).filter(Boolean), next: null });
  }

  const add = (sql, value) => {
    where.push(sql);
    args.push(value);
  };
  const cat = categoryId(p.get('cat'));
  if (CATEGORIES.some((c) => c.id === cat)) add('category = ?', cat);
  if (CITIES.some((c) => c.id === p.get('city'))) add('city = ?', p.get('city'));
  if (Object.values(AREAS).flat().some((a) => a.id === p.get('area'))) add('area = ?', p.get('area'));
  if (CONDITIONS.includes(p.get('cond'))) add('condition = ?', p.get('cond'));
  if (ALL_PRICE_TYPES.includes(p.get('type'))) add('price_type = ?', p.get('type'));
  for (const [key, sql] of [['min', 'price >= ?'], ['max', 'price <= ?']]) {
    const n = Number(p.get(key));
    if (!p.get(key) || !Number.isFinite(n) || n < 0) continue;
    add(sql, Math.floor(n));
    // договорную цену с суммой не сравнить
    where.push("price_type != 'negotiable'");
  }
  const words = normalizeText(p.get('q')).slice(0, 80).split(' ').filter(Boolean).slice(0, 5);
  for (const w of words) add('instr(search, ?) > 0', w);

  const order =
    { cheap: "price_type = 'negotiable', price ASC, id DESC", expensive: 'price DESC, id DESC' }[p.get('sort')] ||
    'bumped_at DESC, id DESC';
  const offset = Math.min(Math.max(parseInt(p.get('offset'), 10) || 0, 0), 5000);

  const filter = where.join(' AND ');
  const [{ results }, count] = await Promise.all([
    env.DB.prepare(`SELECT ${CARD} FROM listings WHERE ${filter} ORDER BY ${order} LIMIT ${PAGE + 1} OFFSET ${offset}`)
      .bind(...args)
      .all(),
    // Общее число нужно только для заголовка, поэтому считаем один раз — на первой порции.
    offset ? null : env.DB.prepare(`SELECT COUNT(*) AS total FROM listings WHERE ${filter}`).bind(...args).first(),
  ]);
  return json({
    items: results.slice(0, PAGE).map(card),
    next: results.length > PAGE ? offset + PAGE : null,
    total: count?.total,
  });
}

const LIVE = "status = 'active' AND expires_at > ?";

// Сколько у продавца активных объявлений, с какого момента он на tapty и что о нём пишут.
export async function sellerInfo(env, owner) {
  const [row, marks] = await Promise.all([
    env.DB.prepare(`SELECT MIN(created_at) AS since, SUM(${LIVE}) AS count FROM listings WHERE owner = ?`).bind(now(), owner).first(),
    rating(env, owner),
  ]);
  return { since: row.since, count: row.count || 0, ...marks };
}

// Тот же товар у других продавцов, от дешёвых к дорогим.
async function sameItems(env, row) {
  // услуги и вакансии с одним названием — не один и тот же товар
  if (!priced(row.price_type) || payRules(row.category)) return [];
  const sig = signature(row.title);
  const find = needles(sig);
  if (!find.length) return [];
  const { results } = await env.DB.prepare(
    `SELECT ${CARD} FROM listings WHERE ${LIVE} AND category = ? AND id != ? AND owner != ?
       AND price_type IN ('fixed', 'bargain') AND price BETWEEN ? AND ?
       AND (${find.map(() => 'instr(search, ?) > 0').join(' OR ')})
     ORDER BY bumped_at DESC LIMIT 200`
  )
    // цена, отличающаяся в разы, почти всегда значит другой товар
    .bind(now(), row.category, row.id, row.owner, Math.ceil(row.price / 3), row.price * 3, ...find)
    .all();
  return results
    .filter((r) => r.price !== row.price && sameProduct(sig, signature(r.title)))
    .sort((a, b) => a.price - b.price || b.bumped_at - a.bumped_at)
    .slice(0, 6)
    .map(card);
}

// Три значащие цифры: «около 183 000 ₸» читается лучше, чем «около 182 750 ₸».
const rounded = (n) => {
  const step = 10 ** Math.max(0, String(Math.round(n)).length - 3);
  return Math.round(n / step) * step;
};
const median = (sorted) => (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2;

// Подсказка при подаче: за сколько такой же товар выставляют и продают другие.
export async function priceHint(env, url, { owner }) {
  const p = url.searchParams;
  const none = () => json({ count: 0 });
  const category = categoryId(p.get('cat'));
  if (!CATEGORIES.some((c) => c.id === category) || payRules(category)) return none();
  const sig = signature(String(p.get('title') || '').slice(0, LIMITS.titleMax));
  const find = needles(sig);
  if (!find.length) return none();
  const { results } = await env.DB.prepare(
    `SELECT title, price, condition FROM listings WHERE category = ? AND id != ? AND owner != ?
       AND price_type IN ('fixed', 'bargain') AND price > 0 AND (status = 'sold' OR (${LIVE}))
       AND (${find.map(() => 'instr(search, ?) > 0').join(' OR ')})
     ORDER BY bumped_at DESC LIMIT 200`
  )
    .bind(category, Number(p.get('exclude')) || 0, owner || '', now(), ...find)
    .all();
  const matches = results.filter((r) => sameProduct(sig, signature(r.title)));
  // Новое и подержанное стоит по-разному: смешиваем, только если в нужном состоянии ничего нет.
  const condition = CONDITIONS.includes(p.get('cond')) ? p.get('cond') : null;
  const alike = condition ? matches.filter((r) => r.condition === condition) : [];
  const prices = (alike.length ? alike : matches).map((r) => r.price).sort((a, b) => a - b);
  if (!prices.length) return none();
  // цена в разы дальше обычной — скорее ошибка или другой товар
  const middle = median(prices);
  const kept = prices.filter((v) => v >= middle / 3 && v <= middle * 3);
  if (!kept.length) return none();
  return json({
    count: kept.length,
    low: kept[0],
    high: kept.at(-1),
    typical: kept.length > 2 ? rounded(median(kept)) : 0,
    otherCondition: Boolean(condition) && !alike.length && matches.some((r) => r.condition),
  });
}

// Та же категория; сначала из того же города.
async function similar(env, row, skip) {
  const { results } = await env.DB.prepare(
    `SELECT ${CARD} FROM listings WHERE ${LIVE} AND category = ? AND id != ?
     ORDER BY city = ? DESC, bumped_at DESC LIMIT 16`
  )
    .bind(now(), row.category, row.id, row.city)
    .all();
  return results.filter((r) => !skip.has(r.id)).slice(0, 10).map(card);
}

// Все объявления продавца и отзывы о нём. Открывается по любому его объявлению, чтобы не раскрывать, кто владелец.
export async function sellerPage(env, id, { owner }) {
  const row = await findRow(env, id);
  if (row.status === 'hidden') fail(404, 'not_found');
  const [info, items, reviews, shop, about] = await Promise.all([
    sellerInfo(env, row.owner),
    sellerAds(env, row.owner),
    sellerReviews(env, row.owner, owner),
    shopOf(env, row.owner),
    profileOf(env, row.owner),
  ]);
  return json({ seller: { name: row.name, ...info, shop, about: about?.about || '', city: about?.city || '' }, items, reviews });
}

export async function sellerAds(env, owner) {
  const { results } = await env.DB.prepare(`SELECT ${CARD} FROM listings WHERE ${LIVE} AND owner = ? ORDER BY bumped_at DESC, id DESC LIMIT 100`)
    .bind(now(), owner)
    .all();
  return results.map(card);
}

// Свежие объявления магазинов, на которые подписан пользователь.
export async function followedAds(env, user) {
  const { results } = await env.DB.prepare(
    `SELECT ${CARD} FROM listings WHERE ${LIVE} AND owner IN
       (SELECT s.owner FROM shop_follows f JOIN shops s ON s.id = f.shop_id WHERE f.user_id = ? AND s.status = 'approved')
     ORDER BY id DESC LIMIT 60`
  )
    .bind(now(), user)
    .all();
  return results.map(card);
}

// Открытый магазин продавца для подписи в объявлении; null, если его нет.
const shopOf = (env, owner) =>
  env.DB.prepare("SELECT id, name, NULLIF(logo, '') AS logo FROM shops WHERE owner = ? AND status = 'approved'").bind(owner).first();

export async function findRow(env, id) {
  const row = await env.DB.prepare('SELECT * FROM listings WHERE id = ?').bind(id).first();
  if (!row) fail(404, 'not_found');
  return row;
}

async function findOwn(env, id, owner) {
  const row = await findRow(env, id);
  if (row.owner !== owner) fail(404, 'not_found');
  return row;
}

export async function getListing(env, ctx, id, { owner, ip }) {
  const row = await findRow(env, id);
  const mine = owner === row.owner;
  // причину скрытия видит только автор
  const why = mine && row.status === 'hidden' ? { hideReason: row.hide_reason } : {};
  if (row.status === 'hidden' && !mine) fail(404, 'not_found');
  if (!mine) {
    ctx.waitUntil(
      hit(env, `view:${id}:${ip}`, 1, DAY).then(
        (first) => first && Promise.all([env.DB.prepare('UPDATE listings SET views = views + 1 WHERE id = ?').bind(id).run(), daily(env, id, 'views')])
      )
    );
  }
  const [seller, same, shop] = await Promise.all([sellerInfo(env, row.owner), sameItems(env, row), shopOf(env, row.owner)]);
  const more = await similar(env, row, new Set(same.map((i) => i.id)));
  // Сам номер отдаётся только по нажатию «Связаться». Написать в чат можно только продавцу с аккаунтом.
  return json({ item: { ...detail(row), ...why, mine, chat: row.owner.startsWith('u:') }, seller: { ...seller, shop }, same, similar: more });
}

// Номер для звонка виден всем, а ссылки, чтобы написать, — только вошедшим.
export async function getContact(env, id, { ip, user, owner }) {
  // номера не должны собираться пачками
  await limit(env, `contact:${ip}`, 120, 3600);
  await limit(env, `contact-day:${ip}`, 400, DAY);
  const row = await findRow(env, id);
  if (publicStatus(row) !== 'active') fail(410, 'not_active');
  // для статистики продавца: один человек за сутки считается один раз, сам продавец — не считается
  if (row.owner !== owner && (await hit(env, `opened:${id}:${ip}`, 1, DAY))) {
    await env.DB.prepare('UPDATE listings SET contacts = contacts + 1 WHERE id = ?').bind(id).run();
    await daily(env, id, 'contacts');
  }
  return json({
    phone: row.phone,
    whatsapp: Boolean(user && row.whatsapp),
    telegram: user ? row.telegram : '',
    // гостю сообщаем только то, что написать будет можно после входа
    locked: !user && Boolean(row.whatsapp || row.telegram),
    name: row.name,
  });
}

// Сутки считаются по Астане (UTC+5): номер суток от начала эпохи.
const TZ = 5 * 3600;
export const dayOf = (sec) => Math.floor((sec + TZ) / 86400);

async function daily(env, id, column) {
  await env.DB.prepare(
    `INSERT INTO listing_daily (listing_id, day, ${column}) VALUES (?1, ?2, 1)
     ON CONFLICT (listing_id, day) DO UPDATE SET ${column} = ${column} + 1`
  )
    .bind(id, dayOf(now()))
    .run();
}

// Статистика продавца за 7, 30 или 90 суток: по дням, итоги, прошлый такой же период и разбивка по объявлениям.
export async function statsMine(env, { owner }, url) {
  if (!owner) fail(401, 'no_key');
  const days = [7, 30, 90].includes(Number(url.searchParams.get('days'))) ? Number(url.searchParams.get('days')) : 30;
  const today = dayOf(now());
  const from = today - days + 1;
  const prev = from - days;
  const [dailyRows, favRows, chatRows, perAd] = await Promise.all([
    env.DB.prepare(
      `SELECT d.day, SUM(d.views) AS views, SUM(d.contacts) AS contacts FROM listing_daily d JOIN listings l ON l.id = d.listing_id
       WHERE l.owner = ?1 AND d.day >= ?2 GROUP BY d.day`
    ).bind(owner, prev).all(),
    env.DB.prepare(
      `SELECT CAST((f.created_at + ?3) / 86400 AS INTEGER) AS day, COUNT(*) AS n FROM favorites f JOIN listings l ON l.id = f.listing_id
       WHERE l.owner = ?1 AND f.user_id != l.owner AND f.created_at >= ?2 GROUP BY day`
    ).bind(owner, prev * 86400 - TZ, TZ).all(),
    env.DB.prepare(
      `SELECT CAST((created_at + ?3) / 86400 AS INTEGER) AS day, COUNT(*) AS n FROM chats WHERE seller = ?1 AND created_at >= ?2 GROUP BY day`
    ).bind(owner, prev * 86400 - TZ, TZ).all(),
    env.DB.prepare(
      `SELECT l.id, l.title, SUM(CASE WHEN d.day >= ?3 THEN d.views ELSE 0 END) AS views, SUM(CASE WHEN d.day >= ?3 THEN d.contacts ELSE 0 END) AS contacts,
              (SELECT COUNT(*) FROM favorites f WHERE f.listing_id = l.id AND f.user_id != l.owner AND f.created_at >= ?2) AS favs
       FROM listings l LEFT JOIN listing_daily d ON d.listing_id = l.id WHERE l.owner = ?1
       GROUP BY l.id ORDER BY views DESC, favs DESC LIMIT 50`
    ).bind(owner, from * 86400 - TZ, from).all(),
  ]);
  const by = (rows, key) => new Map(rows.results.map((r) => [r.day, r[key]]));
  const v = by(dailyRows, 'views'), c = by(dailyRows, 'contacts'), f = by(favRows, 'n'), ch = by(chatRows, 'n');
  const series = { views: [], favs: [], chats: [], contacts: [] };
  const sum = { views: 0, favs: 0, chats: 0, contacts: 0 }, before = { views: 0, favs: 0, chats: 0, contacts: 0 };
  for (let d = prev; d <= today; d++) {
    const row = { views: v.get(d) || 0, favs: f.get(d) || 0, chats: ch.get(d) || 0, contacts: c.get(d) || 0 };
    for (const k of Object.keys(row)) {
      if (d >= from) { series[k].push(row[k]); sum[k] += row[k]; } else before[k] += row[k];
    }
  }
  const since = await env.DB.prepare('SELECT MIN(day) AS day FROM listing_daily').first();
  return json({ days, from: from * 86400 - TZ, series, total: sum, before, first: since?.day != null ? since.day * 86400 - TZ : null, items: perAd.results });
}

// Свои объявления со статистикой: сколько человек добавили в избранное и открыли номер.
export async function listMine(env, { owner }) {
  if (!owner) fail(401, 'no_key');
  const { results } = await env.DB.prepare(
    `SELECT l.*, (SELECT COUNT(*) FROM favorites f WHERE f.listing_id = l.id AND f.user_id != l.owner) AS favs
     FROM listings l WHERE l.owner = ? ORDER BY l.created_at DESC LIMIT 100`
  )
    .bind(owner)
    .all();
  return json({ items: results.map((r) => ({ ...own(r), favs: r.favs, contacts: r.contacts })) });
}

export async function getMine(env, id, { owner }) {
  return json({ item: own(await findOwn(env, id, owner)) });
}

function validate(body) {
  const str = (key, max, min = 0) => {
    const v = String(body[key] ?? '').replace(/\r/g, '').trim();
    if (v.length < min || v.length > max) fail(400, 'invalid', key);
    return v;
  };
  const oneOf = (key, list) => (list.includes(body[key]) ? body[key] : fail(400, 'invalid', key));

  const title = str('title', LIMITS.titleMax, LIMITS.titleMin).replace(/\s+/g, ' ');
  body.category = categoryId(body.category);
  const category = oneOf('category', CATEGORIES.map((c) => c.id));
  let price = Math.floor(Number(body.price || 0));
  if (!Number.isFinite(price) || price < 0 || price > LIMITS.priceMax) fail(400, 'invalid', 'price');
  const pay = payRules(category);
  const types = pay?.types || PRICE_TYPES;
  // не обновившееся приложение присылает для услуг и работы условия товара
  if (pay && PRICE_TYPES.includes(body.priceType) && !types.includes(body.priceType)) {
    body.priceType = price > 0 ? 'fixed' : 'negotiable';
  }
  const priceType = oneOf('priceType', types);
  if (priceType === 'free' || priceType === 'negotiable') price = 0;
  if ((priceType === 'fixed' || priceType === 'bargain') && price <= 0) fail(400, 'invalid', 'price');
  const goods = CATEGORIES.find((c) => c.id === category).goods;

  const phone = normalizePhone(body.phone) || fail(400, 'invalid', 'phone');
  const telegram = String(body.telegram ?? '').trim().replace(/^(https?:\/\/)?(t\.me\/)?@?/i, '');
  if (telegram && !/^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(telegram)) fail(400, 'invalid', 'telegram');

  const photos = Array.isArray(body.photos) ? [...new Set(body.photos)] : [];
  if (photos.length > LIMITS.photos || !photos.every((id) => /^[a-f0-9]{24}$/.test(id))) {
    fail(400, 'invalid', 'photos');
  }
  const description = str('description', LIMITS.descMax);

  return {
    title,
    description,
    search: normalizeText(`${title} ${description}`),
    price,
    price_type: priceType,
    unit: priceType === 'fixed' && pay?.units.includes(body.unit) ? body.unit : '',
    condition: goods ? oneOf('condition', CONDITIONS) : null,
    category,
    city: oneOf('city', CITIES.map((c) => c.id)),
    // Район из списка есть только у некоторых городов.
    area: body.area ? oneOf('area', (AREAS[body.city] || []).map((a) => a.id)) : '',
    district: str('district', LIMITS.districtMax),
    name: str('name', LIMITS.nameMax, 2),
    phone,
    whatsapp: body.whatsapp ? 1 : 0,
    telegram,
    photos,
  };
}

async function checkPhotos(env, ids, owner, listingId) {
  if (!ids.length) return;
  const { results } = await env.DB.prepare(
    `SELECT id FROM photos WHERE id IN (${ids.map(() => '?').join(',')}) AND owner = ?
     AND chat_id IS NULL AND shop_id IS NULL AND (listing_id IS NULL OR listing_id = ?)`
  )
    .bind(...ids, owner, listingId)
    .all();
  if (results.length !== ids.length) fail(400, 'photos_lost', 'photos');
}

async function checkSeller(env, owner, phone, exceptId) {
  if (await isBanned(env, owner, phone)) fail(403, 'banned');
  const { total } = await env.DB.prepare(
    "SELECT COUNT(*) AS total FROM listings WHERE phone = ? AND ((status = 'active' AND expires_at > ?) OR held != '') AND id != ?"
  )
    .bind(phone, now(), exceptId)
    .first();
  if (total >= 20) fail(429, 'too_many_active');
}

// Есть ли повод отправить объявление на проверку модератору: явные стоп-слова (быстро и бесплатно)
// или, если их нет, решение нейросети. held решает, auto_flag хранит её причину — для модератора.
async function checkListing(env, data, who) {
  if (matcher(await stopWords(env))(data).length) return { held: true, note: '' };
  const ai = await moderateListing(env, data, who);
  return { held: Boolean(ai?.flagged), note: ai?.flagged ? ai.reason : '' };
}

const attach = (env, ids, listingId) =>
  env.DB.prepare(`UPDATE photos SET listing_id = ? WHERE id IN (${ids.map(() => '?').join(',')})`)
    .bind(listingId, ...ids)
    .run();

export async function createListing(request, env, ctx, who) {
  const data = validate(await readJson(request));
  await requireUser(env, who);
  await checkSeller(env, who.owner, data.phone, 0);
  await checkPhotos(env, data.photos, who.owner, 0);
  await limit(env, `new:${who.owner}`, 10, 3600);
  await limit(env, `new:${who.ip}`, 40, DAY);

  const t = now();
  // чистое объявление публикуется сразу
  const check = await checkListing(env, data, who);
  const row = {
    ...data, photos: JSON.stringify(data.photos), owner: who.owner, created_at: t, bumped_at: t, expires_at: t + LIMITS.days * DAY,
    ai_flag: check.note,
    ...(check.held && { status: 'hidden', hidden_from: 'active', held: 'new' }),
  };
  const keys = Object.keys(row);
  const { id } = await env.DB.prepare(
    `INSERT INTO listings (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')}) RETURNING id`
  )
    .bind(...keys.map((k) => row[k]))
    .first();
  if (data.photos.length) await attach(env, data.photos, id);
  if (!check.held) await newAd(env, { id, owner: who.owner, title: data.title });
  ctx.waitUntil(cleanup(env));
  return json({ id, review: check.held }, 201);
}

// Если цену снизили, прежняя показывается зачёркнутой. Подняли — зачёркнутая пропадает.
function previousPrice(old, data) {
  // сниженная зарплата — не скидка, а цену за час с ценой за день не сравнивают
  if (data.category === 'jobs' || data.unit !== old.unit) return 0;
  if (!priced(old.price_type) || !priced(data.price_type) || data.price > old.price) return 0;
  const was = data.price < old.price ? old.old_price || old.price : old.old_price;
  return was > data.price ? was : 0;
}

export async function updateListing(request, env, id, who) {
  await requireUser(env, who);
  const old = await findOwn(env, id, who.owner);
  // ждущее проверки автор может исправить, скрытое модератором — нет
  if (old.status === 'hidden' && !old.held) fail(403, 'hidden');
  const data = validate(await readJson(request));
  await checkSeller(env, who.owner, data.phone, id);
  await checkPhotos(env, data.photos, who.owner, id);
  await limit(env, `edit:${who.owner}`, 60, 3600);

  const photos = JSON.stringify(data.photos);
  const rewritten = data.search !== old.search;
  const row = {
    ...data, photos, old_price: previousPrice(old, data),
    // одобрение модератора держится, пока не менялись текст и фото
    approved: old.approved && !rewritten && photos === old.photos ? 1 : 0,
  };
  // текст проверяется заново, только если он изменился или объявление ещё ждёт проверки
  const recheck = Boolean(rewritten || old.held);
  const check = recheck ? await checkListing(env, data, who) : null;
  if (check) row.ai_flag = check.note;
  if (check?.held && !old.held) Object.assign(row, { status: 'hidden', hidden_from: old.status, held: 'edit' });
  if (check && !check.held && old.held) {
    Object.assign(row, { status: old.hidden_from || 'active', hidden_from: '', held: '' });
    // ни разу не показанное начинает свой срок с этой минуты
    if (old.held === 'new') Object.assign(row, { bumped_at: now(), expires_at: now() + LIMITS.days * DAY });
  }
  const keys = Object.keys(row);
  await env.DB.prepare(`UPDATE listings SET ${keys.map((k) => `${k} = ?`).join(',')} WHERE id = ?`)
    .bind(...keys.map((k) => row[k]), id)
    .run();
  if (data.photos.length) await attach(env, data.photos, id);
  await deletePhotos(env, parsePhotos(old).filter((p) => !data.photos.includes(p)));
  return json({ id, review: Boolean(check?.held) });
}

export async function setStatus(request, env, id, who) {
  const row = await findOwn(env, id, who.owner);
  if (row.status === 'hidden') fail(403, 'hidden');
  const { action } = await readJson(request);
  const t = now();
  if (action === 'sold') {
    // expires_at хранит момент продажи + 60 дней: после этого объявление удаляется.
    await env.DB.prepare("UPDATE listings SET status = 'sold', expires_at = ? WHERE id = ?")
      .bind(t + 60 * DAY, id)
      .run();
  } else if (action === 'restore' || action === 'extend') {
    // вернуть объявление в ленту — то же, что выложить его: нужен аккаунт
    await requireUser(env, who);
    await checkSeller(env, who.owner, row.phone, id);
    // Наверх ленты поднимаются только объявления, у которых закончился срок.
    const bump = publicStatus(row) === 'expired';
    await env.DB.prepare(
      "UPDATE listings SET status = 'active', expires_at = ?, bumped_at = CASE WHEN ? THEN ? ELSE bumped_at END WHERE id = ?"
    )
      .bind(t + LIMITS.days * DAY, bump ? 1 : 0, t, id)
      .run();
  } else fail(400, 'invalid', 'action');
  return json({ ok: true });
}

export async function removeRow(env, row) {
  await deletePhotos(env, parsePhotos(row));
  await env.DB.batch([
    env.DB.prepare('DELETE FROM reports WHERE listing_id = ?').bind(row.id),
    env.DB.prepare('DELETE FROM favorites WHERE listing_id = ?').bind(row.id),
    env.DB.prepare('DELETE FROM listings WHERE id = ?').bind(row.id),
  ]);
}

export async function deleteListing(env, id, who) {
  const row = await findOwn(env, id, who.owner);
  // Скрытое модератором объявление нельзя стереть вместе с жалобами. Ждущее проверки — можно,
  // если автор не заблокирован.
  if (row.status === 'hidden' && (!row.held || (await isBanned(env, who.owner, row.phone)))) fail(403, 'hidden');
  await removeRow(env, row);
  return json({ ok: true });
}

export async function reportListing(request, env, id, { ip }) {
  const { reason } = await readJson(request);
  if (!REPORT_REASONS.includes(reason)) fail(400, 'invalid', 'reason');
  await limit(env, `report:${ip}`, 10, DAY);
  const row = await findRow(env, id);
  await env.DB.prepare('INSERT OR IGNORE INTO reports (listing_id, reporter, reason, created_at) VALUES (?, ?, ?, ?)')
    .bind(id, ip, reason, now())
    .run();
  const { total } = await env.DB.prepare('SELECT COUNT(*) AS total FROM reports WHERE listing_id = ?').bind(id).first();
  if (total >= HIDE_AFTER_REPORTS && !row.approved) {
    // прежнее состояние запоминается: проданное после проверки вернётся проданным
    await env.DB.prepare("UPDATE listings SET hidden_from = status, status = 'hidden' WHERE id = ? AND status != 'hidden'").bind(id).run();
  }
  return json({ ok: true });
}

// Фоновая уборка понемногу: черновые фото, старые счётчики, давно закрытые объявления.
async function cleanup(env) {
  if (Math.random() > 0.1) return;
  const t = now();
  await deleteOrphans(env);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM rate WHERE reset_at < ?').bind(t),
    env.DB.prepare('DELETE FROM sessions WHERE created_at < ?').bind(t - SESSION_DAYS * DAY),
  ]);
  const { results } = await env.DB.prepare(
    "SELECT * FROM listings WHERE status != 'hidden' AND expires_at < CASE status WHEN 'sold' THEN ? ELSE ? END LIMIT 5"
  )
    .bind(t, t - 60 * DAY)
    .all();
  for (const row of results) await removeRow(env, row);
}

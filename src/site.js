// Настройки сайта, которые модератор меняет без кода: ссылки на соцсети, текст плашки,
// режим технических работ и стоп-слова. Лежат в таблице meta.
import { CATEGORIES, CITIES } from '../public/js/catalog.js';
import { fail, json, normalizeText, now, readJson } from './util.js';

const EMPTY = { telegram: '', instagram: '', promoRu: '', promoKk: '', maintenance: false, downRu: '', downKk: '', maintFrom: 0, maintTo: 0, banners: [], collections: [] };
// чтобы не читать базу на каждый запрос; другие экземпляры воркера видят изменения не позже чем через это время
const FRESH = 10;

// Начала слов, по которым объявление подсвечивается в админке.
export const STOP_WORDS = [
  'предоплат', 'задаток', 'оружие', 'пистолет', 'патрон', 'наркот', 'закладк', 'спайс', 'табак', 'сигарет', 'вейп', 'алкогол',
  'казино', 'букмекер', 'ставки на', 'пирамид', 'интим', 'эскорт', 'диплом', 'удостоверени', 'реплика', 'без документов',
  'заработок в интернете', 'пассивный доход', 'криптовалют',
];

let cache = null;

// Работы идут, если включены вручную или сейчас внутри запланированного окна.
// Время хранится в секундах; maintTo = 0 — окно без конца, пока модератор не выключит.
export const isDown = (s) => s.maintenance || Boolean(s.maintFrom && now() >= s.maintFrom && (!s.maintTo || now() < s.maintTo));

export async function siteSettings(env) {
  if (cache && now() - cache.at < FRESH) return cache.value;
  const row = await env.DB.prepare("SELECT value FROM meta WHERE key = 'site'").first();
  const value = { ...EMPTY, ...(row && JSON.parse(row.value)) };
  cache = { at: now(), value };
  return value;
}

// То, что нужно самому сайту.
export async function publicConfig(env) {
  const s = await siteSettings(env);
  return json({
    ai: Boolean(env.AI),
    // id клиента Google не секрет — он открыт в каждой веб-странице со входом через Google
    googleClientId: env.GOOGLE_CLIENT_ID || '',
    social: { telegram: s.telegram, instagram: s.instagram },
    promo: { ru: s.promoRu, kk: s.promoKk },
    banners: s.banners,
    collections: s.collections,
    maintenance: isDown(s) ? { ru: s.downRu, kk: s.downKk, ...(!s.maintenance && s.maintTo && { until: s.maintTo }) } : null,
  });
}

export async function stopWords(env) {
  const row = await env.DB.prepare("SELECT value FROM meta WHERE key = 'stopwords'").first();
  return row ? JSON.parse(row.value) : STOP_WORDS;
}

// Слово ищется с начала: «ставки» не найдётся в «поставки».
const starts = (word) => new RegExp(`(?<![\\p{L}\\p{N}])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'u');
// Возвращает функцию: какие стоп-слова есть в тексте объявления (row.search).
export const matcher = (words) => {
  const rules = words.map((w) => [w, starts(w)]);
  return (row) => rules.filter(([, re]) => re.test(row.search)).map(([w]) => w);
};

export async function getSettings(env) {
  cache = null;
  const site = await siteSettings(env);
  return json({ site: { ...site, down: isDown(site) }, stopwords: await stopWords(env) });
}

// Ссылка принимается целиком или одним именем: «@tapty», «t.me/tapty», «https://t.me/tapty».
const SOCIAL = {
  telegram: [/^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\/(\+?[\w-]{2,64})\/?$/i, /^@?([a-z]\w{3,31})$/i, 'https://t.me/'],
  instagram: [/^(?:https?:\/\/)?(?:www\.)?instagram\.com\/([\w.]{1,30})\/?(?:\?[\w=&%.-]*)?$/i, /^@?([\w.]{1,30})$/, 'https://instagram.com/'],
};

function link(name, value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  const [full, short, base] = SOCIAL[name];
  const found = full.exec(text) || short.exec(text);
  return found ? base + found[1] : fail(400, 'invalid', name);
}

const line = (name, value, max) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? fail(400, 'invalid', name) : text;
};

export const TONES = ['purple', 'dark', 'green', 'orange'];

// Баннер на главной: заголовок и короткий текст на двух языках, ссылка внутри сайта или https, цвет.
function bannerList(value) {
  if (!Array.isArray(value) || value.length > 5) fail(400, 'invalid', 'banners');
  return value.map((b) => {
    const ru = line('banners', b?.ru, 60);
    const link = String(b?.link ?? '').trim();
    if (!ru || !(/^\/(?!\/)\S{0,198}$/.test(link) || /^https:\/\/[^\s/]+\.[^\s]{1,180}$/.test(link))) fail(400, 'invalid', 'banners');
    return {
      ru,
      kk: line('banners', b.kk, 60),
      textRu: line('banners', b.textRu, 120),
      textKk: line('banners', b.textKk, 120),
      link,
      tone: TONES.includes(b.tone) ? b.tone : 'purple',
    };
  });
}

// Подборка на главной: кнопка, которая открывает поиск с готовыми условиями.
function collectionList(value) {
  if (!Array.isArray(value) || value.length > 8) fail(400, 'invalid', 'collections');
  return value.map((c) => {
    const ru = line('collections', c?.ru, 40);
    const cat = String(c.cat ?? '');
    const city = String(c.city ?? '');
    const max = Number(c.max) || 0;
    if (!ru || (cat && !CATEGORIES.some((x) => x.id === cat)) || (city && !CITIES.some((x) => x.id === city))) fail(400, 'invalid', 'collections');
    if (!Number.isInteger(max) || max < 0 || max > 1e9) fail(400, 'invalid', 'collections');
    const q = line('collections', c.q, 60);
    if (!cat && !city && !max && !q) fail(400, 'invalid', 'collections');
    return { ru, kk: line('collections', c.kk, 40), cat, city, max, q };
  });
}

// Момент времени в секундах; пусто или 0 — не задан.
function moment(name, value) {
  if (value === '' || value === null || value === 0) return 0;
  const n = Number(value);
  return Number.isInteger(n) && n > 1e9 && n < 4e9 ? n : fail(400, 'invalid', name);
}

// Меняются только присланные поля.
export async function saveSettings(request, env) {
  const body = await readJson(request);
  const has = (key) => Object.hasOwn(body, key);
  cache = null;
  const next = { ...(await siteSettings(env)) };
  for (const name of ['telegram', 'instagram']) if (has(name)) next[name] = link(name, body[name]);
  for (const name of ['promoRu', 'promoKk']) if (has(name)) next[name] = line(name, body[name], 140);
  for (const name of ['downRu', 'downKk']) if (has(name)) next[name] = line(name, body[name], 300);
  if (has('banners')) next.banners = bannerList(body.banners);
  if (has('collections')) next.collections = collectionList(body.collections);
  if (has('maintenance')) next.maintenance = body.maintenance === true;
  for (const name of ['maintFrom', 'maintTo']) if (has(name)) next[name] = moment(name, body[name]);
  if (next.maintTo && (!next.maintFrom || next.maintTo <= next.maintFrom)) fail(400, 'invalid', 'maintTo');
  const save = env.DB.prepare('INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2');
  const statements = [save.bind('site', JSON.stringify(next))];
  if (has('stopwords')) {
    const words = [...new Set(String(body.stopwords).split(/[\n,;]+/).map(normalizeText).filter(Boolean))];
    if (words.length > 80 || words.some((w) => w.length < 3 || w.length > 40)) fail(400, 'invalid', 'stopwords');
    statements.push(save.bind('stopwords', JSON.stringify(words)));
  }
  await env.DB.batch(statements);
  cache = null;
  return getSettings(env);
}

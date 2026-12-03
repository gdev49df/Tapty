// Проверка API на локальном воркере и временной базе: npm test
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes, createHmac, createSign, createECDH, createDecipheriv, createPublicKey, verify, hkdfSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { localConfigs } from './local.mjs';
import { privateKeyPem } from './google-key.js';
import { parseDraft } from '../src/ai.js';
import { basicFilters, cleanFilters, parseFilters } from '../src/assistant.js';
import { risks, warnings } from '../public/js/safety.js';
import { LEGAL_VERSION } from '../public/js/catalog.js';
import { insecure, network } from '../src/util.js';
import { codeAt, secretBytes } from '../src/totp.js';
import { sameProduct, signature } from '../src/same.js';

const GOOGLE_CLIENT_ID = 'test-client-id';
const b64url = (s) => Buffer.from(s).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
// Поддельный токен Google Identity Services, подписанный тестовым ключом из test/google-key.js —
// его публичная часть отдаётся вместо настоящего JWKS сервисом tapty-mock-jwks (см. test/local.mjs).
function googleToken(over = {}) {
  const header = b64url(JSON.stringify({ alg: 'RS256', kid: 'test-key-1', typ: 'JWT' }));
  const payload = b64url(
    JSON.stringify({
      sub: 'sub-1', name: 'Гугл Тестов', email: 'googletest@example.com',
      aud: GOOGLE_CLIENT_ID, iss: 'https://accounts.google.com', exp: Math.floor(Date.now() / 1000) + 3600,
      ...over,
    })
  );
  const data = `${header}.${payload}`;
  const sig = b64url(createSign('RSA-SHA256').update(data).sign(privateKeyPem));
  return `${data}.${sig}`;
}

const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}`;
const state = mkdtempSync(join(tmpdir(), 'tapty-'));
const wrangler = process.env.WRANGLER || 'npx wrangler';

// Вместо настоящего Telegram: запоминает, что бот пытался отправить.
const sent = [];
const fakeTelegram = createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    sent.push({ url: req.url, ...JSON.parse(body) });
    res.end('{"ok":true}');
  });
}).listen(8798, '127.0.0.1');

// Вместо push-сервиса браузера: запоминает запросы, отвечает заданным кодом.
const pushed = [];
let pushStatus = 201;
const fakePush = createServer((req, res) => {
  const chunks = [];
  req.on('data', (d) => chunks.push(d));
  req.on('end', () => {
    pushed.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
    res.statusCode = pushStatus;
    res.end();
  });
}).listen(8797, '127.0.0.1');

let server;
async function start(vars = {}) {
  // Проверки входа через Google нужен клиент на каждом перезапуске воркера (его в суите несколько).
  vars = {
    GOOGLE_CLIENT_ID: 'test-client-id',
    TELEGRAM_BOT_TOKEN: 'bot-token',
    TELEGRAM_CHAT_ID: '4242',
    TELEGRAM_WEBHOOK_SECRET: 'hook-secret',
    TELEGRAM_API: 'http://127.0.0.1:8798',
    PUSH_ALLOW: '127.0.0.1:8797',
    ...vars,
  };
  const args = ['dev', ...localConfigs(), '--port', String(PORT), '--ip', '127.0.0.1', '--persist-to', state];
  for (const [k, v] of Object.entries(vars)) args.push('--var', `${k}:${v}`);
  const [cmd, ...pre] = wrangler.split(' ');
  server = spawn(cmd, [...pre, ...args], { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let log = '';
  server.stdout.on('data', (d) => (log += d));
  server.stderr.on('data', (d) => (log += d));
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      if ((await fetch(`${BASE}/api/config`)).ok) return;
    } catch {}
  }
  throw new Error(`воркер не запустился:\n${log}`);
}
async function stop() {
  if (!server) return;
  try {
    process.kill(-server.pid);
  } catch {} // процесс мог уже завершиться, причина будет в ошибке запуска
  server = null;
  await new Promise((r) => setTimeout(r, 1500));
}

const key = () => randomBytes(32).toString('hex');
// Общий предел запросов с адреса — 600 в минуту. Весь прогон с одного адреса упирался бы в него случайным
// образом, поэтому у каждой проверки свой адрес по умолчанию (внутри неё он один: пределы на адрес работают).
let byDefault = '198.18.0.1';
async function call(path, { token, method = 'GET', body, headers = {} } = {}) {
  const h = { 'cf-connecting-ip': byDefault, ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  if (body && !(body instanceof FormData) && !(body instanceof Uint8Array)) {
    h['content-type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const res = await fetch(BASE + path, { method, headers: h, body });
  const type = res.headers.get('content-type') || '';
  return { status: res.status, type, data: type.includes('json') ? await res.json() : await res.text() };
}

const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 0xff, 0xd9]);
async function upload(token, bytes = jpeg) {
  const form = new FormData();
  form.set('full', new Blob([bytes]), 'full');
  form.set('thumb', new Blob([bytes]), 'thumb');
  return call('/api/photos', { token, method: 'POST', body: form });
}

// Новый аккаунт; guest — ключ устройства, с которого регистрируются.
let logins = 0;
async function signUp(name, { guest = key(), login = `user_${++logins}`, ip, secret = key() } = {}) {
  const headers = ip ? { 'cf-connecting-ip': ip } : {};
  const r = await call('/api/auth/register', { token: guest, method: 'POST', body: { login, name, key: secret, consent: LEGAL_VERSION }, headers });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.token;
}

// База в том виде, в каком её оставила прежняя версия сайта: проверяем, что она обновится сама.
const oldGuest = key();
function runD1(args) {
  const [cmd, ...pre] = wrangler.split(' ');
  const [, config] = localConfigs();
  return execFileSync(cmd, [...pre, 'd1', 'execute', 'tapty', '--local', '--persist-to', state, '-c', config, '-y', ...args], { stdio: 'pipe' });
}
const runSql = (sql) => runD1(['--command', sql]);
const querySql = (sql) => JSON.parse(runD1(['--command', sql, '--json']).toString())[0].results;
function prepareOldDatabase() {
  const owner = `d:${createHash('sha256').update(oldGuest).digest('hex')}`;
  runD1(['--file', fileURLToPath(new URL('old-schema.sql', import.meta.url))]);
  runSql(`UPDATE listings SET owner = '${owner}'`);
}

const listing = (over = {}) => ({
  title: 'Велосипед горный', description: 'Почти новый, ЁЛОЧНЫЙ цвет', price: 85000, priceType: 'bargain',
  condition: 'used', category: 'hobby', city: 'astana', district: 'Есиль', name: 'Алия',
  phone: '8 (701) 123-45-67', whatsapp: true, telegram: '@aliya_kz', photos: [], ...over,
});

let passed = 0;
async function test(name, fn) {
  byDefault = `198.18.${Math.floor(passed / 250)}.${(passed % 250) + 1}`;
  await fn();
  passed++;
  console.log('ok -', name);
}

try {
  prepareOldDatabase();
  await start({ ADMIN_KEY: 'секрет-админа' });
  let alice;
  let bob;
  let id, photo;

  await test('старая база обновляется, объявление гостя переезжает в аккаунт', async () => {
    const before = (await call('/api/listings/1')).data;
    assert.equal(before.item.title, 'Старое кресло');
    assert.equal(before.item.oldPrice, 0);
    assert.equal(before.item.area, '');
    assert.equal(before.item.chat, false);
    const buyer = await signUp('Покупатель');
    assert.equal((await call('/api/listings/1/chat', { token: buyer, method: 'POST', body: { text: 'Привет' } })).data.error, 'no_chat');
    assert.equal((await call('/api/mine', { token: oldGuest })).data.items.length, 1);
    const owner = await signUp('Старый продавец', { guest: oldGuest });
    assert.equal((await call('/api/mine', { token: owner })).data.items.length, 1);
    assert.equal((await call('/api/mine', { token: oldGuest })).data.items.length, 0);
    assert.equal((await call('/api/listings/1')).data.item.chat, true);
    assert.equal((await call('/api/listings/1', { token: owner, method: 'DELETE' })).status, 200);
  });

  await test('пустая лента', async () => {
    const r = await call('/api/listings');
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { items: [], next: null, total: 0 });
  });

  await test('регистрация, вход и выход', async () => {
    const secret = key();
    const register = (body) => call('/api/auth/register', { token: key(), method: 'POST', body: { consent: LEGAL_VERSION, ...body } });
    for (const [body, field] of [
      [{ login: 'ab', name: 'Имя', key: secret }, 'login'],
      [{ login: 'логин', name: 'Имя', key: secret }, 'login'],
      [{ login: 'aliya', name: 'Имя', key: 'password' }, 'password'],
      [{ login: 'aliya', name: 'И', key: secret }, 'name'],
    ]) {
      const r = await register(body);
      assert.equal(r.status, 400, field);
      assert.equal(r.data.field, field);
    }
    const done = await register({ login: 'Aliya', name: 'Алия', key: secret });
    assert.equal(done.status, 200, JSON.stringify(done.data));
    assert.deepEqual(done.data.user, { name: 'Алия', login: 'aliya' });
    assert.match(done.data.code, /^([0-9A-HJKMNP-TV-Z]{4}-){3}[0-9A-HJKMNP-TV-Z]{4}$/);
    assert.equal((await register({ login: 'ALIYA', name: 'Другая', key: secret })).data.error, 'login_taken');

    const signIn = (login, k) => call('/api/auth/login', { token: key(), method: 'POST', body: { login, key: k } });
    assert.equal((await signIn('aliya', key())).data.error, 'bad_credentials');
    assert.equal((await signIn('nobody', secret)).data.error, 'bad_credentials');
    const again = await signIn(' Aliya ', secret);
    assert.equal(again.status, 200);
    assert.deepEqual((await call('/api/me', { token: again.data.token })).data.user, {
      name: 'Алия', login: 'aliya', google: false, email: '', recovery: true,
    });
    assert.equal(again.data.code, undefined);
    await call('/api/auth/logout', { token: again.data.token, method: 'POST' });
    assert.equal((await call('/api/me', { token: again.data.token })).data.user, null);
    alice = done.data.token;
    bob = await signUp('Борис');

    let last;
    for (let i = 0; i < 11; i++) last = await signIn('bruteforce', key());
    assert.equal(last.data.error, 'rate_limit');
  });

  await test('черновик по фото: поля, чистка ссылок и телефонов, отказы', async () => {
    const photo = (mode) => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, mode, 0, 0xff, 0xd9]);
    const ask = (token, body) => call('/api/ai/draft?lang=ru', { token, method: 'POST', body, headers: { 'content-type': 'image/jpeg' } });
    const painter = await signUp('Художник');
    assert.equal((await call('/api/config')).data.ai, true);
    assert.equal((await ask(undefined, photo(1))).status, 401);
    assert.equal((await ask(key(), photo(1))).data.error, 'login_required');
    assert.equal((await ask(painter, new TextEncoder().encode('не картинка'))).status, 400);
    const ok = await ask(painter, photo(1));
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal(ok.data.draft.category, 'hobby');
    assert.equal(ok.data.draft.condition, 'used');
    assert.equal(ok.data.draft.description, 'Чёрная рама, заметны царапины.');
    assert.equal((await ask(painter, photo(2))).data.error, 'ai_unclear');
    assert.equal((await ask(painter, photo(3))).data.error, 'ai_failed');
    assert.equal((await ask(painter, photo(4))).data.error, 'ai_limit');
  });

  await test('в словаре нет повторяющихся названий', async () => {
    // повтор молча заменяет прежний перевод: так «Предложить цену» однажды стала названием оферты
    const source = readFileSync(new URL('../public/js/i18n.js', import.meta.url), 'utf8');
    const names = [...source.matchAll(/^  (\w+): \[/gm)].map((m) => m[1]);
    assert.ok(names.length > 200);
    assert.deepEqual(names.filter((n, i) => names.indexOf(n) !== i), []);
  });

  await test('разбор ответа модели', async () => {
    assert.equal(parseDraft(''), null);
    assert.equal(parseDraft('не знаю'), null);
    assert.equal(parseDraft('{"category": "x", "title": "Стул"}'), null);
    assert.equal(parseDraft('{"category": "hobby", "title": ""}'), null);
    assert.equal(parseDraft('{"category": "hobby", "title": "Мяч.", "condition": "?"}').title, 'Мяч');
    assert.equal(parseDraft('{"category": "services", "title": "Ремонт", "condition": "new"}').condition, null);
    const dirty = { category: 'hobby', title: 'Мяч t.me/shop', description: 'Сайт https://a.kz/x. Мяч 5 размера.' };
    assert.equal(parseDraft(JSON.stringify(dirty)), null);
    assert.equal(parseDraft(JSON.stringify({ ...dirty, title: 'Мяч кожаный' })).description, 'Мяч 5 размера.');
  });

  await test('без аккаунта нельзя подать объявление и загрузить фото', async () => {
    for (const token of [undefined, key()]) {
      assert.equal((await call('/api/listings', { token, method: 'POST', body: listing() })).data.error, 'login_required');
      assert.equal((await upload(token)).data.error, 'login_required');
    }
  });

  await test('фото: загрузка, отдача, отказ не-картинке', async () => {
    const r = await upload(alice);
    assert.equal(r.status, 201);
    photo = r.data.id;
    const res = await fetch(`${BASE}/p/${photo}/t`);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), jpeg);
    assert.equal((await upload(alice, new TextEncoder().encode('<script>alert(1)</script>'))).status, 400);
  });

  await test('проверка полей', async () => {
    for (const [over, field] of [
      [{ title: 'a' }, 'title'], [{ price: 0 }, 'price'], [{ phone: '+1 202 555 0100' }, 'phone'],
      [{ category: 'x' }, 'category'], [{ city: 'x' }, 'city'], [{ condition: '' }, 'condition'],
      [{ telegram: 'a b' }, 'telegram'], [{ photos: ['../x'] }, 'photos'],
    ]) {
      const r = await call('/api/listings', { token: alice, method: 'POST', body: listing(over) });
      assert.equal(r.status, 400, field);
      assert.equal(r.data.field, field);
    }
  });

  await test('чужое фото прикрепить нельзя', async () => {
    const r = await call('/api/listings', { token: bob, method: 'POST', body: listing({ photos: [photo] }) });
    assert.equal(r.data.error, 'photos_lost');
  });

  await test('создание и лента без телефона', async () => {
    const r = await call('/api/listings', { token: alice, method: 'POST', body: listing({ photos: [photo] }) });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    id = r.data.id;
    const feed = await call('/api/listings');
    assert.equal(feed.data.items[0].photo, photo);
    assert.ok(!JSON.stringify(feed.data).includes('77011234567'));
    const one = await call(`/api/listings/${id}`, { token: bob });
    assert.equal(one.data.item.mine, false);
    assert.ok(!JSON.stringify(one.data).includes('77011234567'));
    const contact = await call(`/api/listings/${id}/contact`, { method: 'POST' });
    assert.equal(contact.data.phone, '77011234567');
    assert.equal(contact.data.telegram, '');
    assert.equal((await call(`/api/listings/${id}/contact`, { token: bob, method: 'POST' })).data.telegram, 'aliya_kz');
  });

  await test('поиск по-русски без учёта регистра и ё, фильтры, сортировка', async () => {
    const q = async (p) => (await call(`/api/listings?${new URLSearchParams(p)}`)).data.items.length;
    assert.equal(await q({ q: 'ВЕЛОСИПЕД елочный' }), 1);
    assert.equal(await q({ q: 'самолет' }), 0);
    assert.equal(await q({ city: 'astana', cat: 'hobby', min: 1000, max: 90000, cond: 'used', type: 'bargain', sort: 'cheap' }), 1);
    assert.equal(await q({ city: 'almaty' }), 0);
    assert.equal(await q({ max: 100 }), 0);
    assert.equal(await q({ q: "'; DROP TABLE listings; --" }), 0);
    assert.equal(await q({ ids: `${id},999` }), 1);
  });

  await test('услуга без состояния и «даром»', async () => {
    const r = await call('/api/listings', { token: bob, method: 'POST', body: listing({ title: 'Отдам котят', category: 'animals', condition: '', priceType: 'free', price: 500 }) });
    assert.equal(r.status, 201);
    const one = (await call(`/api/listings/${r.data.id}`)).data.item;
    assert.equal(one.price, 0);
    assert.equal(one.condition, null);
  });

  await test('чужое объявление нельзя менять и удалять', async () => {
    assert.equal((await call(`/api/listings/${id}`, { token: bob, method: 'PUT', body: listing() })).status, 404);
    assert.equal((await call(`/api/listings/${id}`, { token: bob, method: 'DELETE' })).status, 404);
    assert.equal((await call(`/api/mine/${id}`, { token: bob })).status, 404);
  });

  await test('мои объявления, правка, продано и возврат', async () => {
    assert.equal((await call('/api/mine', { token: alice })).data.items.length, 1);
    assert.equal((await call(`/api/listings/${id}`, { token: alice, method: 'PUT', body: listing({ price: 70000, photos: [photo] }) })).status, 200);
    await call(`/api/listings/${id}/status`, { token: alice, method: 'POST', body: { action: 'sold' } });
    assert.equal((await call('/api/listings?cat=hobby')).data.items.length, 0);
    assert.equal((await call(`/api/listings/${id}/contact`, { method: 'POST' })).status, 410);
    await call(`/api/listings/${id}/status`, { token: alice, method: 'POST', body: { action: 'restore' } });
    assert.equal((await call('/api/listings?cat=hobby')).data.items[0].price, 70000);
  });

  await test('страница продавца, похожие и счётчик', async () => {
    const second = (await call('/api/listings', { token: alice, method: 'POST', body: listing({ title: 'Самокат', city: 'almaty' }) })).data.id;
    const one = (await call(`/api/listings/${id}`, { token: bob })).data;
    assert.equal(one.seller.count, 2);
    assert.ok(one.seller.since > 0);
    assert.ok(one.similar.some((x) => x.id === second));
    assert.ok(one.similar.every((x) => x.id !== id));
    assert.equal(one.item.chat, true);
    const page = await call(`/api/listings/${id}/seller`);
    assert.equal(page.status, 200);
    assert.equal(page.data.seller.name, 'Алия');
    assert.deepEqual(page.data.items.map((x) => x.id).sort(), [id, second].sort());
    const text = JSON.stringify([one, page.data]);
    assert.ok(!text.includes(alice) && !/"owner"|77011234567|u:[a-f0-9]{24}/.test(text));
    assert.equal((await call('/api/listings')).data.total, 3);
    assert.equal((await call('/api/listings/999999/seller')).status, 404);
    assert.equal((await call(`/api/listings/${second}`, { token: alice, method: 'DELETE' })).status, 200);
  });

  await test('превью ссылки и обычные страницы', async () => {
    const page = await call(`/item/${id}`);
    assert.match(page.data, /<title>[^<]*tapty\.<\/title>/);
    assert.match(page.data, new RegExp(`/p/${photo}`));
    for (const path of ['/', '/search', '/me', '/new', '/chats', '/chat/1', `/seller/${id}`]) {
      const r = await fetch(BASE + path, { headers: { accept: 'text/html', 'sec-fetch-mode': 'navigate' } });
      assert.equal(r.status, 200, path);
      assert.match(await r.text(), /id="view"/);
    }
  });

  await test('страницы категорий и городов на двух языках и карта сайта', async () => {
    const find = async (path) => {
      const r = await fetch(BASE + path, { headers: { accept: 'text/html' } });
      return [r.status, await r.text()];
    };
    const [status, ru] = await find('/cat/electronics');
    assert.equal(status, 200);
    assert.match(ru, /<title>Телефоны и электроника — объявления \| tapty\.<\/title>/);
    assert.match(ru, /<link rel="canonical" href="[^"]*\/cat\/electronics">/);
    assert.match(ru, /hreflang="kk" href="[^"]*\/kk\/cat\/electronics"/);
    assert.match(ru, /<h1>Телефоны и электроника<\/h1>/);
    const [, kk] = await find('/kk/cat/electronics/astana');
    assert.match(kk, /<html lang="kk"/);
    assert.match(kk, /<title>Телефондар мен электроника, Астана — хабарландырулар \| tapty\.<\/title>/);
    // страница без объявлений не попадает в поиск
    const [, empty] = await find('/city/turkistan');
    assert.match(empty, /<meta name="robots" content="noindex">/);
    // неизвестные названия — обычная оболочка сайта без своего заголовка
    const [, unknown] = await find('/cat/moon');
    assert.doesNotMatch(unknown, /rel="canonical"/);
    const map = await fetch(`${BASE}/sitemap.xml`);
    assert.equal(map.status, 200);
    assert.match(map.headers.get('content-type'), /xml/);
    const xml = await map.text();
    assert.match(xml, /<loc>[^<]*\/item\/\d+<\/loc>/);
    assert.doesNotMatch(xml, /turkistan/);
  });

  const adminHeaders = { 'x-admin-key': encodeURIComponent('секрет-админа') };
  const admin = (path, body, method = body ? 'POST' : 'GET') => call(`/api/admin/${path}`, { method, body, headers: adminHeaders });
  const moderate = (item, action, reason) => admin('listings', { ids: [item], action, reason });
  const ownerOf = async (item) => (await admin(`listings/${item}`)).data.item.owner;
  const banSeller = async (item, days = 0) => admin(`users/${await ownerOf(item)}`, { action: 'ban', days });
  const queued = async (type) => (await admin('queue')).data.items.filter((i) => i.type === type);
  const dismiss = (complaint) => admin(`complaints/${complaint}`, undefined, 'DELETE');

  await test('жалоба и модерация', async () => {
    sent.length = 0;
    assert.equal((await call(`/api/listings/${id}/report`, { method: 'POST', body: { reason: 'fraud' } })).status, 200);
    await new Promise((r) => setTimeout(r, 300));
    assert.match(sent.at(-1)?.text ?? '', new RegExp(`Жалоба на объявление</b> №${id}`), 'владельцу пришло уведомление');
    assert.equal(sent.at(-1).reply_markup.inline_keyboard[0][0].text, '🛠 Открыть админку');
    assert.equal((await call('/api/admin/queue', { headers: { 'x-admin-key': 'x' } })).status, 403);
    const [first] = await queued('listing');
    assert.deepEqual([first.id, first.reasons, first.level, first.hidden], [id, { fraud: 1 }, 'high', false]);
    assert.equal((await moderate(id, 'hide', '')).data.field, 'reason');
    assert.deepEqual((await moderate(id, 'hide', 'Похоже на мошенничество')).data, { done: 1, skipped: 0 });
    assert.deepEqual(await queued('listing'), []);
    assert.equal((await call(`/api/listings/${id}`, { token: bob })).status, 404);
    assert.equal((await call(`/api/listings/${id}/seller`)).status, 404);
    assert.equal((await call(`/api/listings/${id}`, { token: alice, method: 'DELETE' })).status, 403);
    // причину видит только автор
    assert.equal((await call(`/api/listings/${id}`, { token: alice })).data.item.hideReason, 'Похоже на мошенничество');
    assert.equal((await call('/api/mine', { token: alice })).data.items.find((i) => i.id === id).hideReason, 'Похоже на мошенничество');
    assert.equal((await banSeller(id)).status, 200);
    const other = await signUp('Тот же номер');
    assert.equal((await call('/api/listings', { token: other, method: 'POST', body: listing() })).data.error, 'banned');
    assert.equal((await upload(alice)).data.error, 'banned');
    assert.deepEqual((await moderate(id, 'show')).data, { done: 0, skipped: 1 });
    assert.deepEqual((await moderate(id, 'delete')).data, { done: 1, skipped: 0 });
    // Кеш фото на краю сети живёт дальше, поэтому проверяем запрос без кеша.
    assert.equal((await fetch(`${BASE}/p/${photo}`)).status, 404);
  });

  const create = async (token, over, ip) => {
    const r = await call('/api/listings', { token, method: 'POST', body: listing(over), headers: ip ? { 'cf-connecting-ip': ip } : {} });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    return r.data.id;
  };
  const read = async (itemId, token) => (await call(`/api/listings/${itemId}`, { token })).data;

  await test('снижение цены: прежняя показывается, пока цена ниже неё', async () => {
    const seller = await signUp('Скидка');
    const body = { title: 'Кресло офисное', phone: '77030000001', price: 50000 };
    const item = await create(seller, body);
    const set = async (price, priceType = 'bargain') => {
      const r = await call(`/api/listings/${item}`, { token: seller, method: 'PUT', body: listing({ ...body, price, priceType }) });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      return (await read(item)).item.oldPrice;
    };
    assert.equal((await read(item)).item.oldPrice, 0);
    assert.equal(await set(40000), 50000);
    assert.equal(await set(40000), 50000);
    assert.equal(await set(30000, 'fixed'), 50000);
    assert.equal((await call('/api/listings?ids=' + item)).data.items[0].oldPrice, 50000);
    assert.equal(await set(45000), 0);
    assert.equal(await set(44000), 45000);
    assert.equal(await set(60000), 0);
    assert.equal(await set(0, 'free'), 0);
    assert.equal(await set(100), 0);
  });

  await test('услуги и работа: свои условия оплаты вместо сделки', async () => {
    // свой адрес, чтобы не расходовать лимит регистраций остальных проверок
    const seller = await signUp('Мастер', { ip: '198.51.100.41' });
    const body = { title: 'Ремонт стиральных машин', category: 'services', condition: 'new', phone: '77030000041', price: 5000, priceType: 'fixed' };
    const item = await create(seller, { ...body, unit: 'hour' });
    const one = (await read(item)).item;
    assert.deepEqual([one.priceType, one.unit, one.price, one.condition], ['fixed', 'hour', 5000, null]);
    const put = async (over) => {
      const r = await call(`/api/listings/${item}`, { token: seller, method: 'PUT', body: listing({ ...body, ...over }) });
      if (r.status !== 200) return r.data.field;
      const { priceType, unit, price, oldPrice } = (await read(item)).item;
      return [priceType, unit, price, oldPrice];
    };
    assert.deepEqual(await put({ unit: 'hour', price: 4000 }), ['fixed', 'hour', 4000, 5000]);
    // за день и за час — разные цены, скидкой это не считается
    assert.deepEqual(await put({ unit: 'day', price: 3000 }), ['fixed', 'day', 3000, 0]);
    // чужая единица отбрасывается
    assert.deepEqual(await put({ unit: 'month', price: 3000 }), ['fixed', '', 3000, 0]);
    assert.deepEqual(await put({ priceType: 'negotiable', unit: 'day' }), ['negotiable', '', 0, 0]);
    // не обновившееся приложение присылает «торг»
    assert.deepEqual(await put({ priceType: 'bargain', price: 6000 }), ['fixed', '', 6000, 0]);
    assert.deepEqual(await put({ priceType: 'exchange', price: 0 }), ['negotiable', '', 0, 0]);
    assert.equal(await put({ price: 0 }), 'price');
    assert.equal((await call('/api/listings', { token: seller, method: 'POST', body: listing({ category: 'hobby', priceType: 'negotiable' }) })).data.field, 'priceType');

    const job = await create(seller, { title: 'Продавец в магазин', category: 'jobs', phone: '77030000041', priceType: 'fixed', price: 250000, unit: 'month' });
    const setJob = (price) =>
      call(`/api/listings/${job}`, { token: seller, method: 'PUT', body: listing({ title: 'Продавец в магазин', category: 'jobs', phone: '77030000041', priceType: 'fixed', price, unit: 'month' }) });
    assert.equal((await setJob(200000)).status, 200);
    assert.deepEqual([(await read(job)).item.unit, (await read(job)).item.oldPrice], ['month', 0]);
    assert.equal((await read(job)).same.length, 0);

    // договорная цена не попадает под «цена до» и не считается самой дешёвой
    const ask = await create(seller, { title: 'Грузчики', category: 'services', phone: '77030000041', priceType: 'negotiable' });
    const q = async (p) => (await call(`/api/listings?${new URLSearchParams({ cat: 'services', ...p })}`)).data.items.map((i) => i.id);
    assert.deepEqual(await q({ type: 'negotiable' }), [ask, item]);
    assert.deepEqual(await put({ unit: 'hour', price: 7000 }), ['fixed', 'hour', 7000, 0]);
    assert.deepEqual(await q({ max: 100000 }), [item]);
    assert.deepEqual(await q({ sort: 'cheap' }), [item, ask]);
    assert.equal((await call('/api/price-hint?' + new URLSearchParams({ title: 'Ремонт стиральных машин', cat: 'services' }))).data.count, 0);
  });

  await test('помощник поиска: разбор просьбы без нейросети', async () => {
    const parsed = (text) => {
      const f = basicFilters(text);
      return Object.fromEntries(Object.entries(f).filter(([, v]) => (Array.isArray(v) ? v.length : v)));
    };
    assert.deepEqual(parsed('Ноутбук для учёбы до 150 000 в Астане'), { words: ['ноутбук', 'учебы'], city: 'astana', max: 150000 });
    assert.deepEqual(parsed('Қарағандыда 50 мыңға дейін диван'), { words: ['диван'], city: 'karaganda', max: 50000 });
    assert.deepEqual(parsed('что-нибудь для ребенка даром'), { words: ['ребенка'], type: 'free' });
    const semey = parsed('в Семее новый iphone за 1,5 млн');
    assert.deepEqual([semey.city, semey.max, semey.cond, semey.words], ['semey', 1500000, 'new', ['iphone']]);
    assert.equal(parsed('семейный палатка').city, undefined);
    assert.equal(parsed('игрушки от 2 лет').min, undefined);
    assert.equal(parsed('диван б/у недорого').cond, 'used');
    assert.equal(parsed('диван б/у недорого').sort, 'cheap');

    assert.equal(parseFilters('не знаю'), null);
    assert.equal(parseFilters('{сломано'), null);
    const odd = cleanFilters({ words: [' Диван! ', 'купить', 5, 'а'], cat: 'x', city: 'paris', min: 900, max: '5', cond: 'old', type: 'sale' });
    assert.deepEqual(odd, { words: ['диван'], cat: '', city: '', min: 900, max: null, cond: '', type: '', sort: '' });
    assert.deepEqual([cleanFilters({ min: 500, max: 100 }).min, cleanFilters(null).words], [100, []]);
  });

  await test('помощник поиска: нейросеть, запасной разбор и пределы', async () => {
    const seller = await signUp('Самокаты');
    const scooter = await create(seller, { title: 'Самокат складной', description: 'Для взрослых', phone: '77030000011', price: 42000, category: 'kids' });
    const helmet = await create(seller, { title: 'Шлем защитный', description: 'Подойдёт под самокат', phone: '77030000011', price: 7000, category: 'kids' });
    const ask = (body, options = {}) => call('/api/ai/search', { method: 'POST', body, ...options });

    // нейросеть переводит задачу в слова; невозможную цену снимает сам поиск и говорит об этом
    const smart = await ask({ text: 'на чём ехать на работу', lang: 'ru' });
    assert.equal(smart.status, 200, JSON.stringify(smart.data));
    assert.deepEqual([smart.data.ai, smart.data.filters.cat, smart.data.relaxed], [true, '', ['price']]);
    const ids = smart.data.items.map((i) => i.id);
    assert.ok(ids.includes(scooter) && ids.includes(helmet));
    assert.equal(smart.data.items[0].phone, undefined);

    // названная цифрами цена важнее разобранной моделью
    const bounded = await ask({ text: 'на чём ехать до 50 000' });
    assert.deepEqual([bounded.data.filters.max, bounded.data.relaxed], [50000, []]);

    // уточнение сохраняет прежние условия
    const refined = await ask({ text: 'подешевле', filters: bounded.data.filters });
    assert.deepEqual([refined.data.filters.words, refined.data.filters.sort], [['самокат', 'велосипед'], 'cheap']);
    const prices = refined.data.items.map((i) => i.price);
    assert.deepEqual(prices, [...prices].sort((a, b) => a - b));

    // другая вещь — новый поиск: прежняя цена не тянется следом, город остаётся
    const other = await ask({ text: 'а теперь шлем', filters: refined.data.filters });
    assert.deepEqual(
      [other.data.filters.words, other.data.filters.max, other.data.filters.sort, other.data.filters.city],
      [['шлем'], null, '', 'astana']
    );
    assert.deepEqual(other.data.items.map((i) => i.id), [helmet]);
    // без нейросети о другой вещи говорят новые слова, об уточнении — их отсутствие
    const switched = await ask({ text: 'сломайся самокат', filters: other.data.filters });
    assert.deepEqual([switched.data.filters.words, switched.data.filters.city], [['сломайся', 'самокат'], 'astana']);
    const narrowed = await ask({ text: 'до 10 000', filters: other.data.filters });
    assert.deepEqual([narrowed.data.filters.words, narrowed.data.filters.max], [['шлем'], 10000]);
    // непонятое продолжение ничего не меняет
    const lost = await ask({ text: 'какая сегодня погода', filters: other.data.filters });
    assert.deepEqual([lost.data.unclear, lost.data.items, lost.data.filters.words], [true, [], ['шлем']]);

    // убранное условие ищется без нейросети
    const again = await ask({ filters: { ...bounded.data.filters, max: null } });
    assert.deepEqual([again.data.ai, again.data.filters.max], [null, null]);

    // модель недоступна или отвечает не по делу — ищем по словам
    for (const text of ['сломайся самокат', 'болтай самокат']) {
      const plain = await ask({ text });
      assert.equal(plain.data.ai, false, text);
      assert.ok(plain.data.items.some((i) => i.id === scooter), text);
    }
    // другое окончание не мешает
    assert.ok((await ask({ text: 'болтай самокаты' })).data.items.some((i) => i.id === scooter));
    // совпадение в названии выше, чем в описании
    const order = (await ask({ text: 'болтай самокат' })).data.items.map((i) => i.id);
    assert.ok(order.indexOf(scooter) < order.indexOf(helmet));

    const unclear = await ask({ text: 'какая сегодня погода', city: 'astana' });
    assert.deepEqual([unclear.data.unclear, unclear.data.items], [true, []]);
    assert.equal((await ask({ text: 'я' })).status, 400);
    assert.equal((await ask({ text: 'д'.repeat(201) })).status, 400);
    assert.equal((await ask({})).status, 400);
    assert.equal((await ask({ filters: {} })).status, 400);
    assert.equal((await call('/api/ai/search')).status, 404);

    // свой дневной предел нейросети у каждого, поиск после него работает дальше
    const token = await signUp('Любопытный');
    const options = { token, headers: { 'cf-connecting-ip': '192.0.2.70' } };
    for (let i = 0; i < 30; i++) assert.equal((await ask({ text: 'на чём ехать' }, options)).data.ai, true);
    const over = await ask({ text: 'самокат' }, options);
    assert.deepEqual([over.data.ai, over.data.items.length > 0], [false, true]);
  });

  await test('предупреждения в переписке: что считается похожим на обман', async () => {
    const cases = [
      ['Переведите предоплату, и я отложу', ['money']],
      ['нужен задаток 5000', ['money']],
      ['Скиньте на каспи, отправлю такси', ['money']],
      ['Алдын ала төлем керек', ['money']],
      ['ақша жіберіңіз', ['money']],
      ['Скажите код из смс', ['code']],
      ['Вам придёт код, пришлите мне', ['code']],
      ['кодты жіберіңізші', ['code']],
      ['4111 1111 1111 1111', ['card']],
      ['KZ86 125K ZT50 0410 0100', ['card']],
      ['Оплатите тут: https://kaspi-pay.top/x', ['link']],
      ['зайдите на olx-dostavka.kz', ['link']],
      ['а если teлеграm', ['away']],
      ['пиши в WhatsАpp', ['away']],
      ['пошли в те\u200bлеграм', ['away']],
      ['Давайте в ватсап, там удобнее', ['away']],
      ['Напишите мне в Telegram', ['away']],
      ['пиши на вацап', ['away']],
      ['тг: 87011234567', ['away']],
      ['Ватсап есть у вас на фото?', []],
      ['Без предоплаты, смотрите на месте', []],
      ['Предоплата не нужна', []],
      ['Можно каспи переводом', []],
      ['Могу задать вопрос?', []],
      ['Мой номер +7 701 123 45 67', []],
      ['Штрих-код пришлите и промокод скажите', []],
      ['Вот объявление https://tapty.gdev.uk/item/5 и 2gis.kz/astana', []],
      ['Цена 150.000 тг, ул. Абая д.5', []],
      ['Здравствуйте! Ещё продаёте?', []],
    ];
    for (const [text, expected] of cases) assert.deepEqual(risks(text), expected, text);
    const shown = warnings([
      { id: 1, mine: false, text: 'предоплата 100%' },
      { id: 2, mine: true, text: 'скажите код из смс' },
      { id: 3, mine: false, text: 'предоплата, на карту 4111111111111111' },
      { id: 4, mine: false, text: 'предоплата', photo: 'x' },
    ]);
    assert.deepEqual([...shown], [[3, ['card', 'money']]]);
  });

  await test('районы: только из списка своего города, фильтр', async () => {
    const seller = await signUp('Район');
    const body = { title: 'Стол письменный', phone: '77030000002', category: 'home_garden' };
    for (const over of [{ area: 'alm_medeu' }, { area: 'x' }, { city: 'shymkent', area: 'ast_esil' }]) {
      const r = await call('/api/listings', { token: seller, method: 'POST', body: listing({ ...body, ...over }) });
      assert.equal(r.data.field, 'area', JSON.stringify(over));
    }
    const item = await create(seller, { ...body, area: 'ast_nura' });
    const found = async (p) => (await call(`/api/listings?cat=home_garden&${p}`)).data.items.map((x) => x.id);
    assert.deepEqual(await found('city=astana&area=ast_nura'), [item]);
    assert.deepEqual(await found('city=astana&area=ast_esil'), []);
    assert.equal((await read(item)).item.area, 'ast_nura');
  });

  await test('какие названия считаются одним товаром', async () => {
    const same = (a, b) => sameProduct(signature(a), signature(b));
    for (const [a, b] of [
      ['iPhone 13, 128 ГБ', 'Продам айфон 13 256гб черный'],
      ['iPhone 13', 'Apple iPhone13 128'],
      ['iPhone 14 Pro Max', 'айфон 14 про макс'],
      ['Samsung Galaxy S23', 'самсунг галакси s23 8/256'],
      ['Sony PlayStation 5', 'ps5 sony'],
      ['Велосипед горный Trek', 'горный велосипед trek'],
    ]) assert.ok(same(a, b), `${a} = ${b}`);
    for (const [a, b] of [
      ['iPhone 13', 'iPhone 14'],
      ['iPhone 13', 'iPhone 13 Pro'],
      ['iPhone 13', 'Чехол для iPhone 13'],
      ['Samsung Galaxy S23', 'Samsung Galaxy A23'],
      ['Ноутбук Asus 15', 'Монитор Asus 15'],
      ['Диван', 'Диван угловой'],
      ['Велосипед горный', 'Велосипед детский'],
    ]) assert.ok(!same(a, b), `${a} != ${b}`);
  });

  await test('«Телефоны» объединены с электроникой, старый id принимается', async () => {
    const token = await signUp('Нурлан');
    const old = await create(token, { title: 'Телефон кнопочный Nokia', category: 'phones', city: 'oral', phone: '77040000009' });
    assert.equal((await read(old)).item.category, 'electronics');
    const found = async (cat) => (await call(`/api/listings?city=oral&cat=${cat}`)).data.items.map((x) => x.id);
    assert.deepEqual(await found('electronics'), [old]);
    assert.deepEqual(await found('phones'), [old]);
    assert.equal((await call('/api/listings', { token, method: 'POST', body: listing({ category: 'constructor' }) })).status, 400);
    // объявление, сохранённое прежней версией, переезжает при запуске новой
    await stop();
    runSql(`UPDATE listings SET category = 'phones' WHERE id = ${old}`);
    await start({ ADMIN_KEY: 'секрет-админа' });
    assert.deepEqual(await found('electronics'), [old]);
    assert.equal((await read(old)).item.category, 'electronics');
    // дальше проверки считают электронику с нуля
    assert.equal((await call(`/api/listings/${old}`, { token, method: 'DELETE' })).status, 200);
  });

  await test('такие же товары по другой цене', async () => {
    const phone = (token, title, price, n) => create(token, { title, price, category: 'kids', phone: `7704000000${n}` });
    const [a, b, c] = [await signUp('Анна'), await signUp('Боря'), await signUp('Вера')];
    const mine = await phone(a, 'iPhone 13, 128 ГБ', 200000, 1);
    await phone(a, 'iPhone 13 второй', 150000, 1);
    const cheap = await phone(b, 'Айфон 13 синий', 180000, 2);
    const dear = await phone(c, 'iPhone 13 256gb', 230000, 3);
    await phone(b, 'iPhone 13 Pro', 300000, 2);
    await phone(c, 'iPhone 13', 200000, 3); // та же цена
    await phone(c, 'iPhone 13', 5000, 3); // слишком дёшево, чтобы быть тем же
    const r = await read(mine);
    assert.deepEqual(r.same.map((x) => x.id), [cheap, dear]);
    assert.ok(r.similar.every((x) => x.id !== cheap && x.id !== dear));
  });

  let chatId;
  let itemId;
  let seller;
  let buyer;
  const say = (token, text) => call(`/api/chats/${chatId}`, { token, method: 'POST', body: { text } });
  const unread = async (token) => (await call('/api/chats/unread', { token })).data.count;

  await test('чат: начало, непрочитанные, прочтение, чужим не виден', async () => {
    seller = await signUp('Сауле');
    buyer = await signUp('Тимур');
    itemId = await create(seller, { title: 'Гитара акустическая', phone: '77050000001', price: 40000 });
    const start = (token, text) => call(`/api/listings/${itemId}/chat`, { token, method: 'POST', body: { text } });
    assert.equal((await start(key(), 'Здравствуйте')).data.error, 'login_required');
    assert.equal((await start(seller, 'Себе')).data.error, 'own_listing');
    assert.equal((await start(buyer, '   ')).status, 400);
    assert.equal((await start(buyer, 'я'.repeat(1001))).status, 400);
    const first = await start(buyer, 'Ещё продаётся?');
    assert.equal(first.status, 201, JSON.stringify(first.data));
    chatId = first.data.chat;
    assert.equal((await start(buyer, '<img src=x onerror=alert(1)>')).data.chat, chatId);

    assert.equal(await unread(seller), 2);
    assert.equal(await unread(buyer), 0);
    assert.equal(await unread(key()), 0);
    const list = (await call('/api/chats', { token: seller })).data.items;
    assert.equal(list.length, 1);
    assert.equal(list[0].other, 'Тимур');
    assert.equal(list[0].unread, 2);
    assert.equal(list[0].lastMine, false);

    const unseen = (await call(`/api/chats/${chatId}`, { token: buyer })).data;
    assert.equal(unseen.read, 0);
    const opened = (await call(`/api/chats/${chatId}`, { token: seller })).data;
    assert.deepEqual(opened.messages.map((x) => x.mine), [false, false]);
    assert.equal(opened.chat.buying, false);
    assert.equal(await unread(seller), 0);
    const seen = (await call(`/api/chats/${chatId}`, { token: buyer })).data;
    assert.equal(seen.read, seen.messages.at(-1).id);
    assert.ok(!/u:[a-f0-9]{24}/.test(JSON.stringify([list, opened, seen])));

    const stranger = await signUp('Чужой');
    assert.equal((await call(`/api/chats/${chatId}`, { token: stranger })).status, 404);
    assert.equal((await say(stranger, 'влезу')).status, 404);
    assert.equal((await call('/api/chats', { token: stranger })).data.items.length, 0);
    assert.equal((await call('/api/chats', { token: key() })).status, 401);
  });

  await test('отзыв: только после ответа продавца, один на человека', async () => {
    const send = (token, rating, text = '', path = `/api/listings/${itemId}/review`) =>
      call(path, { token, method: 'POST', body: { rating, text } });
    assert.equal((await send(buyer, 5)).data.error, 'review_not_allowed');
    assert.equal((await say(seller, 'Да, продаётся')).status, 201);
    assert.equal((await call(`/api/chats/${chatId}?after=0`, { token: buyer })).data.chat.canReview, true);
    assert.equal((await call(`/api/chats/${chatId}`, { token: seller })).data.chat.canReview, false);
    assert.equal((await send(seller, 5)).data.error, 'review_not_allowed');
    assert.equal((await send(bob, 5)).data.error, 'review_not_allowed');
    assert.equal((await send(key(), 5)).data.error, 'login_required');
    for (const bad of [0, 6, 4.5, 'x']) assert.equal((await send(buyer, bad)).status, 400);
    assert.equal((await send(buyer, 5, 'Всё честно')).status, 200);
    assert.equal((await send(buyer, 4, 'Всё честно, чуть опоздала')).status, 200);
    const page = (await call(`/api/listings/${itemId}/seller`, { token: buyer })).data;
    assert.equal(page.seller.reviews, 1);
    assert.equal(page.seller.rating, 4);
    assert.equal(page.seller.verified, false);
    assert.equal(page.reviews.canReview, true);
    assert.deepEqual(page.reviews.items.map((x) => [x.name, x.rating, x.mine]), [['Тимур', 4, true]]);
    assert.equal((await call(`/api/listings/${itemId}/review`, { token: buyer, method: 'DELETE' })).status, 200);
    assert.equal((await read(itemId)).seller.reviews, 0);
  });

  await test('значок проверенного продавца и отзыв после удаления объявления', async () => {
    const buyers = [buyer, await signUp('Второй'), await signUp('Третий')];
    for (const token of buyers.slice(1)) {
      const r = await call(`/api/listings/${itemId}/chat`, { token, method: 'POST', body: { text: 'Возьму' } });
      assert.equal((await call(`/api/chats/${r.data.chat}`, { token: seller, method: 'POST', body: { text: 'Хорошо' } })).status, 201);
    }
    for (const [i, token] of buyers.slice(0, 2).entries()) {
      assert.equal((await call(`/api/listings/${itemId}/review`, { token, method: 'POST', body: { rating: 5 - i } })).status, 200);
    }
    assert.equal((await read(itemId)).seller.verified, false);
    const last = (await call('/api/chats', { token: buyers[2] })).data.items[0].id;
    // Продавец удалил объявление — переписка и право на отзыв остаются.
    const spare = await create(seller, { title: 'Струны', phone: '77050000001', price: 2000 });
    assert.equal((await call(`/api/listings/${itemId}`, { token: seller, method: 'DELETE' })).status, 200);
    const gone = (await call(`/api/chats/${last}`, { token: buyers[2] })).data.chat;
    assert.equal(gone.listing.status, 'gone');
    assert.equal(gone.listing.title, 'Гитара акустическая');
    assert.equal((await call(`/api/chats/${last}/review`, { token: buyers[2], method: 'POST', body: { rating: 5, text: 'Отлично' } })).status, 200);
    assert.equal((await call(`/api/chats/${last}/review`, { token: buyers[1], method: 'POST', body: { rating: 1 } })).status, 404);
    const info = (await read(spare)).seller;
    assert.deepEqual([info.reviews, info.rating, info.verified], [3, 4.7, true]);

    const queue = (await call('/api/admin/reviews', { headers: adminHeaders })).data.items;
    assert.equal(queue.length, 3);
    assert.equal((await call(`/api/admin/reviews/${queue[0].id}`, { method: 'DELETE', headers: { 'x-admin-key': 'x' } })).status, 403);
    await call(`/api/admin/reviews/${queue[0].id}`, { method: 'DELETE', headers: adminHeaders });
    assert.equal((await read(spare)).seller.reviews, 2);
  });

  await test('в чате нельзя слать без остановки', async () => {
    let r;
    for (let i = 0; i < 31; i++) r = await say(buyer, `сообщение ${i}`);
    assert.equal(r.data.error, 'rate_limit');
  });

  // Своя «сеть» для остальных проверок, чтобы не упереться в дневной предел регистраций.
  const ip = '203.0.113.7';
  const enter = (name, over = {}) => signUp(name, { ip, ...over });
  const post = (path, token, body) => call(path, { token, method: 'POST', body, headers: { 'cf-connecting-ip': ip } });
  const me = async (token) => (await call('/api/me', { token })).data.user;

  await test('резервный код: восстановление пароля, смена пароля, новый код', async () => {
    const first = key();
    const made = (await post('/api/auth/register', key(), { login: 'roza', name: 'Роза', key: first, consent: LEGAL_VERSION })).data;
    const signIn = (k) => post('/api/auth/login', key(), { login: 'roza', key: k });
    const recover = (code, k, login = 'roza') => post('/api/auth/recover', key(), { login, code, key: k });
    const second = key();
    assert.equal((await recover('0000-0000-0000-0000', second)).data.error, 'bad_code');
    assert.equal((await recover(made.code, second, 'nobody')).data.error, 'bad_code');
    // код можно вводить строчными, без дефисов и с пробелами
    const back = await recover(` ${made.code.toLowerCase().replaceAll('-', ' ')} `, second);
    assert.equal(back.status, 200, JSON.stringify(back.data));
    assert.notEqual(back.data.code, made.code);
    assert.equal(await me(made.token), null);
    assert.equal((await me(back.data.token)).login, 'roza');
    assert.equal((await signIn(first)).data.error, 'bad_credentials');
    assert.equal((await recover(made.code, key())).data.error, 'bad_code');

    const other = (await signIn(second)).data.token;
    const third = key();
    assert.equal((await post('/api/auth/password', key(), { key: second, newKey: third })).data.error, 'login_required');
    const wrong = await post('/api/auth/password', other, { key: first, newKey: third });
    assert.deepEqual([wrong.status, wrong.data.error], [403, 'wrong_password']);
    assert.equal((await post('/api/auth/password', other, { key: second, newKey: 'x' })).status, 400);
    assert.equal((await post('/api/auth/password', other, { key: second, newKey: third })).status, 200);
    assert.equal((await me(other)).login, 'roza');
    assert.equal(await me(back.data.token), null);
    assert.equal((await signIn(second)).data.error, 'bad_credentials');
    assert.equal((await signIn(third)).status, 200);

    assert.equal((await post('/api/auth/code', other, { key: second })).data.error, 'wrong_password');
    const fresh = (await post('/api/auth/code', other, { key: third })).data.code;
    assert.equal((await recover(back.data.code, key())).data.error, 'bad_code');
    assert.equal((await recover(fresh, key())).status, 200);

    let last;
    for (let i = 0; i < 6; i++) last = await recover('1111-1111-1111-1111', key(), 'guessing');
    assert.equal(last.data.error, 'rate_limit');
  });

  let anna;
  let boris;
  let talk;
  let shot;
  const form = (bytes = jpeg) => {
    const data = new FormData();
    data.set('full', new Blob([bytes]), 'full');
    data.set('thumb', new Blob([bytes]), 'thumb');
    return data;
  };

  await test('фото в чате видят только участники', async () => {
    [anna, boris] = [await enter('Продавец'), await enter('Покупатель два')];
    const goods = await create(anna, { title: 'Пылесос моющий', phone: '77060000001', price: 30000, category: 'electronics' });
    talk = (await post(`/api/listings/${goods}/chat`, boris, { text: 'Пришлите фото' })).data.chat;
    assert.equal((await post(`/api/chats/${talk}/photo`, anna, form(new TextEncoder().encode('не картинка')))).status, 400);
    const sent = await post(`/api/chats/${talk}/photo`, anna, form());
    assert.equal(sent.status, 201, JSON.stringify(sent.data));
    shot = sent.data.message.photo;
    assert.equal((await call('/api/chats', { token: boris })).data.items[0].last, '');
    assert.equal(await unread(boris), 1);
    assert.equal((await call(`/api/chats/${talk}`, { token: boris })).data.messages.at(-1).photo, shot);
    for (const size of ['', '/t']) {
      const r = await fetch(`${BASE}/api/chats/${talk}/photos/${shot}${size}`, { headers: { authorization: `Bearer ${boris}` } });
      assert.equal(r.status, 200);
      assert.match(r.headers.get('cache-control'), /private/);
      assert.deepEqual(new Uint8Array(await r.arrayBuffer()), jpeg);
      assert.equal((await fetch(`${BASE}/p/${shot}${size}`)).status, 404);
    }
    const stranger = await enter('Посторонний');
    assert.equal((await call(`/api/chats/${talk}/photos/${shot}`, { token: stranger })).status, 404);
    assert.equal((await call(`/api/chats/${talk}/photos/${shot}`, { token: key() })).status, 401);
    assert.equal((await post(`/api/chats/${talk}/photo`, stranger, form())).status, 404);
    // через свой диалог чужой снимок тоже не достать
    const theirs = (await post(`/api/listings/${goods}/chat`, stranger, { text: 'Здравствуйте' })).data.chat;
    assert.equal((await call(`/api/chats/${theirs}/photos/${shot}`, { token: stranger })).status, 404);
    const attach = await call('/api/listings', { token: anna, method: 'POST', body: listing({ phone: '77060000001', photos: [shot] }) });
    assert.equal(attach.data.error, 'photos_lost');
  });

  await test('блокировка закрывает переписку в обе стороны', async () => {
    const block = (token, method = 'POST') => call(`/api/chats/${talk}/block`, { token, method });
    const text = (token) => post(`/api/chats/${talk}`, token, { text: 'Ау' });
    assert.equal((await block(await enter('Мимо'))).status, 404);
    assert.equal((await block(key())).status, 401);
    assert.equal((await block(boris)).status, 200);
    assert.equal((await block(boris)).status, 200);
    assert.equal((await text(anna)).data.error, 'blocked');
    assert.equal((await post(`/api/chats/${talk}/photo`, anna, form())).data.error, 'blocked');
    assert.equal((await text(boris)).data.error, 'you_blocked');
    const another = await create(anna, { title: 'Утюг паровой', phone: '77060000001', price: 9000, category: 'electronics' });
    assert.equal((await post(`/api/listings/${another}/chat`, boris, { text: 'А это?' })).data.error, 'you_blocked');
    const seen = async (token) => (await call(`/api/chats/${talk}`, { token })).data.chat;
    assert.deepEqual([(await seen(boris)).blockedByMe, (await seen(boris)).canWrite], [true, false]);
    assert.deepEqual([(await seen(anna)).blockedByMe, (await seen(anna)).canWrite], [false, false]);
    assert.equal((await call('/api/chats', { token: boris })).data.items[0].blocked, true);
    // снять чужую блокировку нельзя
    await block(anna, 'DELETE');
    assert.equal((await text(anna)).data.error, 'blocked');
    await block(boris, 'DELETE');
    assert.equal((await text(anna)).status, 201);
  });

  await test('закрепить и удалить чат можно только у себя', async () => {
    const act = (token, path, method) => call(`/api/chats/${path}`, { token, method });
    const ids = async (token) => (await call('/api/chats', { token })).data.items.map((c) => c.id);
    const open = async (token) => (await call(`/api/chats/${talk}`, { token })).data;
    const kettle = await create(anna, { title: 'Чайник электрический', phone: '77060000001', price: 7000, category: 'electronics' });
    const newer = (await post(`/api/listings/${kettle}/chat`, boris, { text: 'Свободен?' })).data.chat;
    const stranger = await enter('Чужой');
    for (const [path, method] of [[`${talk}/pin`, 'POST'], [`${talk}/pin`, 'DELETE'], [`${talk}`, 'DELETE']]) {
      assert.equal((await act(stranger, path, method)).status, 404);
      assert.equal((await act(key(), path, method)).status, 401);
    }

    assert.equal((await ids(boris))[0], newer);
    assert.equal((await act(boris, `${talk}/pin`, 'POST')).status, 200);
    assert.deepEqual([(await ids(boris))[0], (await open(boris)).chat.pinned], [talk, true]);
    assert.deepEqual([(await ids(anna))[0], (await open(anna)).chat.pinned], [newer, false]);
    await act(boris, `${talk}/pin`, 'DELETE');
    assert.equal((await ids(boris))[0], newer);

    await act(boris, `${talk}/pin`, 'POST');
    await post(`/api/chats/${talk}`, anna, { text: 'Непрочитанное' });
    const before = (await call('/api/chats/unread', { token: boris })).data.count;
    const history = (await open(anna)).messages.length;
    assert.equal((await act(boris, `${talk}`, 'DELETE')).status, 200);
    assert.ok(!(await ids(boris)).includes(talk));
    assert.ok((await call('/api/chats/unread', { token: boris })).data.count < before);
    assert.deepEqual([(await open(boris)).messages, (await open(boris)).chat.pinned], [[], false]);
    // у собеседника всё на месте
    assert.ok((await ids(anna)).includes(talk));
    assert.equal((await open(anna)).messages.length, history);
    // новое сообщение возвращает диалог, но без удалённого
    await post(`/api/chats/${talk}`, anna, { text: 'Вы тут?' });
    assert.ok((await ids(boris)).includes(talk));
    assert.deepEqual((await open(boris)).messages.map((m) => m.text), ['Вы тут?']);
    const card = (await call('/api/chats', { token: boris })).data.items.find((c) => c.id === talk);
    assert.deepEqual([card.unread, card.pinned], [0, false]);
  });

  await test('жалоба из чата и решение модератора', async () => {
    const complain = (token, body) => post(`/api/chats/${talk}/complaint`, token, body);
    assert.equal((await complain(boris, { reason: 'bored' })).status, 400);
    assert.equal((await complain(key(), { reason: 'spam' })).data.error, 'login_required');
    assert.equal((await complain(await enter('Сбоку'), { reason: 'spam' })).status, 404);
    assert.equal((await admin(`chat-photos/${shot}`)).status, 404); // пока жалобы нет
    assert.equal((await complain(boris, { reason: 'spam' })).status, 201);
    assert.equal((await complain(boris, { reason: 'fraud', comment: 'Просит предоплату', block: true })).status, 201);
    assert.equal((await post(`/api/chats/${talk}`, anna, { text: 'Эй' })).data.error, 'blocked');
    let queue = await queued('chat');
    assert.equal(queue.length, 1);
    assert.deepEqual(
      [queue[0].reason, queue[0].comment, queue[0].author, queue[0].accused, queue[0].banned],
      ['fraud', 'Просит предоплату', 'Покупатель два', 'Продавец', false]
    );
    assert.ok(queue[0].messages.some((m) => m.photo === shot && m.accused));
    assert.equal(queue[0].messages[0].text, 'Пришлите фото');
    assert.equal((await admin(`chat-photos/${shot}`)).status, 200);
    assert.equal((await call(`/api/admin/chat-photos/${shot}`, { headers: { 'x-admin-key': 'x' } })).status, 403);
    assert.equal((await call('/api/admin/queue', { token: boris, headers: { 'x-admin-key': 'x' } })).status, 403);
    assert.equal((await dismiss(queue[0].id)).status, 200);
    assert.equal((await dismiss(queue[0].id)).status, 404);
    assert.equal((await queued('chat')).length, 0);
    assert.equal((await me(anna)).name, 'Продавец');
    await complain(boris, { reason: 'fraud' });
    queue = await queued('chat');
    assert.equal((await admin(`users/${queue[0].accusedId}`, { action: 'ban', days: 0 })).status, 200);
    assert.equal((await queued('chat')).length, 0);
    assert.equal((await post('/api/listings', anna, listing({ phone: '77060000009' }))).data.error, 'banned');
    assert.equal((await call('/api/listings?cat=electronics')).data.items.length, 0);
    const clean = await enter('Новый аккаунт');
    assert.equal((await post('/api/listings', clean, listing({ phone: '77060000001' }))).data.error, 'banned');
    assert.equal((await post('/api/listings', clean, listing({ phone: '77060000008' }))).status, 201);
  });

  await test('подсказка цены: похожие, проданные, состояние', async () => {
    const hint = async (over = {}, token) =>
      (await call(`/api/price-hint?${new URLSearchParams({ title: 'Монитор Dell P2419H', cat: 'electronics', ...over })}`, { token })).data;
    assert.deepEqual(await hint(), { count: 0 });
    const [x, y] = [await enter('Икс'), await enter('Игрек')];
    const sell = (token, price, n, over = {}) =>
      create(token, { title: 'Монитор Dell P2419H', category: 'electronics', phone: `7707000000${n}`, price, ...over });
    const one = await sell(x, 50000, 1);
    assert.deepEqual(await hint(), { count: 1, low: 50000, high: 50000, typical: 0, otherCondition: false });
    const sold = await sell(x, 60000, 1, { title: 'Dell P2419H монитор' });
    await post(`/api/listings/${sold}/status`, x, { action: 'sold' });
    await sell(y, 55555, 2);
    await sell(y, 900000, 2); // в разы дороже остальных
    await sell(y, 1000, 2, { title: 'Монитор Dell U2722D' }); // другая модель
    assert.deepEqual(await hint(), { count: 3, low: 50000, high: 60000, typical: 55600, otherCondition: false });
    assert.equal((await hint({}, x)).count, 1); // свои объявления не считаются
    assert.equal((await hint({ exclude: one })).count, 2);
    assert.deepEqual([(await hint({ cond: 'used' })).count, (await hint({ cond: 'used' })).otherCondition], [3, false]);
    assert.equal((await hint({ cond: 'new' })).otherCondition, true);
    await sell(y, 80000, 2, { condition: 'new' });
    assert.deepEqual(await hint({ cond: 'new' }), { count: 1, low: 80000, high: 80000, typical: 0, otherCondition: false });
    assert.deepEqual(await hint({ cat: 'x' }), { count: 0 });
    assert.deepEqual(await hint({ title: '!!!' }), { count: 0 });
  });

  await test('без аккаунта нельзя лайкать и писать', async () => {
    const [owner, fan, other] = [await enter('Хозяин'), await enter('Поклонник'), await enter('Другой')];
    const mk = (title) => create(owner, { title, phone: '77080000001' });
    const [one, two] = [await mk('Лампа настольная'), await mk('Стол письменный')];
    const fav = (token, path = '', method = 'GET', body) => call(`/api/favorites${path}`, { token, method, body });
    for (const token of [undefined, key()]) {
      for (const r of [await fav(token), await fav(token, `/${one}`, 'PUT'), await fav(token, `/${one}`, 'DELETE'), await fav(token, '', 'POST', { ids: [one] })]) {
        assert.equal(r.status, 401);
        assert.equal(r.data.error, 'login_required');
      }
      assert.equal((await call(`/api/listings/${one}/chat`, { token, method: 'POST', body: { text: 'Привет' } })).data.error, 'login_required');
      const contact = (await call(`/api/listings/${one}/contact`, { token, method: 'POST' })).data;
      assert.deepEqual(contact, { phone: '77080000001', whatsapp: false, telegram: '', locked: true, name: 'Алия' });
    }
    const open = (await call(`/api/listings/${one}/contact`, { token: fan, method: 'POST' })).data;
    assert.deepEqual([open.whatsapp, open.telegram, open.locked], [true, 'aliya_kz', false]);

    assert.deepEqual((await fav(fan)).data, { ids: [] });
    assert.deepEqual((await fav(fan, `/${one}`, 'PUT')).data.ids, [one]);
    assert.deepEqual((await fav(fan, `/${one}`, 'PUT')).data.ids, [one]);
    assert.deepEqual((await fav(fan, '/999999', 'PUT')).data.ids, [one]);
    assert.deepEqual((await fav(other)).data.ids, []);
    // перенос отметок с устройства: мусор и несуществующие номера отбрасываются
    const moved = (await fav(other, '', 'POST', { ids: [two, 'x', -1, 999999, one, two] })).data.ids;
    assert.deepEqual(moved, [two, one]);
    assert.deepEqual((await fav(other, `/${two}`, 'DELETE')).data.ids, [one]);
    await call(`/api/listings/${one}`, { token: owner, method: 'DELETE' });
    assert.deepEqual([(await fav(fan)).data.ids, (await fav(other)).data.ids], [[], []]);
  });

  await test('защитные заголовки у страниц, ответов и фото', async () => {
    const owner = await signUp('Заголовки', { ip: '203.0.113.40' });
    const photoId = (await upload(owner)).data.id;
    await create(owner, { title: 'Лампа настольная', phone: '77090000001', photos: [photoId] });
    const item = (await call('/api/listings')).data.items[0].id;
    for (const path of ['/', '/search', `/item/${item}`, '/js/app.js', '/api/config', `/p/${photoId}`, '/api/nothing']) {
      const r = await fetch(BASE + path);
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff', path);
      assert.match(r.headers.get('strict-transport-security') || '', /max-age=31536000; includeSubDomains/, path);
      assert.ok(r.headers.get('content-security-policy'), path);
    }
    const csp = (await fetch(`${BASE}/`)).headers.get('content-security-policy');
    assert.match(csp, /script-src 'self' https:\/\/accounts\.google\.com;.*frame-ancestors 'none'/);
    assert.doesNotMatch(csp, /unsafe/);
    const photo = await fetch(`${BASE}/p/${photoId}?x=1`);
    assert.match(photo.headers.get('content-security-policy'), /sandbox/);
    assert.match(photo.headers.get('cache-control'), /s-maxage=86400/);
  });

  await test('большое тело запроса отклоняется', async () => {
    const r = await call('/api/auth/login', { method: 'POST', body: { login: 'a'.repeat(200_000) } });
    assert.equal(r.data.error, 'too_large');
  });

  await test('сети IPv6 считаются целиком', async () => {
    assert.equal(network('203.0.113.7'), '203.0.113.7');
    assert.equal(network('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), network('2001:0db8:0001:0002::1'));
    assert.notEqual(network('2001:db8:1:2::1'), network('2001:db8:1:3::1'));
    assert.equal(network('2001:db8::1'), network('2001:db8:0:0:9::'));
  });

  await test('пароль одного аккаунта нельзя перебирать со многих адресов', async () => {
    const password = key();
    const login = 'brute_target';
    const send = (secret, ip) =>
      call('/api/auth/login', { token: key(), method: 'POST', body: { login, key: secret }, headers: { 'cf-connecting-ip': ip } });
    await call('/api/auth/register', { token: key(), method: 'POST', body: { login, name: 'Цель', key: password, consent: LEGAL_VERSION }, headers: { 'cf-connecting-ip': '198.51.100.1' } });
    // удачные входы в счёт не идут
    for (let i = 0; i < 3; i++) assert.equal((await send(password, '198.51.100.2')).status, 200);
    for (let i = 0; i < 50; i++) assert.equal((await send(key(), `198.51.101.${Math.floor(i / 5) + 1}`)).status, 401, `попытка ${i}`);
    assert.equal((await send(password, '198.51.100.3')).data.error, 'rate_limit');
  });

  await test('ключ админки нельзя подбирать, даже угадав после предела', async () => {
    const send = (secret, ip) =>
      call('/api/admin/counts', { headers: { 'x-admin-key': encodeURIComponent(secret), 'cf-connecting-ip': ip } });
    for (let i = 0; i < 25; i++) assert.equal((await send('секрет-админа', '192.0.2.10')).status, 200);
    const burst = await Promise.all(Array.from({ length: 30 }, () => send('мимо', '2001:db8:5:5::1')));
    assert.equal(burst.filter((r) => r.status === 403).length, 20);
    assert.equal(burst.filter((r) => r.status === 429).length, 10);
    // другой адрес той же сети /64 тоже закрыт, остальные — нет
    assert.equal((await send('секрет-админа', '2001:db8:5:5:ffff::2')).status, 429);
    assert.equal((await send('секрет-админа', '192.0.2.11')).status, 200);
  });

  await test('вход забывается после долгого простоя', async () => {
    const stale = await signUp('Давно не был', { ip: '203.0.113.50' });
    const fresh = await signUp('Был вчера', { ip: '203.0.113.50' });
    const hash = (token) => createHash('sha256').update(token).digest('hex');
    const past = (days) => Math.floor(Date.now() / 1000) - days * 86400;
    await stop();
    runSql(`UPDATE sessions SET created_at = ${past(91)} WHERE hash = '${hash(stale)}'`);
    runSql(`UPDATE sessions SET created_at = ${past(30)} WHERE hash = '${hash(fresh)}'`);
    await start({ ADMIN_KEY: 'секрет-админа' });
    assert.equal((await call('/api/me', { token: stale })).data.user, null);
    assert.equal((await call('/api/me', { token: fresh })).data.user.name, 'Был вчера');
  });

  await test('регистрация только с согласием, дата и редакция сохраняются', async () => {
    const send = (consent) =>
      call('/api/auth/register', { token: key(), method: 'POST', body: { login: 'consent_one', name: 'Асель', key: key(), consent }, headers: { 'cf-connecting-ip': '203.0.113.60' } });
    for (const consent of [undefined, true, '2000-01-01']) assert.equal((await send(consent)).data.error, 'consent');
    assert.equal((await send(LEGAL_VERSION)).status, 200);
    await stop();
    const [row] = querySql("SELECT created_at, consent_at, consent_version FROM users WHERE login = 'consent_one'");
    assert.equal(row.consent_version, LEGAL_VERSION);
    assert.equal(row.consent_at, row.created_at);
    await start({ ADMIN_KEY: 'секрет-админа' });
  });

  await test('удаление аккаунта стирает своё и не трогает чужое', async () => {
    const ip = '203.0.113.61';
    const secret = key();
    const leaver = await signUp('Уходящий', { ip, login: 'leaver', secret });
    const friend = await signUp('Остающийся', { ip });
    const send = (path, token, body) => call(path, { token, method: 'POST', body, headers: { 'cf-connecting-ip': ip } });
    const remove = (token, k) => send('/api/auth/delete', token, { key: k });
    const own = (await upload(leaver)).data.id;
    const mine = await create(leaver, { title: 'Самовар медный', phone: '77090000001', photos: [own] });
    const theirs = await create(friend, { title: 'Ковёр шерстяной', phone: '77090000002' });
    const toMe = (await send(`/api/listings/${mine}/chat`, friend, { text: 'Здравствуйте' })).data.chat;
    const fromMe = (await send(`/api/listings/${theirs}/chat`, leaver, { text: 'Привет' })).data.chat;
    await send(`/api/chats/${toMe}`, leaver, { text: 'Да' });
    await send(`/api/chats/${fromMe}`, friend, { text: 'Да' });
    const data = new FormData();
    data.set('full', new Blob([jpeg]), 'full');
    data.set('thumb', new Blob([jpeg]), 'thumb');
    const picture = (await send(`/api/chats/${fromMe}/photo`, friend, data)).data.message.photo;
    assert.ok((await send(`/api/listings/${theirs}/review`, leaver, { rating: 5 })).status < 300);
    assert.ok((await send(`/api/listings/${mine}/review`, friend, { rating: 4 })).status < 300);
    await call(`/api/favorites/${theirs}`, { token: leaver, method: 'PUT' });
    await call(`/api/favorites/${mine}`, { token: friend, method: 'PUT' });

    assert.equal((await remove(key(), secret)).data.error, 'login_required');
    assert.equal((await remove(leaver, key())).data.error, 'wrong_password');
    // пока жалоба не разобрана, переписка и объявление должны дождаться модератора
    await send(`/api/chats/${toMe}/complaint`, friend, { reason: 'spam' });
    const blocked = await remove(leaver, secret);
    assert.deepEqual([blocked.status, blocked.data.error], [409, 'under_review']);
    const [complaint] = await queued('chat');
    await dismiss(complaint.id);
    await moderate(mine, 'hide', 'Проверка');
    assert.equal((await remove(leaver, secret)).data.error, 'under_review');
    await moderate(mine, 'show');
    // жалоба самого уходящего удаляется вместе с ним
    await send(`/api/chats/${fromMe}/complaint`, leaver, { reason: 'spam' });
    const done = await remove(leaver, secret);
    assert.equal(done.status, 200, JSON.stringify(done.data));

    assert.equal((await call('/api/me', { token: leaver })).data.user, null);
    assert.equal((await send('/api/auth/login', key(), { login: 'leaver', key: secret })).data.error, 'bad_credentials');
    assert.equal((await call(`/api/listings/${mine}`)).status, 404);
    assert.equal((await fetch(`${BASE}/p/${own}`)).status, 404);
    assert.equal((await call('/api/chats', { token: friend })).data.items.length, 0);
    assert.equal((await call(`/api/chats/${fromMe}`, { token: friend })).status, 404);
    assert.deepEqual((await call('/api/favorites', { token: friend })).data.ids, []);
    assert.equal((await call(`/api/listings/${theirs}`)).data.seller.reviews, 0);
    assert.equal((await call('/api/mine', { token: friend })).data.items.length, 1);
    assert.equal((await queued('chat')).length, 0);
    // логин освободился
    await signUp('Тот же логин', { ip, login: 'leaver' });

    await stop();
    const orphan = (table, column) => `(SELECT COUNT(*) FROM ${table} WHERE ${column} NOT IN (SELECT id FROM users)) AS ${table}_${column}`;
    const [left] = querySql(`SELECT
      (SELECT COUNT(*) FROM messages WHERE chat_id IN (${toMe}, ${fromMe})) AS messages,
      (SELECT COUNT(*) FROM photos WHERE id IN ('${own}', '${picture}')) AS photos,
      (SELECT COUNT(*) FROM favorites WHERE listing_id = ${mine}) AS favorites,
      ${orphan('sessions', 'user_id')}, ${orphan('favorites', 'user_id')}, ${orphan('reviews', 'author')}, ${orphan('reviews', 'seller')},
      ${orphan('chats', 'buyer')}, ${orphan('chats', 'seller')}`);
    assert.deepEqual(Object.entries(left).filter(([, n]) => n), []);
    await start({ ADMIN_KEY: 'секрет-админа' });
  });

  await test('заблокированный может удалить аккаунт, блокировка остаётся', async () => {
    const ip = '203.0.113.62';
    const secret = key();
    const cheat = await signUp('Нарушитель', { ip, secret });
    const goods = await create(cheat, { title: 'Дрель ударная', phone: '77090000003' });
    await banSeller(goods);
    const done = await call('/api/auth/delete', { token: cheat, method: 'POST', body: { key: secret }, headers: { 'cf-connecting-ip': ip } });
    assert.equal(done.status, 200, JSON.stringify(done.data));
    const again = await signUp('Снова он', { ip });
    const retry = await call('/api/listings', { token: again, method: 'POST', body: listing({ phone: '77090000003' }) });
    assert.equal(retry.data.error, 'banned');
  });

  // Отдельный адрес, чтобы не упереться в пределы предыдущих проверок.
  const as = (ip) => (path, token, body, method = body ? 'POST' : 'GET') => call(path, { token, method, body, headers: { 'cf-connecting-ip': ip } });

  await test('предложенную цену принимает или отклоняет только продавец, один раз', async () => {
    const req = as('203.0.113.70');
    const [owner, guest, other] = await Promise.all(['Хозяин', 'Торговец', 'Лишний'].map((name) => signUp(name, { ip: '203.0.113.70' })));
    const goods = await create(owner, { title: 'Самокат', phone: '77070000001', price: 50000 });
    const firm = await create(owner, { title: 'Шлем', phone: '77070000001', price: 9000, priceType: 'fixed' });
    const offer = (sum, id = goods) => req(`/api/listings/${id}/chat`, guest, { offer: sum });
    for (const bad of [0, -5, 1.5, '40000', null, 1e12]) assert.equal((await offer(bad)).status, 400, String(bad));
    assert.equal((await offer(8000, firm)).data.error, 'no_offer');
    const chat = (await offer(40000)).data.chat;
    const open = async (token) => (await req(`/api/chats/${chat}`, token)).data;
    const first = (await open(owner)).messages[0];
    assert.deepEqual([first.kind, first.amount, first.state, first.mine], ['offer', 40000, '', false]);
    assert.equal((await req('/api/chats', owner)).data.items[0].lastKind, 'offer');
    const answer = (token, id, accept) => req(`/api/chats/${chat}/offers/${id}`, token, { accept });
    assert.equal((await answer(guest, first.id, true)).status, 403);
    assert.equal((await answer(other, first.id, true)).status, 404);
    assert.equal((await answer(owner, first.id, 'yes')).status, 400);
    // новое предложение закрывает прежнее
    await offer(45000);
    const second = (await open(owner)).messages.at(-1);
    assert.equal((await answer(owner, first.id, true)).data.error, 'offer_closed');
    assert.equal((await open(owner)).offers.find((o) => o.id === first.id).state, 'replaced');
    const both = await Promise.all([answer(owner, second.id, true), answer(owner, second.id, false)]);
    assert.deepEqual(both.map((r) => r.status).sort(), [201, 409]);
    const done = both.find((r) => r.status === 201).data.message;
    assert.equal(done.amount, 45000);
    assert.ok(['accepted', 'declined'].includes(done.kind));
    const seen = await open(guest);
    assert.equal(seen.offers.find((o) => o.id === second.id).state, done.kind);
    assert.equal(seen.messages.at(-1).kind, done.kind);
    // обычным сообщением предложение не подделать
    await req(`/api/chats/${chat}`, guest, { text: 'Предлагаю 1 ₸', kind: 'offer', amount: 1 });
    assert.equal((await open(owner)).messages.at(-1).kind, '');
    // цена в объявлении не меняется
    assert.equal((await req(`/api/listings/${goods}`, guest)).data.item.price, 50000);
    await offer(48000);
    const third = (await open(owner)).messages.at(-1);
    await req(`/api/listings/${goods}/status`, owner, { action: 'sold' });
    assert.equal((await answer(owner, third.id, true)).data.error, 'not_active');
    assert.equal((await offer(49000)).data.error, 'not_active');
  });

  await test('статистика видна только продавцу и не накручивается им самим', async () => {
    const ip = '203.0.113.72';
    const owner = await signUp('Статистик', { ip });
    const fan = await signUp('Поклонник', { ip });
    const goods = await create(owner, { title: 'Палатка', phone: '77070000004', price: 25000 });
    const mine = async () => (await call('/api/mine', { token: owner })).data.items.find((i) => i.id === goods);
    assert.deepEqual([(await mine()).views, (await mine()).favs, (await mine()).contacts], [0, 0, 0]);
    const open = (token, from) => as(from)(`/api/listings/${goods}/contact`, token, {});
    assert.equal((await open(owner, '203.0.113.73')).status, 200);
    await open(fan, '203.0.113.74');
    await open(fan, '203.0.113.74');
    await open(key(), '203.0.113.75');
    for (const token of [owner, fan]) await call(`/api/favorites/${goods}`, { token, method: 'PUT' });
    const stats = await mine();
    assert.deepEqual([stats.favs, stats.contacts], [1, 2]);
    const open_ = (await call(`/api/listings/${goods}`, { token: fan })).data.item;
    assert.ok(!('contacts' in open_) && !('favs' in open_));
  });

  await test('магазин: заявка, проверка модератором и страница', async () => {
    const ip = '203.0.113.80';
    const req = as(ip);
    const secret = key();
    const owner = await signUp('Лавочник', { ip, secret });
    const rival = await signUp('Сосед', { ip });
    const goods = await create(owner, { title: 'Чайник заварочный', phone: '77080000001' });
    const form = (over = {}) => ({
      name: 'Уютный дом', about: 'Посуда и всё для кухни', city: 'astana', address: 'Кабанбай батыра, 1', hours: 'с 10 до 20',
      phone: '8 708 000 00 02', logo: '', consent: LEGAL_VERSION, ...over,
    });
    const save = (token, over) => req('/api/shop', token, form(over), 'PUT');
    const mine = async (token) => (await req('/api/shop', token)).data.shop;
    const list = async () => (await admin('shops')).data.items;
    const decide = async (id, action, note = '', rev) =>
      admin(`shops/${id}`, { action, note, rev: rev ?? (await list()).find((s) => s.id === id).rev });

    assert.equal((await save(key())).data.error, 'login_required');
    assert.equal((await req('/api/shop', key())).data.error, 'login_required');
    for (const [over, field] of [
      [{ name: 'Я' }, 'shopName'], [{ name: '. . .' }, 'shopName'], [{ about: 'мало' }, 'about'], [{ city: 'moon' }, 'city'],
      [{ phone: '123' }, 'phone'], [{ address: 'а'.repeat(101) }, 'address'], [{ logo: 'не фото' }, 'logo'],
    ]) {
      const r = await save(owner, over);
      assert.deepEqual([r.status, r.data.field], [400, field], JSON.stringify(over).slice(0, 80));
    }
    for (const consent of [undefined, true, '2000-01-01']) assert.equal((await save(owner, { consent })).data.error, 'consent');
    assert.equal(await mine(owner), null);

    // чужое фото и фото из объявления логотипом не станут
    const foreign = (await upload(rival)).data.id;
    assert.equal((await save(owner, { logo: foreign })).data.error, 'photos_lost');
    const logo = (await upload(owner)).data.id;
    const made = await save(owner, { logo });
    assert.equal(made.status, 201, JSON.stringify(made.data));
    const { id } = made.data.shop;
    assert.deepEqual([made.data.shop.status, made.data.shop.phone, made.data.shop.logo], ['pending', '77080000002', logo]);
    // логотип нельзя прицепить к объявлению: вместе с объявлением он бы удалился
    const stolen = await req('/api/listings', owner, listing({ phone: '77080000001', photos: [logo] }));
    assert.equal(stolen.data.error, 'photos_lost');
    // до одобрения магазина никто не видит
    assert.equal((await req(`/api/shops/${id}`, rival)).status, 404);
    assert.equal((await req(`/api/shops/${id}/contact`, rival, {})).status, 404);
    assert.equal((await req(`/api/listings/${goods}`, rival)).data.seller.shop, null);
    // то же название с другими пробелами и регистром занято
    const taken = await save(rival, { name: 'уютный-дом.' });
    assert.deepEqual([taken.status, taken.data.error, taken.data.field], [409, 'shop_name_taken', 'shopName']);

    assert.equal((await call('/api/admin/shops', { headers: { 'x-admin-key': 'nope' } })).status, 403);
    assert.equal((await req(`/api/admin/shops/${id}`, owner, { action: 'approve', rev: 1 })).status, 403);
    const [waiting] = await list();
    assert.deepEqual([waiting.id, waiting.status, waiting.ads], [id, 'pending', 1]);
    // заявку поправили после того, как модератор её открыл: вслепую она не одобряется
    assert.equal((await save(owner, { logo, about: 'Посуда, кухня и немного другого', consent: undefined })).status, 200);
    assert.equal((await decide(id, 'approve', '', waiting.rev)).data.error, 'shop_changed');
    assert.equal((await decide(id, 'reject')).data.field, 'note');
    assert.equal((await decide(id, 'close', 'рано')).data.error, 'shop_changed');
    assert.equal((await decide(id, 'reject', 'Напишите подробнее')).status, 200);
    assert.deepEqual([(await mine(owner)).status, (await mine(owner)).note], ['rejected', 'Напишите подробнее']);
    // отклонённая заявка снова уходит на проверку
    const again = await save(owner, { logo });
    assert.deepEqual([again.data.shop.status, again.data.shop.note], ['pending', '']);
    assert.equal((await decide(id, 'approve')).status, 200);

    const page = (await req(`/api/shops/${id}`, rival)).data;
    assert.deepEqual([page.shop.name, page.shop.mine, page.items.map((i) => i.id)], ['Уютный дом', false, [goods]]);
    assert.ok(!('phone' in page.shop) && !('status' in page.shop) && !('owner' in page.shop));
    assert.equal((await req(`/api/shops/${id}/contact`, rival, {})).data.phone, '77080000002');
    assert.deepEqual((await req(`/api/listings/${goods}`, rival)).data.seller.shop, { id, name: 'Уютный дом', logo });
    assert.equal((await req(`/api/listings/${goods}/seller`, rival)).data.seller.shop.id, id);

    // подписки на магазин: свои и чужие, вход обязателен
    assert.equal((await call(`/api/shops/${id}/follow`, { method: 'PUT' })).status, 401);
    assert.equal((await call(`/api/shops/${id}/follow`, { token: owner, method: 'PUT' })).status, 400);
    assert.equal(page.shop.following, false);
    assert.equal((await call(`/api/shops/${id}/follow`, { token: rival, method: 'PUT' })).data.following, true);
    assert.equal((await req(`/api/shops/${id}`, rival)).data.shop.following, true);
    assert.deepEqual((await req('/api/follows', rival)).data.items.map((i) => i.id), [goods]);
    assert.deepEqual((await req('/api/follows', owner)).data.items, []);
    assert.equal((await call(`/api/shops/${id}/follow`, { token: rival, method: 'DELETE' })).data.following, false);
    assert.deepEqual((await req('/api/follows', rival)).data.items, []);

    // короткая ссылка: по имени в любом написании, и превью для мессенджеров
    assert.equal(page.shop.slug, 'уютный-дом');
    for (const slug of ['уютный-дом', 'Уютный%20дом', 'уютныйдом']) assert.equal((await req(`/api/shops/${slug}`, rival)).data.shop.id, id, slug);
    assert.equal((await req('/api/shops/нет-такого', rival)).status, 404);
    const link = await call(`/store/${encodeURIComponent('уютный-дом')}`);
    assert.match(link.data, /<title>Уютный дом — магазин на tapty\.<\/title>/);
    assert.match(link.data, new RegExp(`og:image" content="[^"]*/p/${logo}`));
    assert.match((await call(`/shop/${id}`)).data, /Уютный дом — магазин на tapty/);
    assert.doesNotMatch((await call('/store/нет-такого')).data, /магазин на tapty/);
    assert.match(await (await fetch(`${BASE}/sitemap.xml`)).text(), /<loc>[^<]*\/store\/%D1%83%D1%8E%D1%82%D0%BD%D1%8B%D0%B9-%D0%B4%D0%BE%D0%BC<\/loc>/);

    // у открытого магазина название не меняется, остальное правится сразу
    assert.equal((await save(owner, { name: 'Другое имя', logo })).data.error, 'shop_name_locked');
    const newLogo = (await upload(owner)).data.id;
    const edited = await save(owner, { logo: newLogo, hours: 'круглосуточно', consent: undefined });
    assert.deepEqual([edited.data.shop.status, edited.data.shop.hours], ['approved', 'круглосуточно']);
    assert.equal((await fetch(`${BASE}/p/${logo}/t`)).status, 404);

    // закрытый модератором: не виден, не правится и не удаляется владельцем
    assert.equal((await decide(id, 'close', 'Жалобы покупателей')).status, 200);
    assert.equal((await req(`/api/shops/${id}`, rival)).status, 404);
    assert.equal((await save(owner, { logo: newLogo })).data.error, 'shop_closed');
    assert.equal((await req('/api/shop', owner, undefined, 'DELETE')).data.error, 'shop_closed');
    assert.equal((await decide(id, 'reopen')).status, 200);
    assert.equal((await req(`/api/shops/${id}`, rival)).status, 200);

    // владелец удаляет магазин: логотип стирается, объявления остаются, название свободно
    assert.equal((await req('/api/shop', owner, undefined, 'DELETE')).status, 200);
    assert.equal(await mine(owner), null);
    assert.equal((await fetch(`${BASE}/p/${newLogo}/t`)).status, 404);
    assert.equal((await req(`/api/listings/${goods}`, rival)).data.seller.shop, null);
    const second = (await save(rival)).data.shop.id;
    await decide(second, 'approve');

    // блокировка продавца закрывает и магазин
    const hisGoods = await create(rival, { title: 'Сковорода', phone: '77080000003' });
    await banSeller(hisGoods);
    assert.equal((await req(`/api/shops/${second}`, owner)).status, 404);
    assert.equal((await mine(rival)).status, 'closed');
    assert.equal((await save(rival)).data.error, 'banned');

    // удаление аккаунта стирает и магазин с логотипом
    const lastLogo = (await upload(owner)).data.id;
    // номер закрытого магазина тоже заблокирован
    assert.equal((await save(owner, { name: 'Третий', logo: lastLogo })).data.error, 'banned');
    const third = (await save(owner, { name: 'Третий', logo: lastLogo, phone: '77080000009' })).data.shop.id;
    assert.equal((await req('/api/auth/delete', owner, { key: secret })).status, 200);
    assert.ok(!(await list()).some((s) => s.id === third));
    assert.equal((await fetch(`${BASE}/p/${lastLogo}/t`)).status, 404);
  });

  await test('очередь жалоб: сначала срочные и скрытые сайтом', async () => {
    const seller = await signUp('Очередной', { ip: '203.0.113.90' });
    const calm = await create(seller, { title: 'Стул кухонный', phone: '77090100001' }, '203.0.113.201');
    const sharp = await create(seller, { title: 'Стол кухонный', phone: '77090100001' }, '203.0.113.201');
    const many = await create(seller, { title: 'Шкаф кухонный', phone: '77090100001' }, '203.0.113.201');
    const report = (item, reason, ip) => call(`/api/listings/${item}/report`, { token: key(), method: 'POST', body: { reason }, headers: { 'cf-connecting-ip': ip } });
    await report(calm, 'wrong', '198.51.100.20');
    await report(sharp, 'fraud', '198.51.100.21');
    for (let i = 0; i < 5; i++) await report(many, 'sold', `198.51.102.${i + 1}`);
    const list = (await queued('listing')).filter((i) => [calm, sharp, many].includes(i.id));
    assert.deepEqual(list.map((i) => [i.id, i.level, i.hidden]), [[many, 'high', true], [sharp, 'high', false], [calm, 'low', false]]);
    assert.deepEqual(list[0].reasons, { sold: 5 });
    // жалобы признаны пустыми — объявление возвращается и больше не скрывается само
    assert.deepEqual((await admin('listings', { ids: [calm, sharp, many], action: 'show' })).data, { done: 3, skipped: 0 });
    assert.equal((await call(`/api/listings/${many}`)).status, 200);
    assert.equal((await queued('listing')).filter((i) => [calm, sharp, many].includes(i.id)).length, 0);
    // массовое скрытие и удаление
    const bad = [{ ids: [], action: 'delete' }, { ids: 'all', action: 'delete' }, { ids: [1.5], action: 'delete' }, { ids: [calm], action: 'burn' }, { ids: Array.from({ length: 51 }, (_, i) => i + 1), action: 'delete' }];
    for (const body of bad) assert.equal((await admin('listings', body)).status, 400, JSON.stringify(body).slice(0, 60));
    assert.deepEqual((await admin('listings', { ids: [calm, sharp, 999999], action: 'hide', reason: 'Неверная категория' })).data, { done: 2, skipped: 1 });
    const hidden = (await admin('listings?view=hidden')).data.items;
    assert.deepEqual(hidden.filter((i) => [calm, sharp].includes(i.id)).map((i) => i.hideReason), ['Неверная категория', 'Неверная категория']);
    assert.deepEqual((await admin('listings', { ids: [calm, sharp, many], action: 'delete' })).data, { done: 3, skipped: 0 });
    assert.equal((await call(`/api/listings/${many}`)).status, 404);
  });

  await test('стоп-слова подсвечивают объявления до проверки', async () => {
    const seller = await signUp('Подозрительный', { ip: '203.0.113.91' });
    const bad = await create(seller, { title: 'Телефон по предоплате', phone: '77090100002' }, '203.0.113.202');
    const innocent = await create(seller, { title: 'Поставки досок', description: 'ставки не делаем', phone: '77090100002' }, '203.0.113.202');
    const flagged = async () => (await admin('listings?view=flagged')).data.items;
    let list = await flagged();
    assert.deepEqual(list.find((i) => i.id === bad).flags, ['предоплат']);
    assert.ok(!list.some((i) => i.id === innocent));
    assert.equal((await admin('counts')).data.listings, list.length);
    await moderate(bad, 'show');
    assert.ok(!(await flagged()).some((i) => i.id === bad));
    // свой список слов
    assert.equal((await admin('settings', { stopwords: 'ок' }, 'PUT')).data.field, 'stopwords');
    assert.deepEqual((await admin('settings', { stopwords: 'ДОСОК,\nдосок; бревно' }, 'PUT')).data.stopwords, ['досок', 'бревно']);
    list = await flagged();
    assert.deepEqual(list.map((i) => [i.id, i.flags]), [[innocent, ['досок']]]);
    assert.deepEqual((await admin(`listings/${innocent}`)).data.flags, ['досок']);
    assert.deepEqual((await admin('settings', { stopwords: '' }, 'PUT')).data.stopwords, []);
    assert.deepEqual(await flagged(), []);
  });

  await test('блокировка на срок снимается сама и всё возвращает', async () => {
    const ip = '203.0.113.92';
    const req = as(ip);
    const seller = await signUp('Временный', { ip, login: 'temp_ban' });
    const on = await create(seller, { title: 'Утюг паровой', phone: '77090100003' }, '203.0.113.203');
    const sold = await create(seller, { title: 'Фен дорожный', phone: '77090100003' }, '203.0.113.203');
    await req(`/api/listings/${sold}/status`, seller, { action: 'sold' });
    const shop = (await req('/api/shop', seller, { name: 'Временная лавка', about: 'Техника для дома и дачи', city: 'astana', address: '', hours: '', phone: '77090100004', logo: '', consent: LEGAL_VERSION }, 'PUT')).data.shop.id;
    await admin(`shops/${shop}`, { action: 'approve', rev: 1 });
    const owner = await ownerOf(on);
    for (const days of [2, '7', null, undefined]) assert.equal((await admin(`users/${owner}`, { action: 'ban', days })).data.field, 'days');
    assert.equal((await admin('users/u:000000000000000000000000', { action: 'ban', days: 1 })).status, 404);
    await admin(`users/${owner}`, { action: 'ban', days: 7 });
    assert.equal((await call(`/api/listings/${on}`)).status, 404);
    assert.equal((await call(`/api/shops/${shop}`)).status, 404);
    assert.equal((await req('/api/listings', seller, listing({ phone: '77090100005' }))).data.error, 'banned');
    const banned = (await admin('users?view=banned')).data.items.find((u) => u.id === owner);
    assert.deepEqual([banned.login, banned.phones.sort()], ['temp_ban', ['77090100003', '77090100004']]);
    assert.ok(banned.until - Date.now() / 1000 > 6.9 * 86400 && banned.until - Date.now() / 1000 <= 7 * 86400);
    // срок вышел
    await stop();
    runSql(`UPDATE bans SET until = ${Math.floor(Date.now() / 1000) - 5} WHERE owner = '${owner}'`);
    await start({ ADMIN_KEY: 'секрет-админа' });
    assert.equal((await req('/api/listings', seller, listing({ phone: '77090100003' }))).status, 201);
    assert.equal((await call(`/api/listings/${on}`)).data.item.status, 'active');
    assert.equal((await call('/api/mine', { token: seller })).data.items.find((i) => i.id === sold).status, 'sold');
    assert.equal((await call(`/api/shops/${shop}`)).status, 200);
    assert.ok(!(await admin('users?view=banned')).data.items.some((u) => u.id === owner));
  });

  await test('разблокировка: общий номер остаётся закрытым из-за другого нарушителя', async () => {
    const ip = '203.0.113.93';
    const req = as(ip);
    const one = await signUp('Первый', { ip });
    const two = await signUp('Второй', { ip });
    const a = await create(one, { title: 'Лыжи беговые', phone: '77090100006' }, '203.0.113.204');
    const b = await create(two, { title: 'Санки детские', phone: '77090100006' }, '203.0.113.204');
    const own = await create(two, { title: 'Коньки', phone: '77090100007' }, '203.0.113.204');
    const [first, second] = [await ownerOf(a), await ownerOf(b)];
    await admin(`users/${first}`, { action: 'ban', days: 0 });
    await admin(`users/${second}`, { action: 'ban', days: 1 });
    await admin(`users/${first}`, { action: 'unban' });
    // номер всё ещё закрыт из-за второго
    assert.equal((await call(`/api/listings/${a}`)).status, 404);
    assert.equal((await req('/api/listings', one, listing({ phone: '77090100006' }))).data.error, 'banned');
    await admin(`users/${second}`, { action: 'unban' });
    for (const item of [a, b, own]) assert.equal((await call(`/api/listings/${item}`)).status, 200, String(item));
    assert.equal((await req('/api/listings', one, listing({ phone: '77090100006' }))).status, 201);
    // заблокированный номер без аккаунта виден и снимается отдельно
    await stop();
    runSql("INSERT INTO bans (value, created_at) VALUES ('77090100008', 1)");
    await start({ ADMIN_KEY: 'секрет-админа' });
    assert.deepEqual((await admin('users?view=banned')).data.items.find((u) => u.id === '77090100008').phones, ['77090100008']);
    await admin('users/77090100008', { action: 'unban' });
    assert.ok(!(await admin('users?view=banned')).data.items.some((u) => u.id === '77090100008'));
  });

  await test('выход на всех устройствах по решению модератора', async () => {
    const ip = '203.0.113.94';
    const secret = key();
    const phone = await signUp('Два телефона', { ip, login: 'two_phones', secret });
    const tablet = (await call('/api/auth/login', { token: key(), method: 'POST', body: { login: 'two_phones', key: secret }, headers: { 'cf-connecting-ip': ip } })).data.token;
    const found = (await admin('users')).data.items.find((u) => u.login === 'two_phones');
    assert.deepEqual([found.sessions, found.banned, found.ads], [2, false, 0]);
    assert.equal((await admin(`users/${found.id}`)).data.user.sessions, 2);
    assert.deepEqual((await admin(`users/${found.id}`, { action: 'logout' })).data, { ended: 2 });
    for (const token of [phone, tablet]) assert.equal((await call('/api/me', { token })).data.user, null);
  });

  await test('цифры за сегодня и за месяц', async () => {
    const before = (await admin('stats')).data;
    assert.equal(before.days.length, 30);
    const seller = await signUp('Счётный', { ip: '203.0.113.95' });
    await create(seller, { title: 'Мяч футбольный', phone: '77090100009' }, '203.0.113.206');
    const after = (await admin('stats')).data;
    assert.equal(after.today.users, before.today.users + 1);
    assert.equal(after.today.listings, before.today.listings + 1);
    assert.equal(after.totals.listings, before.totals.listings + 1);
    assert.equal(after.days.at(-1).date, new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 10));
    assert.ok(after.week.users >= after.today.users);
    const counts = (await admin('counts')).data;
    assert.deepEqual(Object.keys(counts).sort(), ['hidden', 'listings', 'queue', 'shops', 'users']);
  });

  await test('скрытое возвращается таким, каким было', async () => {
    const ip = '203.0.113.96';
    const req = as(ip);
    const seller = await signUp('Продавший', { ip, login: 'hidden_back' });
    const make = (title) => create(seller, { title, phone: '77090100020' }, '203.0.113.210');
    const sold = await make('Самокат детский');
    const reported = await make('Санки деревянные');
    const live = await make('Лыжи беговые');
    for (const item of [sold, reported]) await req(`/api/listings/${item}/status`, seller, { action: 'sold' });
    const state = async (item) => (await admin(`listings/${item}`)).data.item;
    const owner = await ownerOf(sold);
    const total = (await admin('counts')).data.hidden;
    await moderate(sold, 'hide', 'Неверная категория');
    await moderate(live, 'hide', 'Неверная категория');
    // повторное скрытие меняет причину, но не забывает, что было раньше
    await moderate(sold, 'hide', 'Повторное объявление');
    for (let i = 0; i < 5; i++) {
      await call(`/api/listings/${reported}/report`, { token: key(), method: 'POST', body: { reason: 'wrong' }, headers: { 'cf-connecting-ip': `198.51.103.${i + 1}` } });
    }
    assert.equal((await admin('counts')).data.hidden, total + 3);
    const rows = (await admin('listings?view=hidden')).data.items;
    assert.deepEqual([sold, reported, live].map((item) => rows.find((r) => r.id === item)).map((r) => [r.before, r.banned]), [['sold', false], ['sold', false], ['active', false]]);
    assert.equal((await admin('users')).data.items.find((u) => u.id === owner).hidden, 3);
    assert.equal((await admin(`users/${owner}`)).data.items.find((i) => i.id === sold).before, 'sold');
    await admin('listings', { ids: [sold, reported, live], action: 'show' });
    for (const [item, status] of [[sold, 'sold'], [reported, 'sold'], [live, 'active']]) assert.equal((await state(item)).status, status);
    // «Одобрить» уже показываемое ничего не меняет
    await moderate(sold, 'show');
    assert.equal((await state(sold)).status, 'sold');
    // скрытое во время блокировки тоже помнит, что было до неё
    await banSeller(sold);
    assert.equal((await admin('listings?view=hidden')).data.items.find((r) => r.id === sold).banned, true);
    await moderate(sold, 'hide', 'Запрещённый товар');
    await admin(`users/${owner}`, { action: 'unban' });
    assert.equal((await state(live)).status, 'active');
    assert.deepEqual([(await state(sold)).status, (await state(sold)).before], ['hidden', 'sold']);
    await moderate(sold, 'show');
    assert.equal((await state(sold)).status, 'sold');
  });

  await test('чистое объявление публикуется сразу, со стоп-словом ждёт проверки', async () => {
    const ip = '203.0.113.97';
    const req = as(ip);
    const seller = await signUp('Проверяемый', { ip, login: 'review_one' });
    const body = (over) => listing({ phone: '77090100030', ...over });
    const post = (over) => call('/api/listings', { token: seller, method: 'POST', body: body(over), headers: { 'cf-connecting-ip': '203.0.113.211' } });
    await admin('settings', { stopwords: 'предоплат\nоружие' }, 'PUT');
    const clean = (await post({ title: 'Ковер шерстяной' })).data;
    assert.equal(clean.review, false);
    assert.equal((await call(`/api/listings/${clean.id}`)).status, 200);
    const held = (await post({ title: 'Ковер по предоплате' })).data;
    assert.equal(held.review, true);
    const id = held.id;
    assert.equal((await call(`/api/listings/${id}`)).status, 404);
    assert.equal((await req(`/api/listings/${id}`, seller)).data.item.status, 'review');
    assert.equal((await req('/api/mine', seller)).data.items.find((i) => i.id === id).status, 'review');
    assert.equal((await req(`/api/listings/${id}/status`, seller, { action: 'sold' })).status, 403);
    const waiting = (await admin('listings?view=flagged')).data.items.find((i) => i.id === id);
    assert.deepEqual([waiting.status, waiting.flags], ['review', ['предоплат']]);
    assert.ok(!(await admin('listings?view=hidden')).data.items.some((i) => i.id === id));
    assert.ok(!(await queued('listing')).some((i) => i.id === id));
    // исправил текст — опубликовано; снова вписал слово — снова на проверке
    const put = (target, over) => req(`/api/listings/${target}`, seller, body(over), 'PUT');
    assert.equal((await put(id, { title: 'Ковер по предоплате', price: 5000 })).data.review, true);
    assert.equal((await put(id, { title: 'Ковер без условий' })).data.review, false);
    assert.equal((await call(`/api/listings/${id}`)).status, 200);
    assert.equal((await put(clean.id, { title: 'Ковер и оружие' })).data.review, true);
    assert.equal((await call(`/api/listings/${clean.id}`)).status, 404);
    // одобренное модератором не уходит на проверку, пока не менялся текст
    assert.deepEqual((await moderate(clean.id, 'show')).data, { done: 1, skipped: 0 });
    assert.equal((await put(clean.id, { title: 'Ковер и оружие', price: 100 })).data.review, false);
    assert.equal((await call(`/api/listings/${clean.id}`)).status, 200);
    // проданное после проверки остаётся проданным
    await req(`/api/listings/${id}/status`, seller, { action: 'sold' });
    assert.equal((await put(id, { title: 'Ковер, предоплата' })).data.review, true);
    await moderate(id, 'show');
    assert.equal((await admin(`listings/${id}`)).data.item.status, 'sold');
    // скрытое модератором из проверки уже не изменить и не удалить
    const other = (await post({ title: 'Нож и оружие' })).data.id;
    await moderate(other, 'hide', 'Запрещённый товар');
    assert.equal((await put(other, { title: 'Нож кухонный' })).status, 403);
    assert.equal((await req(`/api/listings/${other}`, seller, undefined, 'DELETE')).status, 403);
    await moderate(other, 'delete');
    // ждущее проверки автор удаляет сам, а заблокированный — нет
    const mine = (await post({ title: 'Оружие игрушечное' })).data.id;
    assert.equal((await req(`/api/listings/${mine}`, seller, undefined, 'DELETE')).status, 200);
    const last = (await post({ title: 'Оружие водяное' })).data.id;
    await banSeller(last);
    assert.equal((await req(`/api/listings/${last}`, seller, undefined, 'DELETE')).status, 403);
    const owner = await ownerOf(last);
    await admin(`users/${owner}`, { action: 'unban' });
    assert.equal((await admin(`listings/${last}`)).data.item.status, 'review');
    await admin('settings', { stopwords: '' }, 'PUT');
  });

  await test('нейросеть ловит то, что мимо стоп-слов, а при сбое не держит публикацию', async () => {
    const ip = '198.51.100.52';
    const req = as(ip);
    const seller = await signUp('Проверка ИИ', { ip, login: 'ai_review_one' });
    const post = (over) => req('/api/listings', seller, listing({ phone: '77090100050', ...over }), 'POST');
    // стоп-слов нет, но нейросеть видит нарушение — объявление ждёт проверки, причина видна модератору
    // проверки модератора идут со своего адреса, чтобы не делить общий предел запросов в админку
    const adminAs = (path, body, method) =>
      call(`/api/admin/${path}`, { method: method || (body ? 'POST' : 'GET'), body, headers: { ...adminHeaders, 'cf-connecting-ip': '198.51.100.53' } });
    const flagged = (await post({ title: 'Массаж эс.кор.т на дом' })).data;
    assert.equal(flagged.review, true);
    assert.equal((await call(`/api/listings/${flagged.id}`)).status, 404);
    const item = (await adminAs(`listings/${flagged.id}`)).data.item;
    assert.deepEqual([item.status, item.aiFlag], ['review', 'похоже на интимные услуги']);
    const waiting = (await adminAs('listings?view=flagged')).data.items.find((i) => i.id === flagged.id);
    assert.equal(waiting.aiFlag, 'похоже на интимные услуги');
    await adminAs('listings', { ids: [flagged.id], action: 'show' });
    assert.equal((await call(`/api/listings/${flagged.id}`)).status, 200);
    // нейросеть недоступна — публикация не стоит, решают только стоп-слова (тут их нет)
    const whenDown = (await post({ title: 'Велосипед нейтишка-сломайся' })).data;
    assert.equal(whenDown.review, false);
    assert.equal((await call(`/api/listings/${whenDown.id}`)).status, 200);
    // нейросеть ответила непонятно — тот же исход: публикуется как обычно
    const unclear = (await post({ title: 'Велосипед нейтишка-непонятно' })).data;
    assert.equal(unclear.review, false);
    assert.equal((await call(`/api/listings/${unclear.id}`)).status, 200);
  });

  await test('вход через Google: согласие при первом входе, затем обычный вход тем же токеном', async () => {
    const ip = '198.51.100.60';
    const req = as(ip);
    const google = (body) => req('/api/auth/google', undefined, body, 'POST');
    // неверный токен и токен для другого клиента отклоняются
    assert.equal((await google({ credential: 'мусор' })).status, 403);
    assert.equal((await google({ credential: googleToken({ aud: 'не тот клиент' }) })).status, 403);
    // первый раз этим аккаунтом Google: аккаунт ещё не создан, нужно согласие, но имя из профиля видно
    const credential = googleToken();
    const first = await google({ credential });
    assert.deepEqual([first.status, first.data], [200, { needsConsent: true, name: 'Гугл Тестов' }]);
    assert.equal((await req('/api/me', undefined)).data.user, null);
    // с согласием тем же токеном — аккаунт создаётся и сразу выдаётся сессия
    const created = await google({ credential, consent: LEGAL_VERSION });
    assert.ok(created.data.token);
    const me = await req('/api/me', created.data.token);
    assert.deepEqual(
      [me.data.user.name, me.data.user.google, me.data.user.login, me.data.user.email],
      ['Гугл Тестов', true, '', 'googletest@example.com']
    );
    // тем же Google-аккаунтом ещё раз — просто вход, без нового согласия и без второго аккаунта
    const again = await google({ credential: googleToken() });
    assert.ok(again.data.token);
    assert.notEqual(again.data.token, created.data.token);
    assert.equal((await req('/api/me', again.data.token)).data.user.email, 'googletest@example.com');
    // удалить аккаунт Google можно без пароля — подтверждать удаление им нечем
    assert.deepEqual((await req('/api/auth/delete', again.data.token, {}, 'POST')).data, { ok: true });
    assert.equal((await req('/api/me', again.data.token)).data.user, null);
  });

  await test('управление аккаунтом: имя, резервный код и удаление', async () => {
    const ip = '203.0.113.98';
    const req = as(ip);
    const seller = await signUp('Старое Имя', { ip, login: 'managed_one' });
    const item = await create(seller, { title: 'Глобус настольный', name: 'Старое Имя', phone: '77090100040' }, '203.0.113.212');
    const owner = await ownerOf(item);
    const manage = (body) => admin(`users/${owner}`, body);
    assert.equal((await call(`/api/admin/users/${owner}`, { method: 'POST', body: { action: 'code' }, headers: { 'x-admin-key': 'x' } })).status, 403);
    assert.equal((await manage({ action: 'rename', name: ' ' })).data.field, 'name');
    assert.equal((await manage({ action: 'rename', name: 'Новое  Имя' })).status, 200);
    assert.equal((await admin(`users/${owner}`)).data.user.name, 'Новое Имя');
    assert.equal((await admin(`listings/${item}`)).data.item.name, 'Новое Имя');
    // новый код действует: им задают новый пароль, прежний вход заканчивается
    const { code } = (await manage({ action: 'code' })).data;
    assert.match(code, /^[0-9A-Z]{4}(-[0-9A-Z]{4}){3}$/);
    const recovered = await req('/api/auth/recover', key(), { login: 'managed_one', key: 'a'.repeat(64), code });
    assert.equal(recovered.status, 200, JSON.stringify(recovered.data));
    assert.equal((await req('/api/mine', seller)).data.items?.length || 0, 0);
    // удаление: только с логином; скрытое объявление ему не мешает
    await moderate(item, 'hide', 'Неверная категория');
    assert.equal((await manage({ action: 'delete', login: 'managed' })).data.field, 'login');
    assert.equal((await manage({ action: 'delete', login: 'Managed_One ' })).status, 200);
    assert.equal((await admin(`listings/${item}`)).status, 404);
    assert.equal((await admin(`users/${owner}`)).status, 404);
    assert.equal((await req('/api/auth/login', key(), { login: 'managed_one', key: 'a'.repeat(64) })).status, 401);
    assert.equal((await manage({ action: 'rename', name: 'Кто-то' })).status, 404);
  });

  await test('настройки сайта и технические работы', async () => {
    const save = (body) => admin('settings', body, 'PUT');
    assert.equal((await call('/api/admin/settings', { method: 'PUT', body: { maintenance: true }, headers: { 'x-admin-key': 'x' } })).status, 403);
    for (const bad of ['https://evil.example/tapty', 'javascript:alert(1)', 'https://t.me.evil.example/x', 'a b']) {
      assert.equal((await save({ telegram: bad })).data.field, 'telegram', bad);
    }
    assert.equal((await save({ instagram: 'https://t.me/tapty' })).data.field, 'instagram');
    assert.equal((await save({ promoRu: 'я'.repeat(141) })).data.field, 'promoRu');
    await save({ telegram: '@tapty_kz', instagram: 'instagram.com/tapty.kz/', promoRu: 'Новости  тут' });
    let config = (await call('/api/config')).data;
    assert.deepEqual(config.social, { telegram: 'https://t.me/tapty_kz', instagram: 'https://instagram.com/tapty.kz' });
    assert.deepEqual([config.promo, config.maintenance], [{ ru: 'Новости тут', kk: '' }, null]);
    // остальные поля не трогаются
    await save({ maintenance: true, downRu: 'Вернёмся к вечеру' });
    config = (await call('/api/config')).data;
    assert.deepEqual([config.maintenance, config.social.telegram], [{ ru: 'Вернёмся к вечеру', kk: '' }, 'https://t.me/tapty_kz']);
    for (const path of ['/api/listings', '/api/me', '/api/chats']) {
      const r = await call(path);
      assert.deepEqual([r.status, r.data.error], [503, 'maintenance'], path);
    }
    assert.equal((await call('/api/auth/register', { token: key(), method: 'POST', body: {} })).status, 503);
    assert.equal((await admin('queue')).status, 200);
    await save({ maintenance: 'yes' });
    assert.equal((await call('/api/listings')).status, 200);
    // баннеры и подборки на главной
    const banner = { ru: 'Скидки недели', kk: '', textRu: 'Смотрите подборку', textKk: '', link: '/search?cat=electronics', tone: 'green' };
    assert.equal((await save({ banners: [banner, { ...banner, link: 'javascript:alert(1)' }] })).data.field, 'banners');
    assert.equal((await save({ banners: [{ ...banner, link: '//evil.example' }] })).data.field, 'banners');
    assert.equal((await save({ banners: [{ ...banner, ru: '' }] })).data.field, 'banners');
    assert.equal((await save({ banners: Array(6).fill(banner) })).data.field, 'banners');
    assert.equal((await save({ banners: [{ ...banner, link: 'https://tapty.gdev.uk/rules', tone: 'pink' }] })).status, 200);
    assert.equal((await call('/api/config')).data.banners[0].tone, 'purple');
    assert.equal((await save({ banners: [banner] })).status, 200);
    const pick = { ru: 'Телефоны до 100 000 ₸', kk: '', cat: 'electronics', city: '', max: '100000', q: '' };
    for (const bad of [{ ...pick, cat: 'moon' }, { ...pick, city: 'moon' }, { ...pick, cat: '', max: 0 }, { ...pick, ru: '' }, { ...pick, max: -5 }]) {
      assert.equal((await save({ collections: [bad] })).data.field, 'collections', JSON.stringify(bad));
    }
    assert.equal((await save({ collections: [pick] })).status, 200);
    config = (await call('/api/config')).data;
    assert.deepEqual([config.banners, config.collections.map((c) => [c.cat, c.max])], [[banner], [['electronics', 100000]]]);
    // остальные настройки не затронуты
    assert.equal(config.social.telegram, 'https://t.me/tapty_kz');
    await save({ banners: [], collections: [] });
    assert.deepEqual((await call('/api/config')).data.banners, []);
    // расписание: окно в будущем ничего не закрывает, идущее закрывает и показывает время окончания
    const sec = Math.floor(Date.now() / 1000);
    assert.equal((await save({ maintFrom: sec + 3600, maintTo: sec + 7200 })).status, 200);
    assert.equal((await call('/api/listings')).status, 200);
    assert.equal((await call('/api/config')).data.maintenance, null);
    assert.equal((await save({ maintFrom: sec + 3600, maintTo: sec + 60 })).data.field, 'maintTo');
    assert.equal((await save({ maintFrom: 0, maintTo: sec + 60 })).data.field, 'maintTo');
    assert.equal((await save({ maintFrom: 'вчера' })).data.field, 'maintFrom');
    await save({ maintFrom: sec - 10, maintTo: sec + 3600 });
    assert.equal((await call('/api/listings')).status, 503);
    assert.equal((await call('/api/config')).data.maintenance.until, sec + 3600);
    assert.equal((await admin('settings')).data.site.down, true);
    // окно без конца держится, пока его не выключат
    await save({ maintFrom: sec - 10, maintTo: 0 });
    assert.equal((await call('/api/listings')).status, 503);
    await save({ maintFrom: 0, maintTo: 0 });
    assert.equal((await call('/api/listings')).status, 200);
  });

  await test('изменения с чужих сайтов не принимаются', async () => {
    const send = (origin) =>
      call('/api/auth/logout', { token: key(), method: 'POST', headers: { 'cf-connecting-ip': '192.0.2.30', ...(origin && { origin }) } });
    assert.equal((await send()).status, 200);
    assert.equal((await send(BASE)).status, 200);
    assert.equal((await send('https://evil.example')).data.error, 'foreign_origin');
    assert.equal((await send('null')).status, 403);
  });

  await test('статистика по дням и частный профиль', async () => {
    const seller = await signUp('Статистик', { ip: '198.51.100.80' });
    const buyer = await signUp('Профильный', { ip: '198.51.100.81' });
    const mk = await call('/api/listings', { token: seller, method: 'POST', body: listing({ title: 'Велосипед для статистики', phone: '8 (777) 555-01-31' }), headers: { 'cf-connecting-ip': '198.51.100.80' } });
    assert.equal(mk.status, 201, JSON.stringify(mk.data));
    const id = mk.data.item?.id ?? mk.data.id;
    for (const ip of ['198.51.100.71', '198.51.100.72', '198.51.100.73']) {
      await call(`/api/listings/${id}`, { headers: { 'cf-connecting-ip': ip } });
    }
    await call(`/api/listings/${id}/contact`, { method: 'POST', headers: { 'cf-connecting-ip': '198.51.100.71' } });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal((await call('/api/stats')).status, 401);
    const s7 = (await call('/api/stats?days=7', { token: seller })).data;
    assert.equal(s7.days, 7);
    assert.equal(s7.series.views.length, 7);
    assert.ok(s7.total.views >= 3 && s7.total.contacts >= 1);
    assert.equal(s7.series.views.reduce((a, b) => a + b, 0), s7.total.views);
    assert.ok(s7.items.some((i) => i.id === id && i.views >= 3));
    assert.equal((await call('/api/stats?days=90', { token: seller })).data.series.views.length, 90);
    assert.equal((await call('/api/stats?days=5', { token: seller })).data.days, 30, 'неизвестный срок → 30');

    assert.equal((await call('/api/profile')).status, 401);
    assert.deepEqual((await call('/api/profile', { token: buyer })).data.profile, { about: '', city: '' });
    assert.equal((await call('/api/profile', { token: buyer, method: 'PUT', body: { city: 'nowhere', about: '' } })).data.field, 'city');
    assert.equal((await call('/api/profile', { token: buyer, method: 'PUT', body: { city: '', about: 'я'.repeat(301) } })).data.field, 'about');
    const ok = await call('/api/profile', { token: buyer, method: 'PUT', body: { city: 'astana', about: 'Продаю   свои вещи' } });
    assert.deepEqual(ok.data.profile, { about: 'Продаю свои вещи', city: 'astana' });
    const bobAd = await call('/api/listings', { token: buyer, method: 'POST', body: listing({ title: 'Стол для профиля', phone: '8 (777) 555-01-32' }), headers: { 'cf-connecting-ip': '198.51.100.81' } });
    const bid = bobAd.data.item?.id ?? bobAd.data.id;
    const page = (await call(`/api/listings/${bid}/seller`)).data;
    assert.equal(page.seller.about, 'Продаю свои вещи');
    assert.equal(page.seller.city, 'astana');
  });

  await test('чат: проверка сообщения нейросетью', async () => {
    const seller = await signUp('Продавец ИИ', { ip: '198.51.100.90' });
    const buyer = await signUp('Покупатель ИИ', { ip: '198.51.100.91' });
    const ad = await call('/api/listings', { token: seller, method: 'POST', body: listing({ title: 'Лыжи для проверки', phone: '8 (777) 555-01-41' }), headers: { 'cf-connecting-ip': '198.51.100.90' } });
    assert.equal(ad.status, 201, JSON.stringify(ad.data));
    const chatId = (await call(`/api/listings/${ad.data.id}/chat`, { token: buyer, method: 'POST', body: { text: 'Здравствуйте, ещё продаётся?' }, headers: { 'cf-connecting-ip': '198.51.100.91' } })).data.chat;
    const reply = await call(`/api/chats/${chatId}`, { token: seller, method: 'POST', body: { text: 'Да, продаётся, приезжайте' }, headers: { 'cf-connecting-ip': '198.51.100.90' } });
    const id = reply.data.message?.id ?? reply.data.id;
    assert.ok(id, JSON.stringify(reply.data));
    assert.equal((await call(`/api/chats/${chatId}/check`, { method: 'POST', body: { message: id } })).status, 401);
    // своё сообщение не проверяется
    assert.equal((await call(`/api/chats/${chatId}/check`, { token: seller, method: 'POST', body: { message: id }, headers: { 'cf-connecting-ip': '198.51.100.90' } })).status, 404);
    assert.equal((await call(`/api/chats/${chatId}/check`, { token: buyer, method: 'POST', body: { message: 'x' }, headers: { 'cf-connecting-ip': '198.51.100.91' } })).status, 400);
    // без нейросети в тестах ответ спокойный, а сообщение остаётся непроверенным
    const ok = await call(`/api/chats/${chatId}/check`, { token: buyer, method: 'POST', body: { message: id }, headers: { 'cf-connecting-ip': '198.51.100.91' } });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.risk, '');
    const open = (await call(`/api/chats/${chatId}`, { token: buyer, headers: { 'cf-connecting-ip': '198.51.100.91' } })).data;
    assert.ok(open.messages.every((m) => 'risk' in m));
  });

  await test('push: подписка, шифрование, выключатель, отзыв подписки', async () => {
    // устройство подписчика: свои ключи, как у браузера
    const device = createECDH('prime256v1');
    const uaPublic = device.generateKeys();
    const authSecret = randomBytes(16);
    const subscription = (name) => ({
      endpoint: `http://127.0.0.1:8797/${name}`,
      keys: { p256dh: b64url(uaPublic), auth: b64url(authSecret) },
    });
    const pub = (await call('/api/push/key')).data.key;
    assert.equal(Buffer.from(pub, 'base64url').length, 65);
    assert.equal((await call('/api/push/key')).data.key, pub, 'ключ не меняется');

    const owner = await signUp('Получатель');
    const writer = await signUp('Автор');
    assert.equal((await call('/api/push', { method: 'PUT', body: { subscription: subscription('x') } })).status, 401);
    for (const bad of [
      { endpoint: 'https://evil.example/push', keys: subscription('x').keys },
      { endpoint: 'http://127.0.0.1:9/push', keys: subscription('x').keys },
      { endpoint: subscription('x').endpoint, keys: { p256dh: 'AAAA', auth: b64url(authSecret) } },
      { endpoint: subscription('x').endpoint, keys: { p256dh: b64url(uaPublic), auth: 'AAAA' } },
    ]) {
      assert.equal((await call('/api/push', { token: owner, method: 'PUT', body: { subscription: bad } })).status, 400);
    }
    assert.equal((await call('/api/push', { token: key() })).status, 401);
    assert.equal((await call('/api/push', { token: owner })).data.on, true, 'по умолчанию включены');

    const item = await create(owner, { title: 'Стол письменный', phone: '77050000002', price: 20000 });
    const chat = (await call(`/api/listings/${item}/chat`, { token: writer, method: 'POST', body: { text: 'Добрый день' } })).data.chat;
    const write = (token, text) => call(`/api/chats/${chat}`, { token, method: 'POST', body: { text } });
    const waitFor = async (n) => {
      for (let i = 0; i < 40 && pushed.length < n; i++) await new Promise((r) => setTimeout(r, 100));
    };
    assert.equal(pushed.length, 0, 'без подписки уведомлять некуда');

    assert.equal((await call('/api/push', { token: owner, method: 'PUT', body: { subscription: subscription('owner') } })).status, 200);
    assert.equal((await write(writer, 'Ещё продаётся?')).status, 201);
    await waitFor(1);
    assert.equal(pushed.length, 1);
    const got = pushed[0];
    assert.equal(got.url, '/owner');
    assert.equal(got.headers['content-encoding'], 'aes128gcm');
    assert.equal(got.headers.ttl, '86400');

    // расшифровка так, как это делает браузер (RFC 8291)
    const body = got.body;
    const salt = body.subarray(0, 16);
    const idlen = body[20];
    const asPublic = body.subarray(21, 21 + idlen);
    const cipher = body.subarray(21 + idlen);
    assert.equal(idlen, 65);
    const ikm = Buffer.from(hkdfSync('sha256', device.computeSecret(asPublic), authSecret, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32));
    const cek = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: aes128gcm\0', 16));
    const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: nonce\0', 12));
    const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
    decipher.setAuthTag(cipher.subarray(-16));
    const plain = Buffer.concat([decipher.update(cipher.subarray(0, -16)), decipher.final()]);
    assert.equal(plain.at(-1), 2, 'последний байт — разделитель');
    const payload = JSON.parse(plain.subarray(0, -1).toString());
    assert.deepEqual(payload, { title: 'Стол письменный', body: 'Ещё продаётся?', url: `/chat/${chat}`, tag: `chat-${chat}` });

    // подпись VAPID проверяется открытым ключом сайта
    const [, jwt, k] = /^vapid t=([^,]+), k=(.+)$/.exec(got.headers.authorization);
    assert.equal(k, pub);
    const [h, c, sig] = jwt.split('.');
    const raw = Buffer.from(pub, 'base64url');
    const publicKey = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64url(raw.subarray(1, 33)), y: b64url(raw.subarray(33)) }, format: 'jwk' });
    assert.equal(verify('sha256', Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')), true);
    const claims = JSON.parse(Buffer.from(c, 'base64url'));
    assert.equal(claims.aud, 'http://127.0.0.1:8797');
    assert.ok(claims.exp > Date.now() / 1000);

    // автору собственного сообщения уведомление не приходит
    assert.equal(pushed.length, 1);
    // выключатель в профиле
    assert.equal((await call('/api/push/prefs', { token: owner, method: 'PUT', body: { on: 'нет' } })).status, 400);
    assert.equal((await call('/api/push/prefs', { token: owner, method: 'PUT', body: { on: false } })).data.on, false);
    assert.equal((await call('/api/push', { token: owner })).data.on, false);
    await write(writer, 'Тишина');
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(pushed.length, 1, 'выключенному ничего не отправляется');
    assert.equal((await call('/api/push/prefs', { token: owner, method: 'PUT', body: { on: true } })).data.on, true);
    await write(writer, 'Снова');
    await waitFor(2);
    assert.equal(pushed.length, 2);

    // подписка, которую браузер отозвал (410), удаляется
    pushStatus = 410;
    await write(writer, 'Ответьте');
    await waitFor(3);
    pushStatus = 201;
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(querySql('SELECT COUNT(*) AS n FROM push_subs')[0].n, 0);
    await write(writer, 'Ещё раз');
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(pushed.length, 3);

    // выход: устройство убирает свою подписку
    await call('/api/push', { token: owner, method: 'PUT', body: { subscription: subscription('again') } });
    assert.equal(querySql('SELECT COUNT(*) AS n FROM push_subs')[0].n, 1);
    assert.equal((await call('/api/push', { token: writer, method: 'DELETE', body: { endpoint: subscription('again').endpoint } })).status, 200);
    assert.equal(querySql('SELECT COUNT(*) AS n FROM push_subs')[0].n, 1, 'чужую подписку не удалить');
    await call('/api/push', { token: owner, method: 'DELETE', body: { endpoint: subscription('again').endpoint } });
    assert.equal(querySql('SELECT COUNT(*) AS n FROM push_subs')[0].n, 0);
  });

  await test('переход на https только для настоящих адресов', async () => {
    assert.equal(insecure(new URL('http://tapty.gdev.uk/api/me')), true);
    for (const ok of ['https://tapty.gdev.uk/', 'http://127.0.0.1:8787/', 'http://localhost/', 'http://[::1]:8787/']) {
      assert.equal(insecure(new URL(ok)), false, ok);
    }
  });

  await test('бот в Telegram: /status только владельцу', async () => {
    const hook = (text, { chat = 4242, secret = 'hook-secret' } = {}) =>
      call('/api/telegram', { method: 'POST', headers: { 'x-telegram-bot-api-secret-token': secret }, body: { message: { chat: { id: chat }, text } } });
    sent.length = 0;
    assert.equal((await hook('/status', { secret: 'wrong' })).status, 404);
    assert.equal((await call('/api/telegram', { method: 'POST', body: {} })).status, 404);
    assert.equal((await hook('/status', { chat: 777 })).status, 200);
    assert.equal(sent.length, 0, 'чужому чату бот не отвечает');
    assert.equal((await hook('/status@tapty_bot')).status, 200);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].chat_id, 4242);
    assert.match(sent[0].url, /^\/botbot-token\/sendPhoto$/);
    assert.match(sent[0].photo, /^https:\/\/quickchart\.io\/chart\?/);
    assert.equal(sent[0].parse_mode, 'HTML');
    assert.deepEqual(sent[0].reply_markup.inline_keyboard[0].map((b) => b.text), ['🛠 Админка', '🔄 Обновить']);
    assert.match(sent[0].caption, /Сайт:<\/b> 🟢 работает/);
    assert.match(sent[0].caption, /<pre>Раздел\s+всего\s+сег\.\s+нед\.\nПользователи\s+\d+\s+\+?\d+\s+\+?\d+\n/);
    assert.match(sent[0].caption, /\nОбъявления\s+\d+.*\nМагазины\s+\d+.*\nСообщения\s+–\s+\d+\s+\d+<\/pre>/);
    assert.match(sent[0].caption, /<pre>Раздел\s+шт\.\nЖдёт модератора\s+\d+\n/);
    // кнопка «Обновить»: чужому не отвечает, владельцу перерисовывает то же сообщение
    const press = (chat) =>
      call('/api/telegram', { method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'hook-secret' }, body: { callback_query: { id: 'q1', data: 'status', message: { message_id: 9, chat: { id: chat } } } } });
    sent.length = 0;
    await press(777);
    assert.equal(sent.length, 0);
    await press(4242);
    assert.deepEqual(sent.map((m) => m.url.split('/').pop()), ['editMessageMedia', 'answerCallbackQuery']);
    assert.equal(sent[0].message_id, 9);
    sent.length = 0;
    await hook('/status');
    assert.equal(sent.length, 1);
    await hook('что-то другое');
    assert.equal(sent.length, 1);
  });

  await test('общий предел запросов с одного адреса', async () => {
    const send = () => call('/api/config', { headers: { 'cf-connecting-ip': '192.0.2.40' } });
    const statuses = [];
    for (let i = 0; i < 13; i++) statuses.push(...(await Promise.all(Array.from({ length: 100 }, send))).map((r) => r.status));
    assert.equal(statuses[0], 200);
    assert.ok(statuses.includes(429), 'предел не сработал');
    assert.equal((await call('/api/config', { headers: { 'cf-connecting-ip': '192.0.2.41' } })).status, 200);
  });

  await test('коды совпадают с эталонными из RFC 6238', async () => {
    const secret = secretBytes('GEZD GNBV GY3T QOJQ GEZD GNBV GY3T QOJQ');
    assert.equal(new TextDecoder().decode(secret), '12345678901234567890');
    for (const [time, code] of [[59, '287082'], [1111111109, '081804'], [1234567890, '005924'], [2000000000, '279037']]) {
      assert.equal(await codeAt(secret, Math.floor(time / 30)), code);
    }
    assert.equal(secretBytes('короткий'), null);
  });

  await test('вход в модерацию по коду из приложения', async () => {
    const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
    await stop();
    await start({ ADMIN_KEY: 'секрет-админа', ADMIN_TOTP: secret });
    const headers = { ...adminHeaders, 'cf-connecting-ip': '192.0.2.50' };
    const open = (code, extra = headers) => call('/api/admin/session', { method: 'POST', body: { code }, headers: extra });
    const reports = (pass) => call('/api/admin/counts', { headers: { ...headers, ...(pass && { 'x-admin-pass': pass }) } });
    assert.equal((await reports()).data.error, 'code_required');
    const code = await codeAt(secretBytes(secret), Math.floor(Date.now() / 30000));
    // без ключа код бесполезен
    assert.equal((await open(code, { 'cf-connecting-ip': '192.0.2.51' })).data.error, 'forbidden');
    const wrong = String((Number(code) + 500000) % 1000000).padStart(6, '0');
    assert.equal((await open(wrong)).data.error, 'bad_totp');
    const { pass } = (await open(code)).data;
    assert.equal((await reports(pass)).status, 200);
    // один код — один вход
    assert.equal((await open(code)).data.error, 'bad_totp');
    // поддельный и просроченный пропуск не годятся
    assert.equal((await reports(`${pass.slice(0, -1)}${pass.endsWith('0') ? '1' : '0'}`)).data.error, 'code_required');
    const old = Math.floor(Date.now() / 1000) - 5;
    const signed = createHmac('sha256', `секрет-админа\n${secret}`).update(`admin-pass:${old}`).digest('hex');
    assert.equal((await reports(`${old}.${signed}`)).data.error, 'code_required');
    // пропуск без ключа не работает
    assert.equal((await call('/api/admin/counts', { headers: { 'x-admin-pass': pass, 'cf-connecting-ip': '192.0.2.52' } })).status, 403);
    // перебор кодов закрывается общим пределом на все адреса
    const burst = [];
    for (let i = 0; i < 32; i++) burst.push((await open(wrong, { ...adminHeaders, 'cf-connecting-ip': `192.0.2.${100 + i}` })).status);
    assert.equal(burst.at(-1), 429);
  });

  console.log(`\nвсе проверки пройдены: ${passed}`);
} finally {
  await stop();
  fakeTelegram.close();
  fakePush.close();
  rmSync(state, { recursive: true, force: true });
}

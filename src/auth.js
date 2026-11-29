// Аккаунты по логину и паролю.
// Пароль на сервер не приходит: браузер прогоняет его через PBKDF2 (долгий расчёт, на воркере
// он не уложился бы в лимит процессорного времени) и присылает ключ. В базе лежит только
// солёный хеш этого ключа.
import { LEGAL_VERSION } from '../public/js/catalog.js';
import { deletePhotoFiles } from './photos.js';
import { isBanned } from './bans.js';
import { verifyGoogleToken } from './google.js';
import { attempt, fail, json, limit, now, randomHex, readJson, safeEqual, sha256 } from './util.js';

const LOGIN = /^[a-z0-9_.]{3,24}$/;
const KEY = /^[a-f0-9]{64}$/;
// Вход забывается, если им столько не пользовались.
export const SESSION_DAYS = 90;
// Без букв O, I, L и U, чтобы код нельзя было переписать с ошибкой.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

const readCode = (s) => String(s ?? '').toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1').replace(/[^0-9A-Z]/g, '');

// Резервный код: 80 случайных бит. В базе только солёный хеш, увидеть код повторно нельзя.
async function newCode() {
  const code = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => ALPHABET[b & 31]).join('');
  const salt = randomHex(16);
  return { shown: code.match(/.{4}/g).join('-'), salt, hash: await sha256(salt + code) };
}

const cleanName = (value) => {
  const name = String(value ?? '').replace(/\s+/g, ' ').trim();
  return name.length < 2 || name.length > 40 ? fail(400, 'invalid', 'name') : name;
};

// Имя из профиля Google не проверяется так строго, как придуманное при регистрации: если оно
// совсем короткое или отсутствует, просто подставляется заглушка — отказывать в этом месте некому.
const looseName = (value) => {
  const name = String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
  return name.length >= 2 ? name : 'Пользователь';
};

async function saveCode(env, id) {
  const code = await newCode();
  await env.DB.prepare('UPDATE users SET rec_hash = ?, rec_salt = ? WHERE id = ?').bind(code.hash, code.salt, id).run();
  return code.shown;
}

async function passwordColumns(key) {
  const salt = randomHex(16);
  return [await sha256(salt + key), salt];
}

async function credentials(request) {
  const body = await readJson(request);
  const login = String(body.login ?? '').trim().toLowerCase();
  if (!LOGIN.test(login)) fail(400, 'invalid', 'login');
  if (!KEY.test(body.key)) fail(400, 'invalid', 'password');
  return { body, login, key: body.key };
}

// Новая сессия. Объявления, поданные с этого устройства без аккаунта, переезжают в аккаунт.
async function open(env, who, user, extra = {}) {
  const token = randomHex(32);
  const statements = [
    env.DB.prepare('INSERT INTO sessions (hash, user_id, created_at) VALUES (?, ?, ?)').bind(await sha256(token), user.id, now()),
  ];
  if (who.owner?.startsWith('d:')) {
    statements.push(
      env.DB.prepare('UPDATE listings SET owner = ? WHERE owner = ?').bind(user.id, who.owner),
      env.DB.prepare('UPDATE photos SET owner = ? WHERE owner = ?').bind(user.id, who.owner),
      // блокировка не должна сниматься регистрацией
      env.DB.prepare('INSERT OR IGNORE INTO bans (value, owner, until, created_at) SELECT ?1, ?1, until, ?2 FROM bans WHERE value = ?3')
        .bind(user.id, now(), who.owner)
    );
  }
  await env.DB.batch(statements);
  return json({ token, user: { name: user.name, login: user.login }, ...extra });
}

export async function register(request, env, who) {
  const { body, login, key } = await credentials(request);
  const name = cleanName(body.name);
  // Без согласия с действующей редакцией документов аккаунт не создаётся.
  if (body.consent !== LEGAL_VERSION) fail(400, 'consent');
  await limit(env, `register:${who.ip}`, 20, 86400);
  const id = `u:${randomHex(12)}`;
  const code = await newCode();
  const created = await env.DB.prepare(
    `INSERT OR IGNORE INTO users (id, name, created_at, login, pass_hash, pass_salt, rec_hash, rec_salt, consent_at, consent_version)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?3, ?9) RETURNING id`
  )
    .bind(id, name, now(), login, ...(await passwordColumns(key)), code.hash, code.salt, LEGAL_VERSION)
    .first();
  if (!created) fail(409, 'login_taken', 'login');
  return open(env, who, { id, name, login }, { code: code.shown });
}

export async function signIn(request, env, who) {
  const { login, key } = await credentials(request);
  await limit(env, `signin:${who.ip}`, 30, 900);
  await limit(env, `signin:${login}:${who.ip}`, 10, 900);
  // Подбор одного пароля со множества адресов: не больше 50 неудачных попыток в час на аккаунт.
  // Владелец в это время может восстановить доступ резервным кодом.
  const passed = await attempt(env, `signin-account:${login}`, 50, 3600);
  const user = await env.DB.prepare('SELECT id, name, login, pass_hash, pass_salt FROM users WHERE login = ?').bind(login).first();
  // Одинаковый ответ и для неизвестного логина, и для неверного пароля.
  const ok = await safeEqual(await sha256((user?.pass_salt || '') + key), user?.pass_hash || '');
  if (!user || !ok) fail(401, 'bad_credentials');
  await passed();
  return open(env, who, user);
}

// Забытый пароль: логин, резервный код и новый пароль. Код одноразовый — взамен выдаётся другой.
export async function recover(request, env, who) {
  const { body, login, key } = await credentials(request);
  await limit(env, `recover:${who.ip}`, 10, 900);
  await limit(env, `recover:${login}:${who.ip}`, 5, 900);
  const user = await env.DB.prepare('SELECT id, name, login, rec_hash, rec_salt FROM users WHERE login = ?').bind(login).first();
  const ok = await safeEqual(await sha256((user?.rec_salt || '') + readCode(body.code)), user?.rec_hash || '');
  if (!user || !ok) fail(401, 'bad_code');
  const code = await newCode();
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET pass_hash = ?, pass_salt = ?, rec_hash = ?, rec_salt = ? WHERE id = ?')
      .bind(...(await passwordColumns(key)), code.hash, code.salt, user.id),
    // тот, кто знал старый пароль, выходит из аккаунта
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id),
  ]);
  return open(env, who, user, { code: code.shown });
}

// Вход и регистрация через Google: токен из Google Identity Services подтверждает подлинность,
// пароль и резервный код такому аккаунту не нужны. login всё равно заводится — техническая
// случайная строка для мест, рассчитанных на то, что у каждого настоящего аккаунта он есть;
// человеку её не показывают.
export async function googleAuth(request, env, who) {
  if (!env.GOOGLE_CLIENT_ID) fail(404, 'not_found');
  const body = await readJson(request);
  await limit(env, `google:${who.ip}`, 30, 3600);
  const payload = await verifyGoogleToken(body.credential, env.GOOGLE_CLIENT_ID, env);
  if (!payload) fail(403, 'bad_google_token');
  const existing = await env.DB.prepare('SELECT id, name, login FROM users WHERE google_sub = ?').bind(payload.sub).first();
  if (existing) return open(env, who, existing);
  // первый вход этим аккаунтом Google: без согласия с документами аккаунт пока не создаём,
  // а просим подтвердить его — тем же токеном, он не одноразовый и ещё не истёк.
  if (body.consent !== LEGAL_VERSION) {
    return json({ needsConsent: true, name: looseName(payload.name || payload.email) });
  }
  const name = looseName(body.name || payload.name || payload.email);
  const id = `u:${randomHex(12)}`;
  const login = `g_${randomHex(12)}`;
  const t = now();
  const created = await env.DB.prepare(
    `INSERT OR IGNORE INTO users (id, name, created_at, login, google_sub, email, consent_at, consent_version)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?3, ?7) RETURNING id`
  )
    .bind(id, name, t, login, payload.sub, payload.email || '', LEGAL_VERSION)
    .first();
  if (!created) {
    // тем же Google-аккаунтом кто-то уже успел войти за это время
    const race = await env.DB.prepare('SELECT id, name, login FROM users WHERE google_sub = ?').bind(payload.sub).first();
    if (race) return open(env, who, race);
    fail(409, 'conflict');
  }
  return open(env, who, { id, name, login });
}

// Смена пароля и новый код требуют текущий пароль: одной открытой вкладки для этого мало.
async function confirmPassword(request, env, who) {
  if (!who.user) fail(401, 'login_required');
  const body = await readJson(request);
  if (!KEY.test(body.key)) fail(400, 'invalid', 'password');
  await limit(env, `password:${who.owner}`, 10, 900);
  const user = await env.DB.prepare('SELECT pass_hash, pass_salt FROM users WHERE id = ?').bind(who.owner).first();
  if (!(await safeEqual(await sha256(user.pass_salt + body.key), user.pass_hash))) fail(403, 'wrong_password', 'password');
  return body;
}

export async function changePassword(request, env, who) {
  const body = await confirmPassword(request, env, who);
  if (!KEY.test(body.newKey)) fail(400, 'invalid', 'newPassword');
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET pass_hash = ?, pass_salt = ? WHERE id = ?')
      .bind(...(await passwordColumns(body.newKey)), who.owner),
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND hash != ?').bind(who.owner, who.hash),
  ]);
  return json({ ok: true });
}

export async function replaceCode(request, env, who) {
  await confirmPassword(request, env, who);
  return json({ code: await saveCode(env, who.owner) });
}

// Всё, что принадлежит человеку: ?1 — номер аккаунта. Порядок важен — чаты и объявления
// удаляются после того, что на них ссылается. Записи о блокировке нарушителей остаются.
const MY_CHATS = 'SELECT id FROM chats WHERE buyer = ?1 OR seller = ?1';
const MY_ADS = 'SELECT id FROM listings WHERE owner = ?1';
const MY_PHOTOS = `owner = ?1 OR listing_id IN (${MY_ADS}) OR chat_id IN (${MY_CHATS})`;
const ERASE = [
  `DELETE FROM photos WHERE ${MY_PHOTOS}`,
  `DELETE FROM messages WHERE chat_id IN (${MY_CHATS})`,
  `DELETE FROM complaints WHERE reporter = ?1 OR chat_id IN (${MY_CHATS})`,
  'DELETE FROM chats WHERE buyer = ?1 OR seller = ?1',
  `DELETE FROM reports WHERE listing_id IN (${MY_ADS})`,
  `DELETE FROM favorites WHERE user_id = ?1 OR listing_id IN (${MY_ADS})`,
  'DELETE FROM listings WHERE owner = ?1',
  'DELETE FROM shops WHERE owner = ?1',
  'DELETE FROM reviews WHERE author = ?1 OR seller = ?1',
  'DELETE FROM blocks WHERE blocker = ?1 OR blocked = ?1',
  'DELETE FROM sessions WHERE user_id = ?1',
  'DELETE FROM users WHERE id = ?1',
];

export async function deleteAccount(request, env, who) {
  if (!who.user) fail(401, 'login_required');
  // у вошедшего через Google нет пароля — подтверждать удаление им нечем, хватает самой сессии
  const google = await env.DB.prepare('SELECT google_sub FROM users WHERE id = ?').bind(who.owner).first();
  if (!google?.google_sub) await confirmPassword(request, env, who);
  // Пока модератор не разобрался, переписку и объявление, на которые пожаловались, стереть кнопкой нельзя.
  // У заблокированного разбирательство уже закончено.
  const held = await env.DB.prepare(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM complaints WHERE target = ?1)
       OR (EXISTS (SELECT 1 FROM listings WHERE owner = ?1 AND status = 'hidden' AND held = '')
           AND NOT EXISTS (SELECT 1 FROM bans WHERE value = ?1))`
  )
    .bind(who.owner)
    .first();
  if (held) fail(409, 'under_review');
  await eraseAccount(env, who.owner);
  return json({ ok: true });
}

async function eraseAccount(env, id) {
  // Если фото лежат в R2, сначала убираются файлы: после записей в базе их уже не найти.
  if (env.PHOTOS) {
    const { results } = await env.DB.prepare(`SELECT id FROM photos WHERE ${MY_PHOTOS}`).bind(id).all();
    await deletePhotoFiles(env, results.map((r) => r.id));
  }
  await env.DB.batch(ERASE.map((sql) => env.DB.prepare(sql).bind(id)));
}

// ---------- действия модератора с аккаунтом (доступ проверяет воркер) ----------

// rename — другое имя; code — новый резервный код тому, кто потерял пароль; delete — стереть аккаунт.
export async function manageAccount(env, id, { action, name, login }) {
  const user = await env.DB.prepare('SELECT name, login FROM users WHERE id = ? AND login IS NOT NULL').bind(id).first();
  if (!user) fail(404, 'not_found');
  if (action === 'rename') {
    const next = cleanName(name);
    await env.DB.batch([
      env.DB.prepare('UPDATE users SET name = ? WHERE id = ?').bind(next, id),
      // в объявлениях имя меняется там, где стояло прежнее
      env.DB.prepare('UPDATE listings SET name = ? WHERE owner = ? AND name = ?').bind(next, id, user.name),
    ]);
    return json({ ok: true });
  }
  if (action === 'code') return json({ code: await saveCode(env, id) });
  // удаление не вернуть: модератор вводит логин, чтобы не стереть не того
  if (String(login ?? '').trim().toLowerCase() !== user.login) fail(400, 'invalid', 'login');
  await eraseAccount(env, id);
  return json({ ok: true });
}

export async function signOut(env, who) {
  if (who.user) await env.DB.prepare('DELETE FROM sessions WHERE hash = ?').bind(who.hash).run();
  return json({ ok: true });
}

// Для действий, которые доступны только с аккаунтом и не заблокированным.
export async function requireUser(env, who) {
  if (!who.user) fail(401, 'login_required');
  if (await isBanned(env, who.owner)) fail(403, 'banned');
  return who.user;
}

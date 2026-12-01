// Push-уведомления (Web Push, RFC 8030 / 8291 / 8292): ключи, подписки устройств и отправка.
import { fail, json, limit, now, readJson } from './util.js';
import { requireUser } from './auth.js';

// Подписки принимаются только от настоящих push-сервисов браузеров: по этому адресу воркер сам отправляет запрос.
const HOSTS = ['fcm.googleapis.com', 'push.services.mozilla.com', 'push.apple.com', 'notify.windows.com'];
const MAX_DEVICES = 10;
// Лимит подзапросов воркера на один запрос: за раз уведомляем не больше стольких устройств.
const MAX_SEND = 40;

const enc = new TextEncoder();
export const b64 = {
  to: (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
  from: (text) => Uint8Array.from(atob(String(text).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)),
};

function allowed(env, endpoint) {
  let u;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  if (env.PUSH_ALLOW && u.host === env.PUSH_ALLOW) return true; // только для проверок
  return u.protocol === 'https:' && !u.port && HOSTS.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
}

// ---------- ключи VAPID ----------

let cached = null;
async function vapid(env) {
  if (cached) return cached;
  let rows = await env.DB.prepare("SELECT key, value FROM meta WHERE key IN ('vapid_pub', 'vapid_jwk')").all();
  if (rows.results.length < 2) {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const pub = b64.to(await crypto.subtle.exportKey('raw', pair.publicKey));
    const jwk = JSON.stringify(await crypto.subtle.exportKey('jwk', pair.privateKey));
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('vapid_pub', ?)").bind(pub),
      env.DB.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('vapid_jwk', ?)").bind(jwk),
    ]);
    rows = await env.DB.prepare("SELECT key, value FROM meta WHERE key IN ('vapid_pub', 'vapid_jwk')").all();
  }
  const get = (k) => rows.results.find((r) => r.key === k).value;
  const key = await crypto.subtle.importKey('jwk', JSON.parse(get('vapid_jwk')), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  return (cached = { pub: get('vapid_pub'), key });
}

async function jwt(env, audience) {
  const { key } = await vapid(env);
  const part = (o) => b64.to(enc.encode(JSON.stringify(o)));
  const data = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: audience, exp: now() + 12 * 3600, sub: 'https://tapty.gdev.uk' })}`;
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(data));
  return `${data}.${b64.to(sig)}`;
}

// ---------- шифрование aes128gcm (RFC 8291) ----------

async function hkdf(salt, ikm, info, bytes) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bytes * 8));
}
const cat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) (out.set(p, at), (at += p.length));
  return out;
};

export async function encrypt(sub, text) {
  const uaPublic = b64.from(sub.p256dh);
  const authSecret = b64.from(sub.auth);
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const peer = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, pair.privateKey, 256));
  const prk = await hkdf(authSecret, shared, cat(enc.encode('WebPush: info\0'), uaPublic, asPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await crypto.subtle.importKey('raw', await hkdf(salt, prk, enc.encode('Content-Encoding: aes128gcm\0'), 16), 'AES-GCM', false, ['encrypt']);
  const nonce = await hkdf(salt, prk, enc.encode('Content-Encoding: nonce\0'), 12);
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, cek, cat(enc.encode(text), new Uint8Array([2]))));
  return cat(salt, new Uint8Array([0, 0, 0x10, 0]), new Uint8Array([asPublic.length]), asPublic, body);
}

// ---------- отправка ----------

async function deliver(env, sub, payload) {
  const { pub } = await vapid(env);
  const audience = new URL(sub.endpoint).origin;
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      'content-encoding': 'aes128gcm',
      'content-type': 'application/octet-stream',
      ttl: '86400',
      urgency: 'normal',
      authorization: `vapid t=${await jwt(env, audience)}, k=${pub}`,
    },
    body: await encrypt(sub, JSON.stringify(payload)),
  });
  // подписка больше не действует: устройство её отозвало
  if (res.status === 404 || res.status === 410) await env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(sub.endpoint).run();
  return res.ok;
}

// Уведомление всем устройствам пользователя, если он их не выключил. Ошибки доставки не мешают запросу.
export async function notifyUsers(env, owners, payload) {
  const ids = [...new Set(owners)].filter((o) => o?.startsWith('u:'));
  if (!ids.length) return;
  const marks = ids.map(() => '?').join(',');
  const { results } = await env.DB.prepare(
    `SELECT endpoint, p256dh, auth FROM push_subs WHERE owner IN (${marks}) AND owner NOT IN (SELECT user_id FROM push_off)
     ORDER BY created_at DESC LIMIT ${MAX_SEND}`
  )
    .bind(...ids)
    .all();
  await Promise.allSettled(results.map((s) => deliver(env, s, payload)));
}

// Отправка идёт в фоне: воркер дожидается её после ответа (см. drain в worker.js).
const pending = [];
export function queue(env, owners, payload) {
  pending.push(notifyUsers(env, owners, payload).catch((e) => console.error('push', e.message)));
}
export const drain = () => Promise.allSettled(pending.splice(0));

const short = (text, n = 120) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

// Новое сообщение в чате: уведомление получает вторая сторона.
export function chatMessage(env, chat, from, message) {
  const to = chat.buyer === from ? chat.seller : chat.buyer;
  const body = message.photo ? '📷 Фото' : short(message.text || '');
  queue(env, [to], { title: chat.title, body, url: `/chats/${chat.id}`, tag: `chat-${chat.id}` });
}

// Новое объявление магазина: уведомление получают его подписчики.
export async function newAd(env, listing) {
  const shop = await env.DB.prepare("SELECT id, name FROM shops WHERE owner = ? AND status = 'approved'").bind(listing.owner).first();
  if (!shop) return;
  const { results } = await env.DB.prepare('SELECT user_id FROM shop_follows WHERE shop_id = ? LIMIT 200').bind(shop.id).all();
  queue(env, results.map((r) => r.user_id), { title: shop.name, body: short(listing.title), url: `/item/${listing.id}`, tag: `ad-${listing.id}` });
}

// Решение модератора по объявлению.
export function moderation(env, listing, shown, reason = '') {
  queue(env, [listing.owner], {
    title: shown ? 'Объявление опубликовано' : 'Объявление скрыто',
    body: shown ? short(listing.title) : short(`${listing.title}: ${reason}`),
    url: `/item/${listing.id}`,
    tag: `mod-${listing.id}`,
  });
}

// ---------- API ----------

export async function publicKey(env) {
  return json({ key: (await vapid(env)).pub });
}

export async function state(env, who) {
  if (!who.user) fail(401, 'login_required');
  const off = await env.DB.prepare('SELECT 1 FROM push_off WHERE user_id = ?').bind(who.owner).first();
  return json({ on: !off });
}

export async function subscribe(request, env, who) {
  const body = await readJson(request);
  await requireUser(env, who);
  await limit(env, `push:${who.owner}`, 30, 3600);
  const { endpoint, keys } = body.subscription ?? {};
  if (typeof endpoint !== 'string' || endpoint.length > 600 || !allowed(env, endpoint)) fail(400, 'invalid', 'endpoint');
  let ok = false;
  try {
    ok = b64.from(keys?.p256dh).length === 65 && b64.from(keys?.auth).length === 16;
  } catch {}
  if (!ok) fail(400, 'invalid', 'keys');
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO push_subs (endpoint, owner, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (endpoint) DO UPDATE SET owner = excluded.owner, p256dh = excluded.p256dh, auth = excluded.auth, created_at = excluded.created_at`
    ).bind(endpoint, who.owner, keys.p256dh, keys.auth, now()),
    // не больше десяти устройств на человека: старые отпадают
    env.DB.prepare(
      `DELETE FROM push_subs WHERE owner = ?1 AND endpoint NOT IN
         (SELECT endpoint FROM push_subs WHERE owner = ?1 ORDER BY created_at DESC LIMIT ${MAX_DEVICES})`
    ).bind(who.owner),
    // включив уведомления на устройстве, человек включает их и в профиле
    env.DB.prepare('DELETE FROM push_off WHERE user_id = ?').bind(who.owner),
  ]);
  return json({ on: true });
}

export async function unsubscribe(request, env, who) {
  const { endpoint } = await readJson(request);
  if (typeof endpoint === 'string' && who.user) {
    await env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ? AND owner = ?').bind(endpoint, who.owner).run();
  }
  return json({ ok: true });
}

// Выключатель в профиле: действует на все устройства.
export async function setOn(request, env, who) {
  const { on } = await readJson(request);
  if (typeof on !== 'boolean') fail(400, 'invalid', 'on');
  await requireUser(env, who);
  await env.DB.prepare(on ? 'DELETE FROM push_off WHERE user_id = ?' : 'INSERT OR IGNORE INTO push_off (user_id) VALUES (?)').bind(who.owner).run();
  return json({ on });
}

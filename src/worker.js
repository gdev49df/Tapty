import { ensureSchema } from './schema.js';
import { DAY, HttpError, fail, insecure, json, network, now, randomHex, sha256 } from './util.js';
import { openAdmin, requireAdmin } from './admin.js';
import * as listings from './listings.js';
import { servePhoto, uploadPhoto } from './photos.js';
import { SESSION_DAYS, changePassword, deleteAccount, googleAuth, recover, register, replaceCode, requireUser, signIn, signOut } from './auth.js';
import * as chat from './chat.js';
import * as reviews from './reviews.js';
import * as favorites from './favorites.js';
import * as profile from './profile.js';
import * as follows from './follows.js';
import * as push from './push.js';
import * as shops from './shops.js';
import * as panel from './panel.js';
import { getSettings, isDown, publicConfig, saveSettings, siteSettings } from './site.js';
import { liftExpired, liftSometimes } from './bans.js';
import { draftFromPhoto } from './ai.js';
import { assist } from './assistant.js';
import { CITIES } from '../public/js/catalog.js';
import { render, shell } from './pages.js';
import * as seo from './seo.js';
import { notify, telegramHook } from './telegram.js';

let salt = null;
async function ipHash(request, env) {
  if (!salt) {
    await env.DB.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('salt', ?)").bind(randomHex(24)).run();
    salt = (await env.DB.prepare("SELECT value FROM meta WHERE key = 'salt'").first()).value;
  }
  return 'ip:' + (await sha256(salt + network(request.headers.get('cf-connecting-ip') || 'local'))).slice(0, 32);
}

// Кто делает запрос: вошедший пользователь или ключ устройства из браузера.
async function identify(request, env, ctx) {
  const token = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get('authorization') || '')?.[1];
  const ip = await ipHash(request, env);
  // Общий предел запросов с адреса. Запас большой: за одним адресом мобильного оператора много людей.
  if (env.API_LIMIT && !(await env.API_LIMIT.limit({ key: ip })).success) fail(429, 'rate_limit');
  if (!token) return { ip, owner: null, user: null };
  const hash = await sha256(token);
  const t = now();
  const user = await env.DB.prepare(
    `SELECT u.id, u.name, u.login, u.email, u.consent_version AS consent, u.rec_hash IS NOT NULL AS recovery,
       u.google_sub IS NOT NULL AS google, s.created_at AS seen
     FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.hash = ? AND s.created_at > ? AND u.login IS NOT NULL`
  )
    .bind(hash, t - SESSION_DAYS * DAY)
    .first();
  // created_at сессии — когда ею пользовались в последний раз, с точностью до суток.
  if (user && user.seen < t - DAY) {
    ctx.waitUntil(env.DB.prepare('UPDATE sessions SET created_at = ? WHERE hash = ?').bind(t, hash).run());
  }
  return { ip, hash, user, owner: user ? user.id : `d:${hash}` };
}

async function api(request, env, ctx, url) {
  const method = request.method;
  const path = url.pathname.slice(4);
  // Изменения принимаются только со страниц самого сайта.
  const origin = request.headers.get('origin');
  if (method !== 'GET' && method !== 'HEAD' && origin && origin !== url.origin) fail(403, 'foreign_origin');
  const who = await identify(request, env, ctx);
  let m;

  if (method === 'GET' && path === '/config') return publicConfig(env);
  // Запросы от бота владельца в Telegram: работают и во время технических работ.
  if (method === 'POST' && path === '/telegram') return telegramHook(request, env);
  // Во время технических работ отвечают только настройки и админка.
  if (!path.startsWith('/admin/') && isDown(await siteSettings(env))) fail(503, 'maintenance');
  await liftSometimes(env);
  if (method === 'GET' && path === '/me') {
    const { user } = who;
    return json({
      user: user
        ? {
            name: user.name,
            login: user.google ? '' : user.login,
            google: Boolean(user.google),
            email: user.google ? user.email || '' : '',
            recovery: Boolean(user.recovery),
          }
        : null,
    });
  }
  if (method === 'POST' && path === '/auth/register') return register(request, env, who);
  if (method === 'POST' && path === '/auth/google') return googleAuth(request, env, who);
  if (method === 'POST' && path === '/auth/login') return signIn(request, env, who);
  if (method === 'POST' && path === '/auth/logout') return signOut(env, who);
  if (method === 'POST' && path === '/auth/recover') return recover(request, env, who);
  if (method === 'POST' && path === '/auth/password') return changePassword(request, env, who);
  if (method === 'POST' && path === '/auth/code') return replaceCode(request, env, who);
  if (method === 'POST' && path === '/auth/delete') return deleteAccount(request, env, who);
  if (method === 'GET' && path === '/price-hint') return listings.priceHint(env, url, who);

  if (path === '/favorites') {
    if (method === 'GET') return favorites.listFavorites(env, who);
    if (method === 'POST') return favorites.importFavorites(request, env, who);
  }
  if ((m = /^\/favorites\/(\d{1,12})$/.exec(path)) && (method === 'PUT' || method === 'DELETE')) {
    return favorites.setFavorite(env, Number(m[1]), method === 'PUT', who);
  }

  if (method === 'GET' && path === '/chats') return chat.listChats(env, who);
  if (method === 'GET' && path === '/chats/unread') return chat.unread(env, who);
  if ((m = /^\/chats\/(\d{1,12})(\/review)?$/.exec(path))) {
    const id = Number(m[1]);
    if (m[2]) {
      if (method === 'POST') return reviews.saveReview(request, env, { chat: id }, who);
      if (method === 'DELETE') return reviews.deleteReview(env, { chat: id }, who);
    } else {
      if (method === 'GET') return chat.getChat(env, url, id, who);
      if (method === 'POST') return chat.sendMessage(request, env, id, who);
      if (method === 'DELETE') return chat.deleteChat(env, id, who);
    }
  }
  if (method === 'POST' && (m = /^\/chats\/(\d{1,12})\/offers\/(\d{1,12})$/.exec(path))) {
    return chat.answerOffer(request, env, Number(m[1]), Number(m[2]), who);
  }
  if ((m = /^\/chats\/(\d{1,12})\/(photo|block|complaint|pin|check)$/.exec(path))) {
    const id = Number(m[1]);
    if (m[2] === 'check' && method === 'POST') return chat.checkMessage(request, env, id, who);
    if (m[2] === 'photo' && method === 'POST') return chat.sendPhoto(request, env, id, who);
    if (m[2] === 'complaint' && method === 'POST') {
      const res = await chat.complain(request, env, id, who);
      ctx.waitUntil(notify(env, '🚩 <b>Жалоба в чате</b>', url.origin));
      return res;
    }
    if (m[2] === 'block' && (method === 'POST' || method === 'DELETE')) return chat.setBlock(env, id, method === 'POST', who);
    if (m[2] === 'pin' && (method === 'POST' || method === 'DELETE')) return chat.setPin(env, id, method === 'POST', who);
  }
  if (method === 'GET' && (m = /^\/chats\/(\d{1,12})\/photos\/([a-f0-9]{24})(\/t)?$/.exec(path))) {
    return chat.chatPhoto(env, Number(m[1]), m[2], m[3] ? 'thumb' : 'full', who);
  }

  if (method === 'POST' && path === '/ai/draft') return draftFromPhoto(request, env, url, who);
  if (method === 'POST' && path === '/ai/search') return assist(request, env, who);

  if (path === '/listings') {
    if (method === 'GET') return listings.listListings(env, url);
    if (method === 'POST') return listings.createListing(request, env, ctx, who);
  }
  if ((m = /^\/listings\/(\d{1,12})(\/contact|\/report|\/status|\/seller|\/chat|\/review)?$/.exec(path))) {
    const id = Number(m[1]);
    if (!m[2]) {
      if (method === 'GET') return listings.getListing(env, ctx, id, who);
      if (method === 'PUT') return listings.updateListing(request, env, id, who);
      if (method === 'DELETE') return listings.deleteListing(env, id, who);
    }
    if (method === 'GET' && m[2] === '/seller') return listings.sellerPage(env, id, who);
    if (method === 'POST' && m[2] === '/chat') return chat.startChat(request, env, id, who);
    if (method === 'POST' && m[2] === '/review') return reviews.saveReview(request, env, { listing: id }, who);
    if (method === 'DELETE' && m[2] === '/review') return reviews.deleteReview(env, { listing: id }, who);
    if (method === 'POST' && m[2] === '/contact') return listings.getContact(env, id, who);
    if (method === 'POST' && m[2] === '/report') {
      const res = await listings.reportListing(request, env, id, who);
      ctx.waitUntil(notify(env, `🚩 <b>Жалоба на объявление</b> №${id}`, url.origin));
      return res;
    }
    if (method === 'POST' && m[2] === '/status') return listings.setStatus(request, env, id, who);
  }
  if (path === '/shop') {
    if (method === 'GET') return shops.getMyShop(env, who);
    if (method === 'PUT') {
      const res = await shops.saveShop(request, env, who);
      if (res.status === 201) ctx.waitUntil(notify(env, '🏪 <b>Новый магазин</b> ждёт проверки', url.origin));
      return res;
    }
    if (method === 'DELETE') return shops.deleteShop(env, who);
  }
  if (method === 'GET' && path === '/push/key') return push.publicKey(env);
  if (path === '/push') {
    if (method === 'GET') return push.state(env, who);
    if (method === 'PUT') return push.subscribe(request, env, who);
    if (method === 'DELETE') return push.unsubscribe(request, env, who);
  }
  if (method === 'PUT' && path === '/push/prefs') return push.setOn(request, env, who);
  if (method === 'GET' && path === '/follows') return follows.listFollows(env, who);
  if ((method === 'PUT' || method === 'DELETE') && (m = /^\/shops\/(\d{1,12})\/follow$/.exec(path))) {
    return follows.setFollow(env, Number(m[1]), method === 'PUT', who);
  }
  if (method === 'GET' && (m = /^\/shops\/([^/]{1,100})$/.exec(path))) return shops.shopPage(env, decode(m[1]), who);
  if (method === 'POST' && (m = /^\/shops\/(\d{1,12})\/contact$/.exec(path))) return shops.shopContact(env, Number(m[1]), who);
  if (method === 'GET' && path === '/mine') return listings.listMine(env, who);
  if (path === '/profile') {
    if (method === 'GET') return profile.getProfile(env, who);
    if (method === 'PUT') return profile.putProfile(request, env, who);
  }
  if (method === 'GET' && path === '/stats') return listings.statsMine(env, who, url);
  if (method === 'GET' && (m = /^\/mine\/(\d{1,12})$/.exec(path))) return listings.getMine(env, Number(m[1]), who);
  if (method === 'POST' && path === '/photos') {
    await requireUser(env, who);
    return uploadPhoto(request, env, who);
  }

  if (path.startsWith('/admin/')) {
    if (method === 'POST' && path === '/admin/session') return openAdmin(request, env, who);
    await requireAdmin(request, env, who);
    // всё, что показывает админка, должно учитывать уже вышедшие сроки блокировок
    await liftExpired(env);
    if (method === 'GET' && path === '/admin/counts') return panel.counts(env);
    if (method === 'GET' && path === '/admin/stats') return panel.stats(env);
    if (method === 'GET' && path === '/admin/queue') return panel.queue(env);
    if (path === '/admin/listings') {
      if (method === 'GET') return panel.listingList(env, url);
      if (method === 'POST') return panel.listingAction(request, env);
    }
    if (method === 'GET' && (m = /^\/admin\/listings\/(\d{1,12})$/.exec(path))) return panel.listingDetail(env, Number(m[1]));
    if (method === 'GET' && path === '/admin/users') return panel.userList(env, url);
    // номер аккаунта (u:… или d:…) либо заблокированный телефон
    if ((m = /^\/admin\/users\/([ud]:[a-f0-9]{24,64}|\d{11})$/.exec(path))) {
      if (method === 'GET') return panel.userDetail(env, m[1]);
      if (method === 'POST') return panel.userAction(request, env, m[1]);
    }
    if (method === 'GET' && (m = /^\/admin\/chat-photos\/([a-f0-9]{24})$/.exec(path))) return chat.adminChatPhoto(env, m[1]);
    if (method === 'DELETE' && (m = /^\/admin\/complaints\/(\d{1,12})$/.exec(path))) return chat.adminComplaint(env, Number(m[1]));
    if (method === 'GET' && path === '/admin/shops') return shops.adminShops(env);
    if ((m = /^\/admin\/shops\/(\d{1,12})$/.exec(path))) {
      if (method === 'GET') return shops.adminShopPreview(env, Number(m[1]));
      if (method === 'POST') return shops.adminShop(request, env, Number(m[1]));
    }
    if (method === 'GET' && path === '/admin/reviews') return reviews.adminReviews(env);
    if (method === 'DELETE' && (m = /^\/admin\/reviews\/(\d{1,12})$/.exec(path))) {
      return reviews.adminDeleteReview(env, Number(m[1]));
    }
    if (path === '/admin/settings') {
      if (method === 'GET') return getSettings(env);
      if (method === 'PUT') return saveSettings(request, env);
    }
  }
  fail(404, 'not_found');
}

function decode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return fail(400, 'invalid');
  }
}

// Ссылка на магазин в мессенджере: логотип, название, город и начало описания.
async function shopLink(request, env, url, key) {
  const page = await shell(env, url);
  let row;
  try {
    row = await shops.findOpen(env, key);
  } catch (e) {
    if (e instanceof HttpError) return page;
    throw e;
  }
  const city = CITIES.find((c) => c.id === row.city)?.ru || '';
  const about = row.about.replace(/\s+/g, ' ').trim();
  const canonical = `${url.origin}/store/${encodeURIComponent(shops.slugOf(row.name))}`;
  return render(page, {
    title: `${row.name} — магазин на tapty.`,
    description: [city, about.length > 120 ? `${about.slice(0, 120)}…` : about].filter(Boolean).join(' · '),
    url: canonical,
    canonical,
    image: row.logo ? `${url.origin}/p/${row.logo}` : `${url.origin}/icons/logo-share.png`,
  });
}

// Ссылка на товар в мессенджере должна показывать фото, название, цену и город.
async function itemPage(request, env, url, id) {
  const page = await shell(env, url);
  const row = await env.DB.prepare(
    "SELECT title, description, price, price_type, unit, city, photos FROM listings WHERE id = ? AND status = 'active'"
  )
    .bind(id)
    .first();
  if (!row) return page;
  const per = { hour: ' в час', day: ' в день', m2: ' за м²', month: ' в месяц', shift: ' за смену' }[row.unit] || '';
  const price =
    row.price_type === 'free'
      ? 'Даром'
      : row.price_type === 'negotiable'
        ? 'Цена договорная'
        : row.price
          ? `${row.price.toLocaleString('ru-RU')} ₸${per}`
          : 'Обмен';
  const city = CITIES.find((c) => c.id === row.city)?.ru || '';
  const photo = JSON.parse(row.photos)[0];
  const text = row.description.replace(/\s+/g, ' ').trim();
  return render(page, {
    title: `${row.title} — ${price} | tapty.`,
    description: [city, text.length > 110 ? `${text.slice(0, 110)}…` : text || 'Объявление на tapty.'].filter(Boolean).join(' · '),
    url: `${url.origin}/item/${id}`,
    canonical: `${url.origin}/item/${id}`,
    image: photo ? `${url.origin}/p/${photo}` : `${url.origin}/icons/logo-share.png`,
  });
}

// Отказы, по которым видно подбор или чужие попытки: они попадают в журнал воркера.
const WATCHED = new Set(['bad_credentials', 'bad_code', 'wrong_password', 'forbidden', 'foreign_origin', 'bad_totp', 'rate_limit', 'banned']);

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    // по незашифрованному соединению сайт не отвечает, а отправляет на https
    if (insecure(url)) return Response.redirect(`https://${url.host}${path}${url.search}`, 308);
    try {
      let m;
      if (path.startsWith('/api/')) {
        await ensureSchema(env);
        const res = await api(request, env, ctx, url);
        ctx.waitUntil(push.drain());
        return res;
      }
      if (request.method === 'GET' && (m = /^\/p\/([a-f0-9]{24})(\/t)?$/.exec(path))) {
        await ensureSchema(env);
        return await servePhoto(request, env, ctx, m[1], m[2] ? 'thumb' : 'full');
      }
      if (request.method === 'GET' && (m = /^\/item\/(\d{1,12})$/.exec(path))) {
        await ensureSchema(env);
        return await itemPage(request, env, url, Number(m[1]));
      }
      if (request.method === 'GET' && path === '/sitemap.xml') {
        await ensureSchema(env);
        return await seo.sitemap(env, url);
      }
      if (request.method === 'GET' && (m = seo.parse(path))) {
        await ensureSchema(env);
        return await seo.seoPage(env, url, m);
      }
      if (request.method === 'GET' && (m = /^\/(?:store|shop)\/([^/]{1,100})\/?$/.exec(path))) {
        await ensureSchema(env);
        return await shopLink(request, env, url, decode(m[1]));
      }
      return env.ASSETS.fetch(request);
    } catch (e) {
      if (e instanceof HttpError) {
        // без логинов, паролей и ключей: только что произошло и на каком адресе
        if (WATCHED.has(e.code)) {
          console.warn(JSON.stringify({ security: e.code, method: request.method, path, ray: request.headers.get('cf-ray') }));
        }
        return json({ error: e.code, field: e.field }, e.status);
      }
      console.error(e.stack || e.message);
      return json({ error: 'server' }, 500);
    }
  },
};

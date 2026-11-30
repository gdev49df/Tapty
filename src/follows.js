// Подписки на магазины: вход обязателен, сверх лимита новые подписки не принимаются.
import { fail, json, limit, now } from './util.js';
import { followedAds } from './listings.js';

const MAX = 100;

function signedIn(who) {
  if (!who.user) fail(401, 'login_required');
}

export async function listFollows(env, who) {
  signedIn(who);
  const [items, shops] = await Promise.all([
    followedAds(env, who.owner),
    env.DB.prepare(
      `SELECT s.id, s.name FROM shop_follows f JOIN shops s ON s.id = f.shop_id
       WHERE f.user_id = ? AND s.status = 'approved' ORDER BY f.created_at DESC`
    )
      .bind(who.owner)
      .all(),
  ]);
  return json({ items, next: null, shops: shops.results });
}

export async function isFollowing(env, id, who) {
  if (!who.user) return false;
  return Boolean(await env.DB.prepare('SELECT 1 FROM shop_follows WHERE user_id = ? AND shop_id = ?').bind(who.owner, id).first());
}

export async function setFollow(env, id, on, who) {
  signedIn(who);
  await limit(env, `follow:${who.owner}`, 300, 3600);
  if (on) {
    const shop = await env.DB.prepare("SELECT owner FROM shops WHERE id = ? AND status = 'approved'").bind(id).first();
    if (!shop) fail(404, 'not_found');
    if (shop.owner === who.owner) fail(400, 'invalid', 'follow');
    const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM shop_follows WHERE user_id = ?').bind(who.owner).first();
    if (n >= MAX) fail(400, 'invalid', 'follow');
    await env.DB.prepare('INSERT OR IGNORE INTO shop_follows (user_id, shop_id, created_at) VALUES (?, ?, ?)').bind(who.owner, id, now()).run();
  } else {
    await env.DB.prepare('DELETE FROM shop_follows WHERE user_id = ? AND shop_id = ?').bind(who.owner, id).run();
  }
  return json({ following: on });
}

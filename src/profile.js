// Частный профиль продавца: город и пара слов о себе. Без заявки и модератора; стоп-слова не пропускают.
import { CITIES, LIMITS } from '../public/js/catalog.js';
import { fail, json, limit, normalizeText, readJson } from './util.js';
import { requireUser } from './auth.js';
import { matcher, stopWords } from './site.js';

export const profileOf = (env, owner) =>
  env.DB.prepare("SELECT COALESCE(about, '') AS about, COALESCE(city, '') AS city FROM users WHERE id = ?").bind(owner).first();

export async function getProfile(env, who) {
  await requireUser(env, who);
  return json({ profile: await profileOf(env, who.owner) });
}

export async function putProfile(request, env, who) {
  await requireUser(env, who);
  await limit(env, `profile:${who.owner}`, 30, 3600);
  const body = await readJson(request);
  const about = String(body.about ?? '').replace(/\s+/g, ' ').trim();
  if (about.length > LIMITS.profileAboutMax) fail(400, 'invalid', 'about');
  const city = body.city === '' ? '' : CITIES.some((c) => c.id === body.city) ? body.city : fail(400, 'invalid', 'city');
  if (about && matcher(await stopWords(env))({ search: normalizeText(about) }).length) fail(400, 'invalid', 'about');
  await env.DB.prepare('UPDATE users SET about = ?, city = ? WHERE id = ?').bind(about, city, who.owner).run();
  return json({ profile: { about, city } });
}

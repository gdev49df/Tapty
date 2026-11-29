// Проверка токена «Войти через Google» (Google Identity Services): подпись сверяется с ключами
// Google, без обращения к их отладочному tokeninfo — так советует сама документация для продакшена.
const JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);

function b64urlToBytes(s) {
  const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  return Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad), (c) => c.charCodeAt(0));
}
const b64urlToJson = (s) => JSON.parse(new TextDecoder().decode(b64urlToBytes(s)));

// Ключи живут в памяти воркера часами — Google меняет их редко, а дёргать их на каждый вход незачем.
let keys = null;
let keysAt = 0;
async function jwks(env) {
  if (keys && Date.now() - keysAt < 6 * 3600_000) return keys;
  // в локальных проверках вместо настоящего Google отвечает test/mock-jwks.js
  const res = await (env.GOOGLE_JWKS ? env.GOOGLE_JWKS.fetch('https://jwks.internal/certs') : fetch(JWKS_URL));
  if (!res.ok) throw new Error('не удалось получить ключи Google');
  keys = (await res.json()).keys;
  keysAt = Date.now();
  return keys;
}

// Возвращает содержимое токена, если подпись и поля верны, иначе null — вызывающий код сам решает,
// как на это ответить (неверный или просроченный токен — не повод падать с 500).
export async function verifyGoogleToken(token, clientId, env) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const [headerPart, payloadPart, sigPart] = parts;
  let header, payload;
  try {
    header = b64urlToJson(headerPart);
    payload = b64urlToJson(payloadPart);
  } catch {
    return null;
  }
  if (header.alg !== 'RS256' || !payload.sub) return null;
  if (payload.aud !== clientId || !ISSUERS.has(payload.iss)) return null;
  if (!payload.exp || payload.exp <= Date.now() / 1000) return null;
  const jwk = (await jwks(env)).find((k) => k.kid === header.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    b64urlToBytes(sigPart),
    new TextEncoder().encode(`${headerPart}.${payloadPart}`)
  );
  return ok ? payload : null;
}

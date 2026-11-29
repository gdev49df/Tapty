// Поддельный набор ключей Google для локальных проверок входа через Google: отдаёт тот же
// публичный ключ, которым api.test.mjs подписывает тестовые токены.
import { jwk } from './google-key.js';

export default {
  fetch: () => new Response(JSON.stringify({ keys: [jwk] }), { headers: { 'content-type': 'application/json' } }),
};

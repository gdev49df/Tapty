// Бот в Telegram для владельца: команда /status присылает сводку по сайту.
// Включается тремя секретами воркера: TELEGRAM_BOT_TOKEN (токен бота), TELEGRAM_CHAT_ID (чат владельца,
// остальным бот не отвечает) и TELEGRAM_WEBHOOK_SECRET (любая длинная случайная строка: по ней воркер
// убеждается, что запрос пришёл от Telegram).
import { isDown, siteSettings } from './site.js';
import { counts, stats } from './panel.js';
import { json, safeEqual } from './util.js';

// TELEGRAM_API нужен только тестам: они подставляют свой адрес вместо настоящего Telegram.
const api = (env, method, body) =>
  fetch(`${env.TELEGRAM_API || 'https://api.telegram.org'}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ parse_mode: 'HTML', ...body }),
  }).catch(() => null); // не дошло до Telegram — ответить всё равно нечем

const send = (env, chat, text) => api(env, 'sendMessage', { chat_id: chat, text, disable_web_page_preview: true });

// Сводка с картинкой-шапкой; если Telegram не смог взять картинку, шлём тот же текст без неё.
async function sendCard(env, chat, caption, origin) {
  const r = await api(env, 'sendPhoto', { chat_id: chat, photo: `${origin}/img/bot-status.png`, caption });
  if (!r?.ok) await send(env, chat, caption);
}

const plus = (n) => (n ? `+${n}` : '0');
const num = (n) => Number(n || 0).toLocaleString('ru-RU').replace(/\s/g, '\u00A0');
const astana = () =>
  new Intl.DateTimeFormat('ru-RU', { timeZone: 'Asia/Almaty', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }).format(new Date());

export async function statusText(env) {
  const [site, waiting, { totals, today, week }] = await Promise.all([
    siteSettings(env),
    counts(env).then((r) => r.json()),
    stats(env).then((r) => r.json()),
  ]);
  const state = site.maintenance ? '🟠 тех. работы (вручную)' : isDown(site) ? '🟠 тех. работы (по расписанию)' : '🟢 работает';
  const todo = waiting.queue + waiting.shops;
  return [
    `🕒 <i>${astana()}</i>`,
    '',
    `<b>Сайт:</b> ${state}`,
    '',
    '<b>Всего</b>',
    `👥 Пользователей: <b>${num(totals.users)}</b>  <i>(сегодня ${plus(today.users)}, неделя ${plus(week.users)})</i>`,
    `📦 Объявлений: <b>${num(totals.listings)}</b>  <i>(сегодня ${plus(today.listings)}, неделя ${plus(week.listings)})</i>`,
    `🏪 Магазинов: <b>${num(totals.shops)}</b>  <i>(неделя ${plus(week.shops)})</i>`,
    `💬 Сообщений: <b>${num(today.messages)}</b> сегодня, <b>${num(week.messages)}</b> за неделю`,
    '',
    `<b>Модерация</b>  ${todo ? '⚠️' : '✅'}`,
    `Ждёт модератора: <b>${waiting.queue}</b>`,
    `Магазинов на проверке: <b>${waiting.shops}</b>`,
    `Скрыто сайтом: <b>${waiting.hidden}</b>`,
    `Заблокировано: <b>${waiting.users}</b>`,
  ].join('\n');
}

export async function telegramHook(request, env) {
  const ready = env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID && env.TELEGRAM_WEBHOOK_SECRET;
  const secret = request.headers.get('x-telegram-bot-api-secret-token') || '';
  if (!ready || !(await safeEqual(secret, env.TELEGRAM_WEBHOOK_SECRET))) return json({ error: 'not_found' }, 404);
  const message = (await request.json().catch(() => null))?.message;
  // Telegram повторяет запрос, пока не получит 200, поэтому отвечаем 200 всегда, а чужим ничего не пишем.
  if (!message || String(message.chat?.id) !== String(env.TELEGRAM_CHAT_ID)) return json({ ok: true });
  const command = String(message.text || '').split(/[\s@]/)[0];
  if (command === '/status') await sendCard(env, message.chat.id, await statusText(env), new URL(request.url).origin);
  else if (command === '/start' || command === '/help') await send(env, message.chat.id, '<b>tapty.</b>\n\n/status — сводка по сайту');
  return json({ ok: true });
}

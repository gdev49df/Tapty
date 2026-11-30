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
  })
    .then((r) => r.json().catch(() => null))
    .catch(() => null); // не дошло до Telegram — ответить всё равно нечем

const buttons = (origin) => ({
  inline_keyboard: [
    [
      { text: '🛠 Админка', url: `${origin}/admin` },
      { text: '🔄 Обновить', callback_data: 'status' },
    ],
  ],
});

const send = (env, chat, text, extra) => api(env, 'sendMessage', { chat_id: chat, text, disable_web_page_preview: true, ...extra });

const plus = (n) => (n ? `+${n}` : '0');
// Telegram не умеет таблицы, поэтому рисуем их моноширинным блоком: первый столбец влево, цифры вправо.
const table = (rows) => {
  const width = rows[0].map((_, i) => Math.max(...rows.map((r) => [...r[i]].length)));
  const line = (r) => r.map((c, i) => (i ? c.padStart(width[i]) : c.padEnd(width[i]))).join('  ');
  return `<pre>${rows.map(line).join('\n')}</pre>`;
};
const num = (n) => Number(n || 0).toLocaleString('ru-RU').replace(/\s/g, '\u00A0');
const astana = () =>
  new Intl.DateTimeFormat('ru-RU', { timeZone: 'Asia/Almaty', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }).format(new Date());

// График за неделю рисует quickchart.io: Telegram сам забирает картинку по ссылке, в ссылке только числа.
function chartUrl(days) {
  const week = days.slice(-7);
  const config = {
    type: 'bar',
    data: {
      labels: week.map((d) => d.date.slice(8) + '.' + d.date.slice(5, 7)),
      datasets: [
        { label: 'Пользователи', data: week.map((d) => d.users), backgroundColor: '#7837d4' },
        { label: 'Объявления', data: week.map((d) => d.listings), backgroundColor: '#c4a8f2' },
      ],
    },
    options: { title: { display: true, text: 'tapty. · последние 7 дней', fontSize: 18 }, legend: { position: 'bottom' } },
  };
  return `https://quickchart.io/chart?bkg=white&w=800&h=420&c=${encodeURIComponent(JSON.stringify(config))}`;
}

export async function statusData(env) {
  const [site, waiting, { totals, today, week, days }] = await Promise.all([
    siteSettings(env),
    counts(env).then((r) => r.json()),
    stats(env).then((r) => r.json()),
  ]);
  const state = site.maintenance ? '🟠 тех. работы (вручную)' : isDown(site) ? '🟠 тех. работы (по расписанию)' : '🟢 работает';
  const todo = waiting.queue + waiting.shops;
  const text = [
    `🕒 <i>${astana()}</i>`,
    '',
    `<b>Сайт:</b> ${state}`,
    '',
    table([
      ['Раздел', 'всего', 'сег.', 'нед.'],
      ['Пользователи', num(totals.users), plus(today.users), plus(week.users)],
      ['Объявления', num(totals.listings), plus(today.listings), plus(week.listings)],
      ['Магазины', num(totals.shops), plus(today.shops), plus(week.shops)],
      ['Сообщения', '–', num(today.messages), num(week.messages)],
    ]),
    `<b>Модерация</b>  ${todo ? '⚠️' : '✅'}`,
    table([
      ['Раздел', 'шт.'],
      ['Ждёт модератора', String(waiting.queue)],
      ['Магазины на проверке', String(waiting.shops)],
      ['Скрыто сайтом', String(waiting.hidden)],
      ['Заблокировано', String(waiting.users)],
    ]),
  ].join('\n');
  return { text, chart: chartUrl(days) };
}

export const statusText = async (env) => (await statusData(env)).text;

// Сводка с графиком и кнопками. Картинка не взялась (график, затем шапка) — шлём то же без неё.
async function sendCard(env, chat, origin) {
  const { text, chart } = await statusData(env);
  const markup = buttons(origin);
  for (const photo of [chart, `${origin}/img/bot-card-bw.png`]) {
    if ((await api(env, 'sendPhoto', { chat_id: chat, photo, caption: text, reply_markup: markup }))?.ok) return;
  }
  await send(env, chat, text, { reply_markup: markup });
}

// «Обновить»: то же сообщение перерисовывается на месте.
async function refreshCard(env, cb, origin) {
  const { text, chart } = await statusData(env);
  await api(env, 'editMessageMedia', {
    chat_id: cb.message.chat.id,
    message_id: cb.message.message_id,
    media: { type: 'photo', media: chart, caption: text, parse_mode: 'HTML' },
    reply_markup: buttons(origin),
  });
  await api(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'Обновлено' });
}

// Мгновенное уведомление владельцу (жалоба, новый магазин). Не настроено или не дошло — молча ничего.
export async function notify(env, text, origin) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  const extra = origin ? { reply_markup: { inline_keyboard: [[{ text: '🛠 Открыть админку', url: `${origin}/admin` }]] } } : {};
  await send(env, env.TELEGRAM_CHAT_ID, text, extra);
}

export async function telegramHook(request, env) {
  const ready = env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID && env.TELEGRAM_WEBHOOK_SECRET;
  const secret = request.headers.get('x-telegram-bot-api-secret-token') || '';
  if (!ready || !(await safeEqual(secret, env.TELEGRAM_WEBHOOK_SECRET))) return json({ error: 'not_found' }, 404);
  const update = (await request.json().catch(() => null)) || {};
  const origin = new URL(request.url).origin;
  const owner = (chat) => String(chat?.id) === String(env.TELEGRAM_CHAT_ID);
  // Telegram повторяет запрос, пока не получит 200, поэтому отвечаем 200 всегда, а чужим ничего не пишем.
  const cb = update.callback_query;
  if (cb) {
    if (owner(cb.message?.chat) && cb.data === 'status') await refreshCard(env, cb, origin);
    return json({ ok: true });
  }
  const message = update.message;
  if (!message || !owner(message.chat)) return json({ ok: true });
  const command = String(message.text || '').split(/[\s@]/)[0];
  if (command === '/status') await sendCard(env, message.chat.id, origin);
  else if (command === '/start' || command === '/help') await send(env, message.chat.id, '<b>tapty.</b>\n\n/status — сводка по сайту');
  return json({ ok: true });
}

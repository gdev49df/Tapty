// Признаки обмана в переписке. Проверяется в браузере: сообщения никуда дополнительно не уходят.
// Это подсказка, а не приговор: она может сработать зря и может пропустить хитрую просьбу.

// Слово с начала: \b в JavaScript не понимает кириллицу.
const at = (pattern) => new RegExp(`(?<![\\p{L}])(?:${pattern})`, 'iu');

const OWN_HOSTS = /^(?:[a-z0-9-]+\.)*(?:tapty\.gdev\.uk|2gis\.kz|2gis\.com|maps\.google\.com|maps\.app\.goo\.gl|yandex\.(?:kz|ru))$/i;
const LINK = /(?:https?:\/\/|www\.)[^\s]+|(?<![\p{L}\p{N}@.-])(?:[a-z0-9-]+\.)+(?:kz|ru|com|net|org|info|site|online|shop|store|xyz|top|click|link|icu|cc|me|pro|io)(?![\p{L}\p{N}-])(?:\/[^\s]*)?/giu;

function badLink(text) {
  return (text.match(LINK) || []).some((link) => {
    const host = link.replace(/^https?:\/\//i, '').split(/[/?#:]/)[0].replace(/\.+$/, '');
    return !OWN_HOSTS.test(host);
  });
}

// Номер карты: 15–19 цифр с верной контрольной суммой. Телефон и ИИН короче.
function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2) d = d > 4 ? d * 2 - 9 : d * 2;
    sum += d;
  }
  return sum % 10 === 0;
}
const CARD = /(?<!\d)\d(?:[ -]?\d){14,18}(?!\d)/g;
const IBAN = /(?<![A-Za-z0-9])KZ\d{2}(?:[ ]?[A-Za-z0-9]){16}(?![A-Za-z0-9])/i;
const hasCard = (text) => IBAN.test(text) || (text.match(CARD) || []).some((n) => luhn(n.replace(/\D/g, '')));

// Код из СМС или банка. Штрих-код, QR-код и промокод не в счёт.
const CODE = [
  at('(?:смс|sms)[- ]?код|код\\p{L}{0,3}\\s+(?:из\\s+)?(?:смс|sms|банка|kaspi|каспи)'),
  at('(?:назови|скажи|скинь|пришли|отправь|продиктуй|напиши|сообщи)(?:те)?\\s+(?:мне\\s+)?(?:этот\\s+|свой\\s+)?(?<!штрих[- ])(?<!qr[- ])код(?!\\p{L}{3})'),
  at('код\\p{L}{0,3}\\s*,?\\s*(?:который\\s+)?(?:вам\\s+|тебе\\s+)?(?:пришел|пришёл|придет|придёт)'),
  at('(?:прид[её]т|пришел|пришёл)\\s+(?:вам\\s+|тебе\\s+)?код(?!\\p{L}{3})'),
  at('код(?:ты|ыңызды)?\\s+(?:жібер|айт)'),
];

// «Без предоплаты» и «предоплата не нужна» — не просьба о деньгах.
const DENIED = new RegExp(
  '(?<![\\p{L}])(?:без|не\\s+(?:беру|берем|берём|прошу|просим|требую|требуется|нужн\\p{L}*|надо))\\s+(?:предоплат|задат|аванс)\\p{L}*' +
    '|(?:предоплат|задаток|задатк|аванс)\\p{L}*\\s+(?:не\\s+(?:нуж|надо|треб|бер|прос)\\p{L}*)',
  'giu'
);
const MONEY = [
  at('предоплат|задаток|задатк[ауеио]|аванс(?!\\p{L}{3})'),
  at('(?:переведи|переведите|скинь|скиньте|отправь|отправьте|закинь|закиньте|кинь|киньте)\\s+(?:мне\\s+|пока\\s+|сначала\\s+|сразу\\s+)?(?:деньги|денег|оплату|сумму|\\d[\\d ]*\\s*(?:тг|тенге|₸)|на\\s+(?:карту|каспи|kaspi))'),
  at('(?:оплати|оплатите|переведите|переведи)\\s+(?:сначала|заранее|вперед|вперёд)|сначала\\s+(?:оплата|деньги|переведите|переведи)'),
  at('алдын\\s+ала\\s+(?:төле|ақы|ақша|аудар)|ақша(?:ны)?\\s+(?:жібер|аудар)|картаға\\s+(?:аудар|сал|жібер)'),
];

// Зовут продолжить вне сайта: в WhatsApp, Telegram и другие мессенджеры.
const APP = '(?:ватсап|вотсап|вацап|ватцап|уатсап|whats\\s?app|телег|telegram|вайбер|viber|тг)\\p{L}*';
const NAME = '(?:ватсап|вотсап|вацап|ватцап|уатсап|whats\\s?app|телеграм|telegram|вайбер|viber)\\p{L}*';
const AWAY = [
  // мессенджер назван без «в»: «а если телеграм?», «давай вотсап», но не вопрос «ватсап есть у вас на фото?»
  at(`(?:если|давай|давайте|лучше|может|пиши|напиши|тогда|мой|мне|ну|или|а)\\s+${NAME}`),
  new RegExp(`^\\s*${NAME}[\\s?!.]*$`, 'iu'),
  at(`(?:в|на|через)\\s+${APP}`),
  at(`${APP}\\s*[:\\-]?\\s*\\+?\\d`),
  at('(?:ватсап|вотсап|вацап|whatsapp|телеграм|telegram)(?:қа|ке|ға|ге)\\p{L}*\\s+(?:жаз|жаз[ыі]ң|өт|шық)'),
];

// Обход правил буквами-двойниками: «teлеграm» с латинскими t, e, m среди кириллицы.
// Слово приводится целиком к кириллице и целиком к латинице, правила читают оба вида.
const PAIRS = ['aа', 'cс', 'eе', 'oо', 'pр', 'xх', 'yу', 'kк', 'mм', 'tт', 'hн', 'bв', 'iи'];
const TO_CYR = Object.fromEntries(PAIRS.map((p) => [p[0], p[1]]));
const TO_LAT = Object.fromEntries(PAIRS.map((p) => [p[1], p[0]]));
// Меняются только слова, где смешаны обе азбуки: целое русское «в» или английское «in» трогать нельзя.
const MIXED = (w) => /\p{Script=Latin}/u.test(w) && /\p{Script=Cyrillic}/u.test(w);
const swap = (text, map) => text.replace(/[\p{L}]+/gu, (w) => (MIXED(w) ? w.replace(/./gu, (c) => map[c.toLowerCase()] ?? c) : w));

export function risks(text) {
  const value = String(text || '');
  const plain = value.replace(/[\u200b-\u200d\u00ad]/g, '');
  const variants = [plain, swap(plain, TO_CYR), swap(plain, TO_LAT)];
  const asked = variants.map((v) => v.replace(DENIED, ' '));
  return [
    variants.some((v) => CODE.some((re) => re.test(v))) && 'code',
    hasCard(value) && 'card',
    asked.some((v) => MONEY.some((re) => re.test(v))) && 'money',
    badLink(value) && 'link',
    variants.some((v) => AWAY.some((re) => re.test(v))) && 'away',
  ].filter(Boolean);
}

// Каждое предупреждение показывается один раз — под последним сообщением с таким признаком.
export function warnings(messages) {
  const last = new Map();
  for (const m of messages) {
    if (m.mine || m.kind || m.photo) continue;
    const found = risks(m.text);
    // что простые правила не заметили, могла заметить нейросеть (она проверяет на сервере)
    if (!found.length && m.risk) found.push(m.risk);
    for (const kind of found) last.set(kind, m.id);
  }
  const byMessage = new Map();
  for (const kind of ['code', 'card', 'money', 'link', 'away', 'other']) {
    if (!last.has(kind)) continue;
    const id = last.get(kind);
    byMessage.set(id, [...(byMessage.get(id) || []), kind]);
  }
  return byMessage;
}

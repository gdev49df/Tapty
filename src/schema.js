// Таблицы создаются сами при первом запросе — вручную мигрировать базу не нужно.
const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS listings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    search TEXT NOT NULL,
    price INTEGER NOT NULL DEFAULT 0,
    price_type TEXT NOT NULL,
    condition TEXT,
    category TEXT NOT NULL,
    city TEXT NOT NULL,
    district TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    whatsapp INTEGER NOT NULL DEFAULT 1,
    telegram TEXT NOT NULL DEFAULT '',
    photos TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'active',
    approved INTEGER NOT NULL DEFAULT 0,
    views INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    bumped_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    old_price INTEGER NOT NULL DEFAULT 0,
    area TEXT NOT NULL DEFAULT '',
    contacts INTEGER NOT NULL DEFAULT 0,
    hide_reason TEXT NOT NULL DEFAULT '',
    ban_status TEXT NOT NULL DEFAULT '',
    hidden_from TEXT NOT NULL DEFAULT '',
    held TEXT NOT NULL DEFAULT '',
    unit TEXT NOT NULL DEFAULT '',
    ai_flag TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE INDEX IF NOT EXISTS listings_feed ON listings (status, bumped_at DESC)`,
  `CREATE INDEX IF NOT EXISTS listings_city ON listings (status, city, bumped_at DESC)`,
  `CREATE INDEX IF NOT EXISTS listings_cat ON listings (status, category, bumped_at DESC)`,
  `CREATE INDEX IF NOT EXISTS listings_owner ON listings (owner)`,
  `CREATE INDEX IF NOT EXISTS listings_phone ON listings (phone)`,
  `CREATE TABLE IF NOT EXISTS photos (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    listing_id INTEGER,
    mime TEXT NOT NULL,
    full BLOB,
    thumb BLOB,
    created_at INTEGER NOT NULL,
    chat_id INTEGER,
    shop_id INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS photos_listing ON photos (listing_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS reports (
    listing_id INTEGER NOT NULL,
    reporter TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (listing_id, reporter)
  )`,
  // value — аккаунт или телефон; owner — аккаунт, из-за которого закрыт номер; until = 0 — бессрочно
  `CREATE TABLE IF NOT EXISTS bans (value TEXT PRIMARY KEY, created_at INTEGER NOT NULL, until INTEGER NOT NULL DEFAULT 0, owner TEXT NOT NULL DEFAULT '')`,
  `CREATE TABLE IF NOT EXISTS rate (key TEXT PRIMARY KEY, count INTEGER NOT NULL, reset_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL, username TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, login TEXT, pass_hash TEXT, pass_salt TEXT, rec_hash TEXT, rec_salt TEXT, consent_at INTEGER, consent_version TEXT, google_sub TEXT, email TEXT)`,
  `CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  // Переписка: один диалог на пару «объявление + покупатель».
  `CREATE TABLE IF NOT EXISTS chats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    listing_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    buyer TEXT NOT NULL,
    seller TEXT NOT NULL,
    buyer_read INTEGER NOT NULL DEFAULT 0,
    seller_read INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (listing_id, buyer)
  )`,
  `CREATE INDEX IF NOT EXISTS chats_buyer ON chats (buyer, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS chats_seller ON chats (seller, updated_at DESC)`,
  `CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id INTEGER NOT NULL,
    sender TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    photo TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT '',
    amount INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE INDEX IF NOT EXISTS messages_chat ON messages (chat_id, id)`,
  `CREATE INDEX IF NOT EXISTS messages_time ON messages (created_at)`,
  `CREATE INDEX IF NOT EXISTS listings_new ON listings (created_at)`,
  `CREATE TABLE IF NOT EXISTS reviews (
    seller TEXT NOT NULL,
    author TEXT NOT NULL,
    rating INTEGER NOT NULL,
    text TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    PRIMARY KEY (seller, author)
  )`,
  `CREATE TABLE IF NOT EXISTS favorites (user_id TEXT NOT NULL, listing_id INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (user_id, listing_id))`,
  `CREATE INDEX IF NOT EXISTS favorites_listing ON favorites (listing_id)`,
  // просмотры и открытые номера по дням (день — номер суток по времени Астаны); избранное и чаты считаются по их created_at
  `CREATE TABLE IF NOT EXISTS listing_daily (listing_id INTEGER NOT NULL, day INTEGER NOT NULL, views INTEGER NOT NULL DEFAULT 0, contacts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (listing_id, day))`,
  `CREATE TABLE IF NOT EXISTS blocks (blocker TEXT NOT NULL, blocked TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (blocker, blocked))`,
  // Жалоба на собеседника: модератор видит переписку, пока жалоба не разобрана.
  `CREATE TABLE IF NOT EXISTS complaints (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id INTEGER NOT NULL,
    reporter TEXT NOT NULL,
    target TEXT NOT NULL,
    reason TEXT NOT NULL,
    comment TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    UNIQUE (chat_id, reporter)
  )`,
  // Магазин: один на аккаунт. rev растёт при каждом изменении, чтобы модератор не открыл то, чего не видел.
  `CREATE TABLE IF NOT EXISTS shops (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL,
    about TEXT NOT NULL,
    city TEXT NOT NULL,
    address TEXT NOT NULL DEFAULT '',
    hours TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL,
    logo TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    note TEXT NOT NULL DEFAULT '',
    rev INTEGER NOT NULL DEFAULT 1,
    consent_at INTEGER,
    consent_version TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    ban_status TEXT NOT NULL DEFAULT ''
  )`,
  // отклонённая заявка название не занимает
  `CREATE UNIQUE INDEX IF NOT EXISTS shops_name ON shops (name_key) WHERE status != 'rejected'`,
  `CREATE INDEX IF NOT EXISTS shops_status ON shops (status, updated_at)`,
  // подписки на магазины: новые объявления подписанных магазинов собираются на странице «Мои подписки»
  `CREATE TABLE IF NOT EXISTS shop_follows (user_id TEXT NOT NULL, shop_id INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (user_id, shop_id))`,
  `CREATE INDEX IF NOT EXISTS shop_follows_shop ON shop_follows (shop_id)`,
  // push-уведомления: устройства пользователя и те, кто выключил их в профиле (по умолчанию включены)
  `CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, owner TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS push_subs_owner ON push_subs (owner)`,
  `CREATE TABLE IF NOT EXISTS push_off (user_id TEXT PRIMARY KEY)`,
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
];

// Столбцы, которых нет в базах, созданных прежними версиями сайта.
const COLUMNS = {
  listings: {
    old_price: 'INTEGER NOT NULL DEFAULT 0', area: "TEXT NOT NULL DEFAULT ''", contacts: 'INTEGER NOT NULL DEFAULT 0',
    // почему скрыто (видно автору), каким объявление было до блокировки и до скрытия модератором или сайтом
    hide_reason: "TEXT NOT NULL DEFAULT ''", ban_status: "TEXT NOT NULL DEFAULT ''", hidden_from: "TEXT NOT NULL DEFAULT ''",
    // ждёт модератора из-за стоп-слов: 'new' — ещё не публиковалось, 'edit' — после изменения
    held: "TEXT NOT NULL DEFAULT ''",
    // за что цена у услуг и работы: час, день, м², месяц, смена
    unit: "TEXT NOT NULL DEFAULT ''",
    // короткая причина от нейросети, если именно она (а не стоп-слово) отправила объявление на проверку
    ai_flag: "TEXT NOT NULL DEFAULT ''",
  },
  bans: { until: 'INTEGER NOT NULL DEFAULT 0', owner: "TEXT NOT NULL DEFAULT ''" },
  shops: { ban_status: "TEXT NOT NULL DEFAULT ''" },
  users: {
    login: 'TEXT', pass_hash: 'TEXT', pass_salt: 'TEXT', rec_hash: 'TEXT', rec_salt: 'TEXT',
    // когда и какую редакцию оферты и согласия человек принял; у старых аккаунтов пусто
    consent_at: 'INTEGER', consent_version: 'TEXT',
    // sub из Google: у вошедших через Google нет пароля, а login — случайная техническая строка
    google_sub: 'TEXT', email: 'TEXT',
    // частный профиль: город и пара слов о себе, видны на странице продавца
    about: "TEXT NOT NULL DEFAULT ''", city: "TEXT NOT NULL DEFAULT ''",
  },
  // chat_id — снимок из переписки, shop_id — логотип магазина
  photos: { chat_id: 'INTEGER', shop_id: 'INTEGER' },
  // у каждого участника свои «закрепить» и «удалить»: *_cleared — номер последнего удалённого у него сообщения
  chats: {
    buyer_pinned: 'INTEGER NOT NULL DEFAULT 0',
    seller_pinned: 'INTEGER NOT NULL DEFAULT 0',
    buyer_cleared: 'INTEGER NOT NULL DEFAULT 0',
    seller_cleared: 'INTEGER NOT NULL DEFAULT 0',
  },
  // kind: '' — обычное, offer — предложенная цена (amount, state), accepted и declined — ответ на неё
  messages: {
    photo: "TEXT NOT NULL DEFAULT ''",
    kind: "TEXT NOT NULL DEFAULT ''",
    // проверка нейросетью: NULL — не проверялось, '' — всё в порядке, иначе вид обмана
    risk: 'TEXT',
    amount: 'INTEGER NOT NULL DEFAULT 0',
    state: "TEXT NOT NULL DEFAULT ''",
  },
};

async function migrate(env) {
  await env.DB.batch(STATEMENTS.map((s) => env.DB.prepare(s)));
  for (const [table, columns] of Object.entries(COLUMNS)) {
    const { results } = await env.DB.prepare(`PRAGMA table_info(${table})`).all();
    const have = new Set(results.map((c) => c.name));
    for (const [name, type] of Object.entries(columns)) {
      if (have.has(name)) continue;
      try {
        await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`).run();
      } catch (e) {
        // другой экземпляр воркера мог добавить столбец одновременно
        if (!/duplicate column/i.test(e.message)) throw e;
      }
    }
  }
  await env.DB.prepare('CREATE UNIQUE INDEX IF NOT EXISTS users_login ON users (login)').run();
  await env.DB.prepare('CREATE UNIQUE INDEX IF NOT EXISTS users_google_sub ON users (google_sub)').run();
  // «Телефоны» влились в «Телефоны и электроника»; перебор статусов даёт запросу пройти по индексу
  await env.DB.prepare(
    "UPDATE listings SET category = 'electronics' WHERE status IN ('active', 'sold', 'hidden') AND category = 'phones'"
  ).run();
}

let ready = null;
export function ensureSchema(env) {
  ready ??= migrate(env).catch((e) => {
    ready = null;
    throw e;
  });
  return ready;
}

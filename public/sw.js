// Оффлайн: оболочка приложения, последние объявления и уже виденные фото.
const VERSION = 'v105';
const SHELL = `shell-${VERSION}`;
const DATA = `data-${VERSION}`;
const PHOTOS = `photos-${VERSION}`;
const FILES = [
  '/', '/css/app.css', '/css/admin.css', '/manifest.webmanifest',
  '/js/app.js', '/js/theme.js', '/js/theme-boot.js', '/js/api.js', '/js/catalog.js', '/js/i18n.js', '/js/icons.js', '/js/images.js', '/js/auth.js', '/js/reviews.js', '/js/unread.js', '/js/push.js', '/js/inbox.js', '/js/dialogs.js', '/js/viewer.js', '/js/store.js', '/js/favorites.js', '/js/ui.js',
  '/js/header.js', '/js/footer.js', '/js/promo.js', '/js/maintenance.js', '/js/pages/seller.js', '/js/pages/shop.js', '/js/pages/myshop.js', '/js/pages/home.js', '/js/pages/search.js', '/js/pages/assistant.js', '/js/recent.js', '/js/safety.js', '/js/pages/item.js', '/js/pages/post.js', '/js/pages/fav.js', '/js/pages/subscriptions.js', '/js/pages/cabinet.js', '/js/pages/docs.js', '/js/pages/about.js', '/js/pages/me.js', '/js/pages/rules.js', '/js/pages/legal.js', '/js/pages/chats.js', '/js/pages/chat.js', '/js/pages/admin.js', '/js/admin/common.js', '/js/admin/motion.js', '/js/admin/overview.js', '/js/admin/queue.js', '/js/admin/listings.js', '/js/admin/shops.js', '/js/admin/users.js', '/js/admin/reviews.js', '/js/admin/settings.js',
  '/fonts/manrope-cyrillic-wght-normal.woff2', '/fonts/manrope-cyrillic-ext-wght-normal.woff2', '/fonts/manrope-latin-wght-normal.woff2', '/fonts/manrope-latin-ext-wght-normal.woff2',
  '/icons/favicon-64.png', '/icons/logo-192.png', '/img/logo.webp', '/img/logo-big.webp', '/img/tapty.svg',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => ![SHELL, DATA, PHOTOS].includes(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

async function trim(name, max) {
  const cache = await caches.open(name);
  const keys = await cache.keys();
  await Promise.all(keys.slice(0, Math.max(0, keys.length - max)).map((k) => cache.delete(k)));
}

async function networkFirst(request, name, key = request) {
  const cache = await caches.open(name);
  try {
    const res = await fetch(request);
    if (res.ok) await cache.put(key, res.clone());
    return res;
  } catch (e) {
    const saved = await cache.match(key);
    if (saved) return saved;
    throw e;
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(PHOTOS);
  const saved = await cache.match(request);
  if (saved) return saved;
  const res = await fetch(request);
  if (res.ok) {
    await cache.put(request, res.clone());
    trim(PHOTOS, 200);
  }
  return res;
}

self.addEventListener('fetch', (e) => {
  const { request } = e;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== location.origin) return;

  if (url.pathname.startsWith('/p/')) return e.respondWith(cacheFirst(request));
  // Кешируем только публичную ленту — личные данные и контакты не сохраняем.
  if (url.pathname === '/api/listings' || url.pathname === '/api/config') {
    return e.respondWith(networkFirst(request, DATA).finally(() => trim(DATA, 40)));
  }
  if (url.pathname.startsWith('/api/')) return;
  if (request.mode === 'navigate') {
    return e.respondWith(
      fetch(request).catch(async () => (await caches.match('/', { cacheName: SHELL })) || Response.error())
    );
  }
  e.respondWith(networkFirst(request, SHELL));
});

// Push: сервер присылает {title, body, url, tag}; тот же tag заменяет прежнее уведомление, а не копится.
self.addEventListener('push', (e) => {
  let data = {};
  try {
    data = e.data.json();
  } catch {
    // пустое уведомление всё равно нужно показать: браузеры требуют этого от каждого push
  }
  e.waitUntil(
    self.registration.showNotification(data.title || 'tapty.', {
      body: data.body || '',
      tag: data.tag,
      icon: '/icons/logo-192.png',
      badge: '/icons/favicon-64.png',
      data: { url: typeof data.url === 'string' && data.url.startsWith('/') ? data.url : '/' },
    })
  );
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/', location.origin).href;
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      const open = list.find((c) => c.url.startsWith(location.origin));
      return open ? open.focus().then(() => open.navigate(url)) : self.clients.openWindow(url);
    })
  );
});

// Push-уведомления на устройстве: по умолчанию включены, выключатель — в профиле.
import { api, auth } from './api.js';
import { store } from './store.js';

export const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

const bytes = (text) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

async function subscription(create) {
  const reg = await navigator.serviceWorker.ready;
  const old = await reg.pushManager.getSubscription();
  if (old || !create) return old;
  const { key } = await api('/push/key');
  return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(key) });
}

// unsupported | denied | on | off
export async function pushStatus() {
  if (!pushSupported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  try {
    const { on } = await api('/push');
    return on && Notification.permission === 'granted' && (await subscription(false)) ? 'on' : 'off';
  } catch {
    return 'off';
  }
}

// Просит разрешение (нужно действие человека), подписывает устройство и сообщает серверу.
export async function enablePush() {
  if (!pushSupported()) return 'unsupported';
  if ((await Notification.requestPermission()) !== 'granted') return Notification.permission === 'denied' ? 'denied' : 'off';
  const sub = await subscription(true);
  await api('/push', { method: 'PUT', body: { subscription: sub.toJSON() } });
  store.set('pushSub', sub.endpoint);
  return 'on';
}

export async function disablePush() {
  await api('/push/prefs', { method: 'PUT', body: { on: false } });
}

// При выходе устройство перестаёт получать чужие уведомления.
export async function forgetPush() {
  store.del('pushSub');
  if (!pushSupported()) return;
  try {
    const sub = await subscription(false);
    if (sub) await api('/push', { method: 'DELETE', body: { endpoint: sub.endpoint } });
  } catch {
    // без сети подписка останется, но сервер всё равно не знает, чья она после новой регистрации
  }
}

// После входа: если уведомления не выключены в профиле, подключаем устройство.
// Окно с разрешением браузер (особенно iPhone) показывает только после действия человека, поэтому ждём первое нажатие.
let waiting = false;
async function connect() {
  if (!pushSupported() || !auth.signedIn() || waiting) return;
  let on;
  try {
    ({ on } = await api('/push'));
  } catch {
    return;
  }
  if (!on || Notification.permission === 'denied') return;
  if (Notification.permission === 'granted') {
    const sub = await subscription(true).catch(() => null);
    if (sub && store.get('pushSub') !== sub.endpoint) {
      await api('/push', { method: 'PUT', body: { subscription: sub.toJSON() } }).catch(() => {});
      store.set('pushSub', sub.endpoint);
    }
    return;
  }
  if (store.get('pushAsked')) return;
  waiting = true;
  addEventListener(
    'click',
    () => {
      waiting = false;
      store.set('pushAsked', '1');
      if (auth.signedIn()) enablePush().catch(() => {});
    },
    { once: true }
  );
}

addEventListener('tapty:auth', connect);
connect();

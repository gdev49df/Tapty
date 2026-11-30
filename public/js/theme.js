// Тема оформления: светлая, тёмная или как в системе (по умолчанию).
import { store } from './store.js';

export const themeMode = () => store.get('theme', 'auto');

const query = matchMedia('(prefers-color-scheme: dark)');

export function applyTheme() {
  const mode = themeMode();
  const dark = mode === 'dark' || (mode === 'auto' && query.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = dark ? '#000000' : '#ffffff';
}

export function setTheme(mode) {
  store.set('theme', mode);
  applyTheme();
}

// «Как в системе»: следим за переключением темы в самой системе.
export const watchTheme = () => query.addEventListener('change', () => themeMode() === 'auto' && applyTheme());

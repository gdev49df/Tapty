// Страницы /cat/категория, /cat/категория/город и /city/город (и с /kk/ в начале): те же объявления,
// что в поиске, но с постоянным адресом, который находит поисковик. Готовый html для него отдаёт воркер.
import { CATEGORIES, CITIES } from '../catalog.js';
import { label } from '../i18n.js';
import { $ } from '../ui.js';
import search from './search.js';

function open(ctx, cat, city) {
  const c = CATEGORIES.find((x) => x.id === cat);
  const s = CITIES.find((x) => x.id === city);
  if ((cat && !c) || (city && !s)) return ctx.go('/', { replace: true });
  // город берётся из адреса, а не из выбранного в приложении: страница должна быть одинаковой для всех
  search({ ...ctx, query: new URLSearchParams({ cat: cat || '', city: city || '' }) });
  const h1 = $('h1', ctx.root);
  if (h1) h1.textContent = [c && label(c), s && label(s)].filter(Boolean).join(', ');
}

// params: [«/kk» или пусто, категория, город]
export const catPage = (ctx) => open(ctx, ctx.params[1], ctx.params[2]);
// params: [«/kk» или пусто, город]
export const cityPage = (ctx) => open(ctx, '', ctx.params[1]);

// Режим «Тех. работы»: экран с большим логотипом поверх всего сайта. Включается в админке.
import { config, refreshConfig } from './api.js';
import { lang, t } from './i18n.js';
import { $, closeSheet, esc } from './ui.js';
import { closeViewer } from './viewer.js';

// как часто проверять, не закончились ли работы
const EVERY = 30000;
const BEHIND = ['#promo', '#topbar', '#view', '#footer', '#tabs', '#overlay'];

let works = null; // сообщения модератора, пока идут работы
let allowed = true; // в админке заглушка не нужна
let timer = 0;

const untilText = (sec) =>
  new Date(sec * 1000).toLocaleString(lang() === 'kk' ? 'kk-KZ' : 'ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });

// «через 1 ч 05 мин»: обновляется раз в секунду, пока экран открыт
let asked = 0;
function tick() {
  const left = $('#down [data-left]');
  if (!left || !works?.until) return;
  const s = Math.max(0, works.until - Math.floor(Date.now() / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  left.textContent = s ? `(${t('downIn')} ${h ? `${h} ${t('hourShort')} ` : ''}${String(m).padStart(h ? 2 : 1, '0')} ${t('minShort')} ${String(s % 60).padStart(2, '0')} ${t('secShort')})` : '';
  if (!s && Date.now() - asked > 5000) {
    asked = Date.now();
    check();
  }
}
setInterval(tick, 1000);

function paint() {
  const on = Boolean(works) && allowed;
  let box = $('#down');
  for (const id of BEHIND) $(id).inert = on;
  document.documentElement.classList.toggle('down', on);
  if (!on) return box?.remove();
  closeSheet();
  closeViewer();
  if (!box) {
    box = document.createElement('div');
    box.id = 'down';
    document.body.append(box);
  }
  box.innerHTML = `
    <div class="down-body">
      <img class="down-logo" src="/img/logo-big.webp" alt="" width="512" height="512">
      <img class="down-word" src="/img/tapty.svg" alt="tapty." width="2674" height="900">
      <h1>${esc(t('downTitle'))}</h1>
      <p>${esc(works[lang()] || works.ru || t('downText'))}</p>
      ${works.until ? `<p class="down-until">${esc(t('downUntil'))} <b>${esc(untilText(works.until))}</b> <span data-left></span></p>` : ''}
      <button type="button" class="btn">${esc(t('downRefresh'))}</button>
    </div>`;
  $('button', box).onclick = () => location.reload();
  tick();
}

function apply(site) {
  const was = Boolean(works);
  works = site.maintenance;
  // работы закончились: страницы под заглушкой загружаются заново
  if (was && !works && allowed) return location.reload();
  clearInterval(timer);
  if (works) timer = setInterval(check, EVERY);
  paint();
}

const check = () => refreshConfig().then(apply).catch(() => {});

addEventListener('tapty:maintenance', () => works || check());
// вернулись на вкладку — проверяем сразу
document.addEventListener('visibilitychange', () => works && !document.hidden && check());

export const maintenance = {
  start: () => config().then(apply).catch(() => {}),
  update(visible) {
    // из админки на сайт: пока были там, работы могли выключить
    const back = visible && !allowed && works;
    allowed = visible;
    paint();
    if (back) check();
  },
};

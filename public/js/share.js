// «Поделиться»: Telegram, WhatsApp, копирование ссылки и, если браузер умеет, системное меню.
import { icon } from './icons.js';
import { t } from './i18n.js';
import { $, copyText, esc, sheet } from './ui.js';

export function shareSheet({ title, text, url }) {
  const line = `${text}\n${url}`;
  const links = [
    ['send', 'Telegram', `https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent(text)}`],
    ['chat', 'WhatsApp', `https://wa.me/?text=${encodeURIComponent(line)}`],
  ];
  const s = sheet(
    `<div class="share-list">
      ${links.map(([ic, name, href]) => `<a class="share-row" href="${esc(href)}" target="_blank" rel="noopener">${icon(ic)}<span>${esc(name)}</span></a>`).join('')}
      <button type="button" class="share-row" data-copy>${icon('copy')}<span>${esc(t('copyLink'))}</span></button>
      ${navigator.share ? `<button type="button" class="share-row" data-more>${icon('share')}<span>${esc(t('shareMore'))}</span></button>` : ''}
    </div>
    <p class="muted small share-url">${esc(url)}</p>`,
    { title: t('share') }
  );
  $('[data-copy]', s.body).onclick = () => {
    copyText(url, t('linkCopied'));
    s.close();
  };
  const more = $('[data-more]', s.body);
  if (more) {
    more.onclick = async () => {
      s.close();
      await navigator.share({ title, text, url }).catch(() => {});
    };
  }
  s.body.addEventListener('click', (e) => e.target.closest('a.share-row') && s.close());
}

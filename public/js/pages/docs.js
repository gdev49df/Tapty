// Все документы сервиса одним списком.
import { icon } from '../icons.js';
import { t } from '../i18n.js';
import { esc } from '../ui.js';

const DOCS = [
  ['rules', 'rules'],
  ['offer', 'doc_offer'],
  ['privacy', 'doc_privacy'],
  ['consent', 'doc_consent'],
  ['cookie', 'doc_cookie'],
  ['delivery', 'doc_delivery'],
  ['return', 'doc_return'],
  ['contacts', 'doc_contacts'],
];

export default function docs({ root }) {
  root.innerHTML = `
    <div class="page-head wide stack">
      <nav class="crumbs"><a href="/">${esc(t('crumbHome'))}</a><span>/</span><a href="/me">${esc(t('me'))}</a><span>/</span><b>${esc(t('allDocs'))}</b></nav>
      <h1>${esc(t('allDocs'))}</h1>
      <p class="muted">${esc(t('docsHint'))}</p>
    </div>
    <div class="narrow"><ul class="menu">${DOCS.map(([path, title]) => `<li><a href="/${path}">${icon('file')}<span>${esc(t(title))}</span><small></small>${icon('next')}</a></li>`).join('')}</ul></div>`;
}

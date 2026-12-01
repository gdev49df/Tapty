// Список переписок. На компьютере справа подсказка, на телефоне — только список.
import { auth } from '../api.js';
import { authForm } from '../auth.js';
import { inboxFrame, mountList } from '../inbox.js';
import { icon } from '../icons.js';
import { t } from '../i18n.js';
import { $, esc } from '../ui.js';

export default async function chats({ root, alive, rerender, onLeave }) {
  if (!auth.signedIn()) {
    root.innerHTML = `<div class="page-head"><h1>${esc(t('messages'))}</h1></div><div class="narrow chat-list"></div>`;
    return authForm($('.chat-list', root), { note: t('chatLogin'), onDone: rerender });
  }
  root.innerHTML = inboxFrame('list', `<section class="inbox-main inbox-empty">${icon('chat')}<p>${esc(t('pickChat'))}</p></section>`);
  await mountList($('.chat-list', root), { alive, onLeave, onLogin: rerender });
}

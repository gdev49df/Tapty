// Вход, регистрация, восстановление и смена пароля.
import { ApiError, api, auth, config, forgetAccount, setSession } from './api.js';
import { LEGAL_VERSION } from './catalog.js';
import { icon } from './icons.js';
import { lang, t } from './i18n.js';
import { $, $$, errorText, esc, sheet, toast } from './ui.js';

const LOGIN = /^[a-z0-9_.]{3,24}$/;
const MIN = 8;

const COMMON = new Set([
  '12345678', '123456789', '1234567890', '123123123', '12341234', '87654321', '11223344', 'password', 'password1', 'password123',
  'qwerty12', 'qwerty123', 'qwertyui', 'qwertyuiop', '1q2w3e4r', '1q2w3e4r5t', '1qaz2wsx', 'qazwsxedc', 'asdfghjk', 'abc12345',
  'iloveyou', 'admin123', 'astana123', 'almaty123', 'kazakhstan', 'qazaqstan', 'йцукенгш', 'пароль123',
]);

// Пароли, которые подбирают первыми. Проверить это может только браузер: сервер пароля не видит.
export function weakPassword(login, password) {
  const p = password.toLowerCase();
  return (
    COMMON.has(p) ||
    /^(.)\1+$/.test(p) ||
    '01234567890123456789'.includes(p) ||
    '98765432109876543210'.includes(p) ||
    (p.startsWith(login) && /^\d{0,4}$/.test(p.slice(login.length)))
  );
}

// Пароль не уходит из браузера: на сервер отправляется ключ, посчитанный из пароля и логина.
async function deriveKey(login, password) {
  if (!crypto.subtle) throw new ApiError(0, 'insecure');
  const encode = (s) => new TextEncoder().encode(s);
  const base = await crypto.subtle.importKey('raw', encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: encode(`tapty:${login}`), iterations: 310000 },
    base,
    256
  );
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function field(name, label, attrs, hint = '') {
  const secret = attrs.includes('type="password"');
  const input = `<input class="input" name="${name}" aria-label="${esc(label)}" ${attrs}>`;
  const eye = `<button type="button" class="eye" aria-label="${esc(t('showPassword'))}">${icon('eye')}</button>`;
  return `<label class="field" data-field="${name}"><span>${esc(label)}</span>
    ${secret ? `<span class="pass">${input}${eye}</span>` : input}${hint ? `<small>${esc(hint)}</small>` : ''}<em></em></label>`;
}

const passwordField = (name, label, autocomplete, hint) =>
  field(
    name, label,
    `type="password" maxlength="100" autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="${autocomplete}"`,
    hint
  );

// Отметки о согласии: по умолчанию пустые, без каждой из них регистрация не проходит.
const AGREE = ['agreeOffer', 'agreeData', 'agreeAge'];
const DOC_OF = { agreeOffer: 'offer', agreeData: 'consent', agreeShop: 'consent', agreePolicy: 'privacy' };

// Часть строки в фигурных скобках становится ссылкой на документ. Открывается рядом, чтобы не потерять набранное.
const withLink = (name) =>
  esc(t(name)).replace(/\{(.+?)\}/, (_, text) => `<a href="/${DOC_OF[name]}" target="_blank" rel="noopener">${text}</a>`);

export const agreeBox = (name) =>
  `<div data-field="${name}"><label class="check"><input type="checkbox" name="${name}"><span>${withLink(name)}</span></label><em></em></div>`;
const agreeBoxes = () => `<div class="agree">${AGREE.map(agreeBox).join('')}<p class="muted small">${withLink('agreePolicy')}</p></div>`;

// То же самое согласие, что при обычной регистрации, — коротко, под кнопкой Google.
const DOC_SEQ = ['offer', 'privacy', 'consent'];
function authLegalNote() {
  let i = 0;
  return esc(t('authLegal')).replace(/\{(.+?)\}/g, (_, text) => `<a href="/${DOC_SEQ[i++]}" target="_blank" rel="noopener">${text}</a>`);
}

function showPassword(eye, visible) {
  const input = eye.previousElementSibling;
  const { selectionStart, selectionEnd } = input;
  input.type = visible ? 'text' : 'password';
  if (document.activeElement === input) input.setSelectionRange(selectionStart, selectionEnd);
  eye.innerHTML = icon(visible ? 'eyeOff' : 'eye');
  eye.setAttribute('aria-label', t(visible ? 'hidePassword' : 'showPassword'));
}

function showError(form, name, text) {
  const box = $(`[data-field="${name}"]`, form);
  if (!box) return false;
  box.classList.add('bad');
  $('em', box).textContent = text;
  $('input', box).focus();
  return true;
}

// Общее поведение форм: «глаз» у паролей, снятие ошибки при вводе, отправка без повторных нажатий.
function bindForm(form, check, send) {
  $$('.eye', form).forEach((eye) => {
    // Нажатие на глаз не забирает фокус у поля, поэтому клавиатура на телефоне не закрывается.
    eye.onpointerdown = (e) => e.preventDefault();
    eye.onclick = () => showPassword(eye, eye.previousElementSibling.type === 'password');
  });
  form.addEventListener('input', (e) => e.target.closest('[data-field]')?.classList.remove('bad'));
  form.onsubmit = async (e) => {
    e.preventDefault();
    const bad = check();
    if (bad) return showError(form, ...bad);
    const button = $('.btn.wide', form);
    const errorBox = $('.form-error', form);
    errorBox.textContent = '';
    $$('.eye', form).forEach((eye) => showPassword(eye, false));
    button.disabled = true;
    try {
      await send();
    } catch (err) {
      button.disabled = false;
      const at = { login_taken: 'login', bad_code: 'code', wrong_password: 'password' }[err.code];
      if (!at || !showError(form, at, errorText(err))) errorBox.textContent = errorText(err);
    }
  };
}

// Скрипт Google грузится один раз на страницу, даже если форма входа появлялась уже несколько раз.
let gisReady = null;
function loadGis() {
  gisReady ??= new Promise((resolve, reject) => {
    if (window.google?.accounts?.id) return resolve();
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.defer = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('не удалось загрузить скрипт Google'));
    document.head.appendChild(s);
  });
  return gisReady;
}

// initialize() навсегда привязывает client_id к одному обработчику, а форм входа за сессию бывает
// несколько — поэтому меняем не его, а то, куда он передаёт результат.
let initializedFor = null;
let onGoogleCredential = null;
async function googleButton(container, clientId, onCredential) {
  await loadGis();
  if (initializedFor !== clientId) {
    google.accounts.id.initialize({ client_id: clientId, callback: (r) => onGoogleCredential?.(r.credential) });
    initializedFor = clientId;
  }
  onGoogleCredential = onCredential;
  container.innerHTML = '';
  google.accounts.id.renderButton(container, {
    theme: 'outline',
    size: 'large',
    text: 'continue_with',
    logo_alignment: 'center',
    locale: lang() === 'kk' ? 'kk' : 'ru',
    width: Math.min(400, container.parentElement.offsetWidth || 320),
  });
}

// Первый вход этим аккаунтом Google: нужно то же согласие, что и при обычной регистрации, а токен
// можно переслать ещё раз — в отличие от кода OAuth, он не одноразовый.
function googleConsentView(root, { credential, name }, onDone) {
  root.innerHTML = `
    <div class="auth">
      <h3>${esc(t('signUp'))}</h3>
      <form class="form" novalidate>
        ${field('name', t('fName'), 'maxlength="40" autocomplete="name"')}
        ${agreeBoxes()}
        <p class="form-error" role="alert"></p>
        <button class="btn wide">${esc(t('signUpButton'))}</button>
      </form>
    </div>`;
  const form = $('form', root);
  form.elements.name.value = name;
  bindForm(
    form,
    () => {
      if (form.elements.name.value.trim().length < 2) return ['name', t('e_name')];
      const missed = AGREE.find((n) => !form.elements[n].checked);
      return missed ? [missed, t('agreeNeeded')] : null;
    },
    async () => {
      const res = await api('/auth/google', { method: 'POST', body: { credential, consent: LEGAL_VERSION, name: form.elements.name.value.trim() } });
      setSession(res);
      toast(t('loggedIn'));
      onDone(res.user);
    }
  );
}

// Резервный код показывается один раз.
function codeView(root, code, onDone) {
  root.innerHTML = `
    <div class="auth code-view">
      <h3>${esc(t('codeTitle'))}</h3>
      <p>${esc(t('codeAbout'))}</p>
      <output class="backup-code">${esc(code)}</output>
      <button type="button" class="btn ghost wide" data-copy>${icon('copy')}${esc(t('copyCode'))}</button>
      <button type="button" class="btn wide" data-done>${esc(t('codeSaved'))}</button>
    </div>`;
  $('[data-copy]', root).onclick = async () => {
    try {
      await navigator.clipboard.writeText(code);
      toast(t('copied'));
    } catch {
      // без доступа к буферу выделяем код, чтобы скопировать вручную
      getSelection().selectAllChildren($('.backup-code', root));
    }
  };
  $('[data-done]', root).onclick = onDone;
}

export function authForm(root, { onDone, note = '', mode = 'login' }) {
  // Набранное остаётся при переключении между формами, в том числе имя, которого нет в форме входа.
  const typed = {};

  const draw = () => {
    const signup = mode === 'register';
    const recovering = mode === 'recover';
    const button = { login: 'signInButton', register: 'signUpButton', recover: 'recoverButton' }[mode];
    root.innerHTML = `
      <div class="auth">
        ${note ? `<p class="muted">${esc(note)}</p>` : ''}
        ${
          recovering
            ? `<p>${esc(t('recoverAbout'))}</p>`
            : `<div class="tabs-line" role="tablist">${[['login', 'signIn'], ['register', 'signUp']]
                .map(([id, key]) => `<button type="button" role="tab" data-mode="${id}" aria-selected="${mode === id}">${esc(t(key))}</button>`)
                .join('')}</div>`
        }
        <form class="form" novalidate>
          ${signup ? field('name', t('fName'), 'maxlength="40" autocomplete="name"') : ''}
          ${field(
            'login', t('fLogin'),
            'maxlength="24" autocomplete="username" autocapitalize="off" autocorrect="off" spellcheck="false"',
            signup ? t('loginRule') : ''
          )}
          ${
            recovering
              ? field('code', t('fCode'), 'maxlength="24" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" placeholder="XXXX-XXXX-XXXX-XXXX"')
              : ''
          }
          ${passwordField(
            'password', t(recovering ? 'fNewPassword' : 'fPassword'),
            mode === 'login' ? 'current-password' : 'new-password',
            mode === 'login' ? '' : t('passwordRule')
          )}
          ${signup ? agreeBoxes() : ''}
          ${mode === 'login' ? `<button type="button" class="link-btn forgot" data-mode="recover">${esc(t('forgot'))}</button>` : ''}
          <p class="form-error" role="alert"></p>
          <button class="btn wide">${esc(t(button))}</button>
          ${signup ? `<p class="muted small">${esc(t('codeLater'))}</p>` : ''}
          ${recovering ? `<button type="button" class="link-btn" data-mode="login">${esc(t('toSignIn'))}</button>` : ''}
        </form>
        ${recovering ? '' : '<div class="auth-google-slot"></div>'}
      </div>`;
    const form = $('form', root);
    if (!recovering) {
      config()
        .then((cfg) => {
          // кнопку не показываем, пока в настройках воркера не задан id клиента Google
          const slot = $('.auth-google-slot', root);
          if (!cfg.googleClientId || !root.isConnected || !slot) return;
          slot.innerHTML = `<div class="auth-google"><div class="auth-divider">${esc(t('orContinue'))}</div><div class="g-btn"><span class="g-face" aria-hidden="true"><svg viewBox="0 0 48 48" width="20" height="20" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.5 5.4 2.6 13.2l7.9 6.1C12.4 13.6 17.7 9.5 24 9.5z"/><path fill="#4285F4" d="M46.5 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.7c-.6 3-2.3 5.5-4.8 7.2l7.6 5.9c4.4-4.1 7-10.1 7-17.6z"/><path fill="#FBBC05" d="M10.5 28.7c-.5-1.5-.8-3-.8-4.7s.3-3.2.8-4.7l-7.9-6.1C.9 16.4 0 20.100 0 24s.9 7.600 2.600 10.800l7.900-6.100z"/><path fill="#34A853" d="M24 48c6.500 0 11.900-2.100 15.900-5.800l-7.600-5.900c-2.100 1.400-4.900 2.300-8.300 2.300-6.300 0-11.600-4.100-13.500-9.800l-7.900 6.100C6.500 42.600 14.600 48 24 48z"/></svg><span>${esc(t('googleContinue'))}</span></span><div class="g-real"></div></div><p class="muted small auth-legal">${esc(t('googleAuto'))}</p><p class="muted small auth-legal">${authLegalNote()}</p></div>`;
          googleButton($('.g-real', slot), cfg.googleClientId, (credential) => handleGoogleCredential(credential));
        })
        .catch(() => {});
    }
    for (const [name, value] of Object.entries(typed)) {
      const input = form.elements[name];
      if (input && input.type !== 'checkbox') input.value = value;
    }

    $$('[data-mode]', root).forEach((b) => {
      b.onclick = () => {
        if (b.dataset.mode === mode) return;
        mode = b.dataset.mode;
        Object.assign(typed, Object.fromEntries(new FormData(form)));
        draw();
      };
    });

    const value = (name) => form.elements[name]?.value.trim() ?? '';
    bindForm(
      form,
      () => {
        if (signup && value('name').length < 2) return ['name', t('e_name')];
        if (!LOGIN.test(value('login').toLowerCase())) return ['login', t('loginRule')];
        if (recovering && value('code').replace(/[^0-9a-z]/gi, '').length !== 16) return ['code', t('codeRule')];
        const { value: password } = form.elements.password;
        if (password.length < (mode === 'login' ? 1 : MIN)) return ['password', t('passwordRule')];
        if (mode !== 'login' && weakPassword(value('login').toLowerCase(), password)) return ['password', t('passwordWeak')];
        const missed = signup && AGREE.find((name) => !form.elements[name].checked);
        return missed ? [missed, t('agreeNeeded')] : null;
      },
      async () => {
        const login = value('login').toLowerCase();
        const key = await deriveKey(login, form.elements.password.value);
        const body = { login, key, name: value('name'), code: value('code') };
        if (signup) body.consent = LEGAL_VERSION;
        const res = await api(`/auth/${mode}`, { method: 'POST', body });
        setSession(res);
        if (res.code) return codeView(root, res.code, () => onDone(res.user));
        toast(t('loggedIn'));
        onDone(res.user);
      }
    );
  };

  async function handleGoogleCredential(credential) {
    try {
      const res = await api('/auth/google', { method: 'POST', body: { credential } });
      if (res.needsConsent) return googleConsentView(root, { credential, name: res.name }, onDone);
      setSession(res);
      toast(t('loggedIn'));
      onDone(res.user);
    } catch (e) {
      toast(errorText(e));
    }
  }

  draw();
}

// Смена пароля из профиля.
export function passwordSheet(user) {
  const s = sheet(
    `<form class="form" novalidate>
      <input type="text" autocomplete="username" value="${esc(user.login)}" hidden>
      ${passwordField('password', t('fOldPassword'), 'current-password')}
      ${passwordField('next', t('fNewPassword'), 'new-password', t('passwordRule'))}
      <p class="form-error" role="alert"></p>
      <button class="btn wide">${esc(t('changePassword'))}</button>
    </form>`,
    { title: t('changePassword') }
  );
  const form = $('form', s.body);
  const { password, next } = form.elements;
  bindForm(
    form,
    () => {
      if (!password.value) return ['password', t('enterPassword')];
      if (next.value.length < MIN) return ['next', t('passwordRule')];
      return weakPassword(user.login, next.value) ? ['next', t('passwordWeak')] : null;
    },
    async () => {
      const [key, newKey] = await Promise.all([deriveKey(user.login, password.value), deriveKey(user.login, next.value)]);
      await api('/auth/password', { method: 'POST', body: { key, newKey } });
      s.close();
      toast(t('passwordChanged'));
    }
  );
}

// Новый резервный код взамен прежнего.
export function codeSheet(user, onDone) {
  const s = sheet(
    `<form class="form" novalidate>
      <p>${esc(t(user.recovery ? 'codeReplace' : 'codeCreate'))}</p>
      <input type="text" autocomplete="username" value="${esc(user.login)}" hidden>
      ${passwordField('password', t('fPassword'), 'current-password')}
      <p class="form-error" role="alert"></p>
      <button class="btn wide">${esc(t('getCode'))}</button>
    </form>`,
    { title: t('codeTitle') }
  );
  const form = $('form', s.body);
  const { password } = form.elements;
  bindForm(
    form,
    () => (password.value ? null : ['password', t('enterPassword')]),
    async () => {
      const key = await deriveKey(user.login, password.value);
      const { code } = await api('/auth/code', { method: 'POST', body: { key } });
      codeView(s.body, code, () => {
        s.close();
        onDone();
      });
      $('h3', s.body).remove(); // заголовок уже есть у шторки
    }
  );
}

// Удаление аккаунта: предупреждение и текущий пароль.
export function deleteSheet(user, onDone) {
  const s = sheet(
    `<form class="form" novalidate>
      <p>${esc(t('deleteAbout'))}</p>
      ${user.google ? '' : `<input type="text" autocomplete="username" value="${esc(user.login)}" hidden>${passwordField('password', t('fPassword'), 'current-password')}`}
      <p class="form-error" role="alert"></p>
      <button class="btn wide danger">${esc(t('deleteForever'))}</button>
    </form>`,
    { title: t('deleteAccount') }
  );
  const form = s.body.querySelector('form');
  const password = form.elements.password;
  bindForm(
    form,
    () => (user.google || password.value ? null : ['password', t('enterPassword')]),
    async () => {
      // у вошедшего через Google нет пароля — подтверждать удаление нечем, сервер проверяет только сессию
      const body = user.google ? {} : { key: await deriveKey(user.login, password.value) };
      await api('/auth/delete', { method: 'POST', body });
      s.close();
      forgetAccount();
      toast(t('accountDeleted'));
      onDone();
    }
  );
}

// Выполняет действие, при необходимости сначала предложив войти.
export async function withAuth(note, action) {
  if (auth.signedIn()) {
    try {
      return await action();
    } catch (e) {
      if (e.code !== 'login_required') throw e;
    }
  }
  authSheet({ note, onDone: () => Promise.resolve(action()).catch((e) => toast(errorText(e))) });
}

export function authSheet({ onDone, note }) {
  const s = sheet('', { title: t('account') });
  authForm(s.body, {
    note,
    onDone: (user) => {
      s.close();
      onDone?.(user);
    },
  });
}

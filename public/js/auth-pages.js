'use strict';

const { api } = window.UCApi;
const { renderNavAuth } = window.UCCommon;

async function setupLogin() {
  const current = await renderNavAuth();
  const form = document.getElementById('login-form');
  if (!form) return;
  document.getElementById('auto-login-note').hidden = !(current && current.lanLogin);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('form-error');
    const okEl = document.getElementById('form-success');
    errEl.textContent = '';
    if (okEl) okEl.textContent = '';

    const username = form.elements.username.value.trim();
    const password = form.elements.password.value;

    try {
      await api('/api/auth/login', {
        method: 'POST',
        body: { username, password },
      });
      location.href = '/';
    } catch (err) {
      errEl.textContent = err.message;
    }
  });
}

/**
 * Offer LAN login: get a one-time challenge from this site, have the signer that
 * only the LAN can reach sign it, and send the signature back.
 */
async function setupLanLogin() {
  const box = document.getElementById('lan-login');
  if (!box) return;
  let config;
  try {
    config = await api('/api/auth/lan-login');
  } catch {
    return;
  }
  if (!config.enabled) return;
  box.hidden = false;
  const button = document.getElementById('btn-lan-login');
  const errEl = document.getElementById('lan-login-error');
  button.addEventListener('click', async () => {
    errEl.textContent = '';
    button.disabled = true;
    const stop = (text) => {
      errEl.textContent = text;
      button.disabled = false;
    };
    let challenge;
    try {
      ({ challenge } = await api('/api/auth/lan-login/challenge', { method: 'POST' }));
    } catch (err) {
      return stop(err.message);
    }
    let signature;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      // text/plain keeps this a simple request, with no CORS preflight
      const res = await fetch(config.url, {
        method: 'POST',
        body: challenge,
        credentials: 'omit',
        cache: 'no-store',
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) throw new Error(String(res.status));
      signature = (await res.text()).trim();
    } catch {
      return stop('LAN内サーバに接続できませんでした。LAN内の端末からアクセスしているか確認してください。');
    }
    try {
      await api('/api/auth/lan-login', { method: 'POST', body: { signature } });
      location.href = '/';
    } catch (err) {
      errEl.textContent = err.message;
      button.disabled = false;
    }
  });
}

async function setupRegister() {
  await renderNavAuth();
  const form = document.getElementById('register-form');
  if (!form) return;

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('form-error');
    const okEl = document.getElementById('form-success');
    errEl.textContent = '';
    okEl.textContent = '';

    const body = {
      email: form.elements.email.value.trim(),
      fullName: form.elements.fullName.value.trim(),
      affiliation: form.elements.affiliation.value.trim(),
      username: form.elements.username.value.trim(),
      password: form.elements.password.value,
      notifyEmail: form.elements.notifyEmail.checked,
    };

    if (form.elements.passwordConfirm.value !== body.password) {
      errEl.textContent = 'パスワードが一致しません';
      return;
    }

    try {
      const data = await api('/api/auth/register', { method: 'POST', body });
      form.reset();
      okEl.textContent =
        data.message ||
        '申請を受け付けました。管理者の承認後、メールで通知されます。';
    } catch (err) {
      errEl.textContent = err.message;
    }
  });
}

async function setupChangePassword() {
  await renderNavAuth();
  const form = document.getElementById('change-password-form');
  if (!form) return;

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('form-error');
    const okEl = document.getElementById('form-success');
    errEl.textContent = '';
    okEl.textContent = '';

    const currentPassword = form.elements.currentPassword.value;
    const newPassword = form.elements.newPassword.value;
    const newPasswordConfirm = form.elements.newPasswordConfirm.value;

    if (newPassword !== newPasswordConfirm) {
      errEl.textContent = '新しいパスワードが一致しません';
      return;
    }
    if (newPassword.length < 6) {
      errEl.textContent = '新しいパスワードは6文字以上で指定してください';
      return;
    }

    try {
      const data = await api('/api/auth/change-password', {
        method: 'POST',
        body: { currentPassword, newPassword },
      });
      form.reset();
      okEl.textContent = data.message || 'パスワードを変更しました';
    } catch (err) {
      errEl.textContent = err.message;
    }
  });
}

document.addEventListener('DOMContentLoaded', () => {
  if (document.getElementById('login-form')) {
    setupLogin();
    setupLanLogin();
  }
  if (document.getElementById('register-form')) setupRegister();
  if (document.getElementById('change-password-form')) setupChangePassword();
});

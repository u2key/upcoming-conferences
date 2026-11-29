(function(){ 'use strict';

if (window.self !== window.top) {
  // Only the main page has this id. Sub-pages are framed only when popups are
  // blocked, so they keep their header and their links stay in the frame.
  const siteHeader = document.getElementById("site-header");
  if (siteHeader) {
    document.addEventListener('click', function(e) {
      const link = e.target.closest('a');
      if (link && !link.hasAttribute('target')) {
        link.target = '_blank';
      }
    });
    siteHeader.style.display = 'none';
  }
  [].slice.call(document.querySelectorAll(".container")).forEach(e=>e.style.maxWidth='unset');
}

function sendWindowSize() {
  const height = document.documentElement.scrollHeight;
  const width = document.documentElement.scrollWidth;
  window.parent.postMessage({ frameHeight: height }, '*');
}
window.addEventListener("load", sendWindowSize);
window.addEventListener("resize", sendWindowSize);
if ('ResizeObserver' in window) {
  new ResizeObserver(sendWindowSize).observe(document.body);
}

/** Format ISO/date string for display (YYYY-MM-DD or empty). */
function formatDate(value) {
  if (!value) return '—';
  // Already date-only
  if (/^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toISOString().slice(0, 10);
}

/** Classify deadline relative to today. */
function deadlineClass(value) {
  if (!value) return 'unset';
  const day = value.slice(0, 10);
  const today = new Date();
  const t = today.toISOString().slice(0, 10);
  if (day < t) return 'passed';
  const soon = new Date(today);
  soon.setDate(soon.getDate() + 14);
  if (day <= soon.toISOString().slice(0, 10)) return 'soon';
  return '';
}

/**
 * Reload the page once at the next occurrence of `hourUTC:00` UTC, so that
 * date-relative UI (deadline highlighting, "ended" filtering) picks up the new
 * day even if the page is left open for a long time without a manual reload
 * or a data-driven Socket.io update. A full reload re-schedules the next one,
 * so a single setTimeout (well under its ~24.8-day cap) is enough.
 *
 * If `shouldDefer` is given and returns true at the scheduled time (e.g. a
 * form modal is open, so an in-flight save could be interrupted), the reload
 * is postponed and re-checked every `deferCheckMs` until it returns false.
 */
function scheduleDailyReload(hourUTC = 1, shouldDefer = null, deferCheckMs = 30000) {
  const now = new Date();
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hourUTC, 0, 0, 0));
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);

  function reloadWhenReady() {
    if (shouldDefer && shouldDefer()) {
      setTimeout(reloadWhenReady, deferCheckMs);
      return;
    }
    location.reload();
  }

  setTimeout(reloadWhenReady, next.getTime() - now.getTime());
}

function escapeHtml(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/* ---------- LAN login ---------- */

// Set on a computer once someone logs in there with the LAN button. Only such
// computers try to log in automatically: a public visitor's browser never
// contacts the LAN, so it never sees a local network permission prompt.
const LAN_DEVICE_KEY = 'uc-lan-device';
// Set in a tab after logging out there, so it doesn't log straight back in
const LAN_AUTO_OFF_KEY = 'uc-lan-auto-off';

function storageGet(storage, key) {
  try {
    return window[storage].getItem(key);
  } catch {
    return null; // storage can be refused, such as in a sandboxed iframe
  }
}

function storageSet(storage, key, value) {
  try {
    if (value === null) window[storage].removeItem(key);
    else window[storage].setItem(key, value);
  } catch {
    // nothing to remember then
  }
}

const isLanDevice = () => storageGet('localStorage', LAN_DEVICE_KEY) === '1';
const markLanDevice = () => storageSet('localStorage', LAN_DEVICE_KEY, '1');
const forgetLanDevice = () => storageSet('localStorage', LAN_DEVICE_KEY, null);
const pauseLanAutoLogin = () => storageSet('sessionStorage', LAN_AUTO_OFF_KEY, '1');

/**
 * Log in by LAN signature: get a one-time challenge from this site, have the
 * signer that only the LAN can reach sign it, and send the signature back.
 * Throws an Error whose message can be shown to the user.
 */
async function lanLoginFlow(signerTimeoutMs = 8000) {
  const { api } = window.UCApi;
  const config = await api('/api/auth/lan-login');
  if (!config.enabled) throw new Error('LAN内ログインは設定されていません');
  const { challenge } = await api('/api/auth/lan-login/challenge', { method: 'POST' });
  let signature;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), signerTimeoutMs);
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
    throw new Error('LAN内サーバに接続できませんでした。LAN内の端末からアクセスしているか確認してください。');
  }
  await api('/api/auth/lan-login', { method: 'POST', body: { signature } });
}

/**
 * On a LAN computer with no session, log in quietly before the page renders.
 * Gives up fast and silently, such as on a laptop taken home.
 */
async function tryAutoLanLogin() {
  if (!isLanDevice() || storageGet('sessionStorage', LAN_AUTO_OFF_KEY) === '1') return null;
  if (window.self !== window.top) return null; // embeds can't keep the session
  if (document.getElementById('login-form') || document.getElementById('register-form')) return null;
  try {
    await lanLoginFlow(2500);
    return await window.UCApi.getMe();
  } catch {
    return null;
  }
}

const THEME_BUTTON = '<button type="button" class="btn btn-ghost btn-sm" id="btn-theme"></button>';

/** Labelled with what a click switches to. */
function setupThemeButton() {
  const button = document.getElementById('btn-theme');
  if (!button) return;
  const label = () => {
    button.textContent = window.UCTheme.current() === 'dark' ? 'ライト表示' : 'ダーク表示';
  };
  label();
  button.addEventListener('click', () => {
    window.UCTheme.toggle();
    label();
  });
}

/**
 * Render nav auth state into #nav-auth element.
 */
async function renderNavAuth() {
  const el = document.getElementById('nav-auth');
  if (!el) return null;

  let user = null;
  try {
    user = await window.UCApi.getMe();
  } catch {
    user = null;
  }
  if (!user) user = await tryAutoLanLogin();

  if (!user) {
    document.body.dataset.role = 'viewer';
    el.innerHTML = `
      <a class="btn btn-secondary btn-sm" href="/login.html">ログイン</a>
      <a class="btn btn-sm" href="/register.html">アカウント申請</a>
      ${THEME_BUTTON}
    `;
    setupThemeButton();
    return null;
  }

  document.body.dataset.role = 'editor';
  const adminLink = user.isAdmin
    ? `<a class="btn btn-secondary btn-sm" href="/admin.html">管理コンソール</a>`
    : '';

  el.innerHTML = `
    <span class="nav-user">${escapeHtml(user.fullName || user.username)}
      ${user.lanLogin ? '<span class="badge badge-hidden">自動ログイン</span>' : ''}
      ${user.isAdmin ? '<span class="badge badge-pending">admin</span>' : ''}
    </span>
    ${adminLink}
    ${
      // A LAN auto-login is a shared account with no password to change. It
      // offers logging in as someone instead of logging out.
      user.lanLogin
        ? '<a class="btn btn-sm" href="/login.html">ログイン</a>'
        : `<a class="btn btn-sm" href="/password.html">パスワード変更</a>
    <button type="button" class="btn btn-ghost btn-sm" id="btn-logout">ログアウト</button>`
    }
    ${THEME_BUTTON}
  `;
  setupThemeButton();

  const logoutBtn = document.getElementById('btn-logout');
  if (logoutBtn) {
    logoutBtn.addEventListener('click', async () => {
      try {
        await window.UCApi.api('/api/auth/logout', { method: 'POST' });
      } catch {
        /* ignore */
      }
      pauseLanAutoLogin();
      location.href = '/';
    });
  }

  return user;
}

/**
 * Call `close` when a modal backdrop itself is clicked or tapped. The press must
 * also start there, so dragging a text selection out of a field doesn't count.
 */
function closeOnBackdropClick(backdrop, close) {
  let pressedBackdrop = false;
  backdrop.addEventListener('pointerdown', (e) => {
    pressedBackdrop = e.target === backdrop;
  });
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop && pressedBackdrop) close();
  });
}

window.UCCommon = {
  formatDate,
  deadlineClass,
  scheduleDailyReload,
  escapeHtml,
  renderNavAuth,
  closeOnBackdropClick,
  lanLoginFlow,
  isLanDevice,
  markLanDevice,
  forgetLanDevice,
  pauseLanAutoLogin,
};
})();

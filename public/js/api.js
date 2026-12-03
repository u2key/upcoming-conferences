(function(){ 'use strict';

/**
 * Thin fetch wrapper for JSON APIs (credentials included for session cookies).
 */
async function api(path, options = {}) {
  const opts = {
    credentials: 'same-origin',
    headers: {
      Accept: 'application/json',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
    ...options,
  };
  if (opts.body && typeof opts.body === 'object' && !(opts.body instanceof FormData)) {
    opts.body = JSON.stringify(opts.body);
  }

  const res = await fetch(path, opts);
  let data = null;
  const text = await res.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      // An HTML error page from the proxy (502, 504, ...) is not a message to show
      data = { error: `サーバーとの通信でエラーが発生しました（${res.status}${res.status === 504 ? '：応答待ちの時間切れ' : ''}）` };
    }
  }
  if (!res.ok) {
    const err = new Error((data && data.error) || res.statusText || 'Request failed');
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

async function getMe() {
  const data = await api('/api/auth/me');
  return data.user;
}

window.UCApi = { api, getMe };
})();

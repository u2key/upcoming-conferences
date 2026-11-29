'use strict';

const crypto = require('crypto');
const { getDb } = require('../db/database');
const users = require('./users');

/**
 * Login without a password for computers inside a LAN.
 *
 * An admin issues a credential: a random token whose SHA-256 hash is stored here,
 * downloaded once as a file and placed at a URL only the LAN can reach. The login
 * page's browser fetches that URL and sends the token. Whoever holds the token can
 * log in, so it only ever grants an editor account, and reissuing or revoking it
 * also ends the sessions it started (see isValidSession).
 */

const TOKEN_PREFIX = 'UCLAN1.';

const hash = (token) => crypto.createHash('sha256').update(token).digest('hex');

function fail(message, status) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function getRow() {
  return getDb().prepare('SELECT * FROM lan_login WHERE id = 1').get();
}

function validateUrl(value) {
  let url;
  try {
    url = new URL(String(value || '').trim());
  } catch {
    throw fail('配置先のURLを正しく入力してください', 400);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw fail('配置先のURLは http または https で始めてください', 400);
  }
  if (url.href.length > 500) throw fail('配置先のURLが長すぎます', 400);
  return url.href;
}

/** Only an active account without admin rights may be logged in this way. */
function eligibleUser(userId) {
  const user = users.findById(userId);
  if (!user || !user.isActive) throw fail('指定されたユーザが見つかりません', 404);
  if (user.isAdmin) throw fail('管理者アカウントは指定できません。編集者アカウントを指定してください', 400);
  return user;
}

/** For the login page: whether to offer LAN login, and where to fetch the credential. */
function publicConfig() {
  const row = getRow();
  return row ? { enabled: true, url: row.cred_url } : { enabled: false, url: '' };
}

/** For the admin console. Never includes the token or its hash. */
function getStatus() {
  const row = getRow();
  const candidates = users
    .listUsers()
    .filter((u) => u.isActive && !u.isAdmin)
    .map((u) => ({ id: u.id, username: u.username }));
  if (!row) return { enabled: false, candidates };
  const user = users.findById(row.user_id);
  return {
    enabled: true,
    url: row.cred_url,
    userId: row.user_id,
    username: user ? user.username : null,
    issuedAt: row.issued_at,
    lastUsedAt: row.last_used_at,
    candidates,
  };
}

/** Issue a new credential, replacing any earlier one. Returns the token, which is not kept. */
function issue({ userId, url, adminId }) {
  eligibleUser(userId);
  const credUrl = validateUrl(url);
  const token = TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
  // A fresh id per issue lets sessions from an earlier credential be recognised and ended
  const credentialId = crypto.randomBytes(16).toString('hex');
  getDb()
    .prepare(
      `INSERT OR REPLACE INTO lan_login (id, credential_id, user_id, token_hash, cred_url, issued_by, issued_at, last_used_at)
       VALUES (1, ?, ?, ?, ?, ?, datetime('now'), NULL)`
    )
    .run(credentialId, userId, hash(token), credUrl, adminId);
  return { token, status: getStatus() };
}

function updateUrl(url) {
  if (!getRow()) throw fail('認証情報が発行されていません', 404);
  getDb().prepare('UPDATE lan_login SET cred_url = ? WHERE id = 1').run(validateUrl(url));
  return getStatus();
}

function revoke() {
  getDb().prepare('DELETE FROM lan_login WHERE id = 1').run();
  return getStatus();
}

/** Check a token sent by the login page. Returns the user and the credential id to keep in the session. */
function login(token) {
  const row = getRow();
  const given = String(token || '').trim();
  const valid =
    row &&
    given.startsWith(TOKEN_PREFIX) &&
    crypto.timingSafeEqual(Buffer.from(hash(given), 'hex'), Buffer.from(row.token_hash, 'hex'));
  if (!valid) throw fail('LAN内ログイン用の認証情報が正しくありません', 401);
  const user = eligibleUser(row.user_id);
  getDb().prepare(`UPDATE lan_login SET last_used_at = datetime('now') WHERE id = 1`).run();
  return { user, credentialId: row.credential_id };
}

/**
 * Whether a session started by LAN login may continue: its credential must still be
 * the current one, for the same account, and that account must still not be an admin.
 */
function isValidSession(credentialId, user) {
  const row = getRow();
  return !!row && row.credential_id === credentialId && row.user_id === user.id && !user.isAdmin;
}

module.exports = { publicConfig, getStatus, issue, updateUrl, revoke, login, isValidSession, TOKEN_PREFIX };

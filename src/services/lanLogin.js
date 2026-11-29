'use strict';

const crypto = require('crypto');
const net = require('net');
const { getDb } = require('../db/database');
const users = require('./users');
const { RUNTIMES, message } = require('./lanSignerCode');

/**
 * Login without a password for computers inside a LAN, by signature.
 *
 * An admin issues a signer: code for PHP or Node.js holding a new Ed25519
 * private key, deployed on a server only the LAN can reach. Only the public key
 * is kept here. To log in, the browser gets a one-time challenge bound to its
 * session, has the LAN signer sign it, and sends back the signature.
 *
 * Whoever can reach the signer can log in, so it only ever grants an editor
 * account. Reissuing or revoking, or making the account an admin, ends the
 * sessions it started (see isValidSession).
 */

const CHALLENGE_TTL_MS = 60 * 1000;
/** Sessions from LAN login are shorter, since the computers are shared */
const SESSION_MAX_AGE_MS = 12 * 60 * 60 * 1000;

function fail(text, status) {
  const err = new Error(text);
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
    throw fail('LAN内サーバのURLを正しく入力してください', 400);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw fail('LAN内サーバのURLは http または https で始めてください', 400);
  }
  if (url.href.length > 500) throw fail('LAN内サーバのURLが長すぎます', 400);
  return url.href;
}

/** Client address ranges the signer answers, as normalized CIDRs. Empty means any. */
function parseCidrs(value) {
  const items = (Array.isArray(value) ? value : String(value || '').split(/[\s,]+/))
    .map((item) => String(item).trim())
    .filter(Boolean);
  if (items.length > 20) throw fail('接続元の範囲は20個までです', 400);
  return items.map((item) => {
    const m = /^([0-9a-fA-F:.]+)\/(\d{1,3})$/.exec(item);
    const family = m ? net.isIP(m[1]) : 0;
    const prefix = m ? parseInt(m[2], 10) : -1;
    if (!family || prefix > (family === 6 ? 128 : 32)) {
      throw fail(`接続元の範囲「${item}」は 192.168.0.0/16 のような形式で入力してください`, 400);
    }
    return `${m[1].toLowerCase()}/${prefix}`;
  });
}

function eligibleUser(userId) {
  const user = users.findById(userId);
  if (!user || !user.isActive) throw fail('指定されたユーザが見つかりません', 404);
  if (user.isAdmin) throw fail('管理者アカウントは指定できません。編集者アカウントを指定してください', 400);
  return user;
}

/** For the login page: whether to offer LAN login, and where the signer is. */
function publicConfig() {
  const row = getRow();
  return row ? { enabled: true, url: row.signer_url } : { enabled: false, url: '' };
}

/** For the admin console. Holds no secret: the private key is never stored. */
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
    url: row.signer_url,
    runtime: row.runtime,
    allowedCidrs: row.allowed_cidrs ? row.allowed_cidrs.split(',') : [],
    userId: row.user_id,
    username: user ? user.username : null,
    issuedAt: row.issued_at,
    lastUsedAt: row.last_used_at,
    candidates,
  };
}

/**
 * Issue a new signer, replacing any earlier one. Returns its code, which holds
 * the private key and is not kept here.
 * @param {string} origin this site's origin, the only one the signer answers in browsers
 */
function issue({ userId, url, runtime, allowedCidrs, origin, adminId }) {
  eligibleUser(userId);
  const signerUrl = validateUrl(url);
  if (!RUNTIMES[runtime]) throw fail('LAN内サーバの種類は PHP または Node.js を選んでください', 400);
  const cidrs = parseCidrs(allowedCidrs);
  const siteOrigin = new URL(origin).origin;

  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  const privateJwk = privateKey.export({ format: 'jwk' });
  // A fresh id per issue lets sessions from an earlier signer be recognised and ended
  const credentialId = crypto.randomBytes(16).toString('hex');
  getDb()
    .prepare(
      `INSERT OR REPLACE INTO lan_login
         (id, credential_id, user_id, public_key, runtime, signer_url, allowed_cidrs, issued_by, issued_at, last_used_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, datetime('now'), NULL)`
    )
    .run(credentialId, userId, privateJwk.x, runtime, signerUrl, cidrs.join(','), adminId);

  const { filename, render } = RUNTIMES[runtime];
  const issuedAt = new Date().toISOString().slice(0, 19).replace('T', ' ');
  return {
    filename,
    code: render({ credentialId, privateJwk, origin: siteOrigin, allowedCidrs: cidrs, issuedAt }),
    status: getStatus(),
  };
}

/** Where the signer is deployed can change without reissuing it. */
function updateUrl(url) {
  if (!getRow()) throw fail('LAN内サーバ用コードが発行されていません', 404);
  getDb().prepare('UPDATE lan_login SET signer_url = ? WHERE id = 1').run(validateUrl(url));
  return getStatus();
}

function revoke() {
  getDb().prepare('DELETE FROM lan_login WHERE id = 1').run();
  return getStatus();
}

/** Start a login: a challenge only this browser session can use, once, within a minute. */
function createChallenge(session) {
  if (!getRow()) throw fail('LAN内ログインは設定されていません', 404);
  const challenge = crypto.randomBytes(32).toString('hex');
  session.lanChallenge = { challenge, expiresAt: Date.now() + CHALLENGE_TTL_MS };
  return challenge;
}

/** Finish a login with the LAN signer's signature over this session's challenge. */
function login(session, signature, now = Date.now()) {
  const pending = session.lanChallenge;
  delete session.lanChallenge; // one try per challenge, whatever happens
  const row = getRow();
  if (!row) throw fail('LAN内ログインは設定されていません', 404);
  if (!pending || pending.expiresAt < now) {
    throw fail('時間切れです。もう一度ログインしてください', 401);
  }
  const sig = Buffer.from(String(signature || ''), 'base64');
  const publicKey = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: row.public_key }, format: 'jwk' });
  const valid =
    sig.length === 64 && crypto.verify(null, Buffer.from(message(row.credential_id, pending.challenge)), publicKey, sig);
  if (!valid) throw fail('LAN内サーバの署名を確認できませんでした', 401);
  const user = eligibleUser(row.user_id);
  getDb().prepare(`UPDATE lan_login SET last_used_at = datetime('now') WHERE id = 1`).run();
  return { user, credentialId: row.credential_id };
}

/**
 * Whether a session started by LAN login may continue: its signer must still be
 * the current one, for the same account, and that account must still not be an admin.
 */
function isValidSession(credentialId, user) {
  const row = getRow();
  return !!row && row.credential_id === credentialId && row.user_id === user.id && !user.isAdmin;
}

module.exports = {
  publicConfig,
  getStatus,
  issue,
  updateUrl,
  revoke,
  createChallenge,
  login,
  isValidSession,
  SESSION_MAX_AGE_MS,
};

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-lan-'));

process.env.DB_PATH = path.join(tmpDir, 'test.db');
process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = 'test-secret';
process.env.ADMIN_USERNAME = 'root';
process.env.ADMIN_PASSWORD = 'toor';
process.env.ADMIN_EMAIL = 'admin@test.local';
process.env.SMTP_HOST = ''; // never send real mail

const { server } = require('../src/server');
const { getDb, closeDb } = require('../src/db/database');

function request(method, urlPath, { body, cookie } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body != null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: server.address().port,
        path: urlPath,
        method,
        headers: {
          ...(payload
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {}),
          ...(cookie ? { Cookie: cookie } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const setCookie = res.headers['set-cookie'];
          resolve({
            status: res.statusCode,
            headers: res.headers,
            json: JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'),
            cookie: setCookie ? setCookie.map((c) => c.split(';')[0]).join('; ') : cookie,
          });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const URL_ON_LAN = 'https://www.ourslab.jp/uc.cred';

describe('LAN login', () => {
  let admin;
  let editorId;
  let otherEditorId;

  async function addUser(username) {
    const res = await request('POST', '/api/auth/register', {
      body: { email: `${username}@example.com`, fullName: username, affiliation: 'Lab', username, password: 'password1' },
    });
    const approved = await request('POST', `/api/admin/applications/${res.json.application.id}/approve`, { cookie: admin });
    return approved.json.user.id;
  }

  const issue = (userId, url = URL_ON_LAN) =>
    request('POST', '/api/admin/lan-login', { cookie: admin, body: { userId, url } });
  const lanLogin = (token) => request('POST', '/api/auth/lan-login', { body: { token } });
  const me = async (cookie) => (await request('GET', '/api/auth/me', { cookie })).json.user;

  before(async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    admin = (await request('POST', '/api/auth/login', { body: { username: 'root', password: 'toor' } })).cookie;
    editorId = await addUser('lab_pc');
    otherEditorId = await addUser('other_editor');
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('is off until an admin issues a credential', async () => {
    const config = await request('GET', '/api/auth/lan-login');
    assert.deepEqual(config.json, { enabled: false, url: '' });
    assert.equal((await lanLogin('UCLAN1.anything')).status, 401);
  });

  it('only admins can see, issue, change or revoke it', async () => {
    const editor = (await request('POST', '/api/auth/login', { body: { username: 'other_editor', password: 'password1' } })).cookie;
    for (const cookie of [undefined, editor]) {
      const expected = cookie ? 403 : 401;
      assert.equal((await request('GET', '/api/admin/lan-login', { cookie })).status, expected);
      assert.equal((await request('POST', '/api/admin/lan-login', { cookie, body: { userId: editorId, url: URL_ON_LAN } })).status, expected);
      assert.equal((await request('PUT', '/api/admin/lan-login/url', { cookie, body: { url: URL_ON_LAN } })).status, expected);
      assert.equal((await request('DELETE', '/api/admin/lan-login', { cookie })).status, expected);
    }
  });

  it('never targets an admin account and checks the URL', async () => {
    const status = await request('GET', '/api/admin/lan-login', { cookie: admin });
    assert.deepEqual(status.json.candidates.map((u) => u.username), ['lab_pc', 'other_editor']);
    assert.equal((await issue(1)).status, 400); // root
    assert.equal((await issue(9999)).status, 404);
    assert.equal((await issue(editorId, 'not a url')).status, 400);
    assert.equal((await issue(editorId, 'ftp://lan/uc.cred')).status, 400);
    assert.equal((await issue(editorId, 'javascript:alert(1)')).status, 400);
  });

  it('logs in as the editor with the issued token, which is stored only as a hash', async () => {
    const issued = await issue(editorId);
    assert.equal(issued.status, 200);
    assert.equal(issued.headers['cache-control'], 'no-store');
    const { token } = issued.json;
    assert.match(token, /^UCLAN1\.[A-Za-z0-9_-]{43}$/);
    assert.ok(!JSON.stringify(getDb().prepare('SELECT * FROM lan_login').all()).includes(token.slice(7)));
    assert.equal(issued.json.status.username, 'lab_pc');

    const config = await request('GET', '/api/auth/lan-login');
    assert.deepEqual(config.json, { enabled: true, url: URL_ON_LAN });
    assert.equal(config.headers['cache-control'], 'no-store');

    const res = await lanLogin(`  ${token}\n`); // as read from a file
    assert.equal(res.status, 200);
    assert.equal(res.json.user.username, 'lab_pc');
    const user = await me(res.cookie);
    assert.equal(user.username, 'lab_pc');
    assert.equal(user.lanLogin, true);
    assert.equal(user.isAdmin, false);

    // An editor can edit, not do admin things
    const created = await request('POST', '/api/conferences', { cookie: res.cookie, body: { name: 'From LAN', type: 'domestic' } });
    assert.equal(created.status, 201);
    assert.equal(created.json.conference.createdBy, editorId);
    assert.equal((await request('POST', `/api/conferences/${created.json.conference.id}/hide`, { cookie: res.cookie })).status, 403);
    assert.equal((await request('GET', '/api/admin/users', { cookie: res.cookie })).status, 403);

    assert.ok((await request('GET', '/api/admin/lan-login', { cookie: admin })).json.lastUsedAt);
  });

  it('refuses wrong tokens', async () => {
    const { token } = (await issue(editorId)).json;
    for (const wrong of ['', 'UCLAN1.', token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A'), token.slice(7), 'x'.repeat(2000)]) {
      assert.equal((await lanLogin(wrong)).status, 401, wrong.slice(0, 20));
    }
    assert.equal((await request('POST', '/api/auth/lan-login', { body: {} })).status, 401);
  });

  it('starts a new session instead of keeping one from before login', async () => {
    const { token } = (await issue(editorId)).json;
    const anon = await request('GET', '/api/auth/lan-login');
    const res = await request('POST', '/api/auth/lan-login', { body: { token }, cookie: anon.cookie || 'connect.sid=s%3Afixed.x' });
    assert.ok(res.headers['set-cookie']);
    assert.notEqual(res.cookie, 'connect.sid=s%3Afixed.x');
  });

  it('reissuing ends the old token and every session it started', async () => {
    const first = (await issue(editorId)).json.token;
    const session = (await lanLogin(first)).cookie;
    assert.equal((await me(session)).username, 'lab_pc');

    const second = (await issue(editorId)).json.token;
    assert.notEqual(second, first);
    assert.equal((await lanLogin(first)).status, 401);
    assert.equal(await me(session), null);
    assert.equal((await lanLogin(second)).status, 200);
  });

  it('switching the account ends sessions of the previous one', async () => {
    const token = (await issue(editorId)).json.token;
    const session = (await lanLogin(token)).cookie;
    const next = (await issue(otherEditorId)).json.token;
    assert.equal(await me(session), null);
    assert.equal((await me((await lanLogin(next)).cookie)).username, 'other_editor');
  });

  it('changing the URL keeps the token working', async () => {
    const token = (await issue(editorId)).json.token;
    const session = (await lanLogin(token)).cookie;
    const changed = await request('PUT', '/api/admin/lan-login/url', { cookie: admin, body: { url: 'https://lan.example/x.cred' } });
    assert.equal(changed.json.url, 'https://lan.example/x.cred');
    assert.equal((await request('GET', '/api/auth/lan-login')).json.url, 'https://lan.example/x.cred');
    assert.equal((await me(session)).username, 'lab_pc');
    assert.equal((await lanLogin(token)).status, 200);
  });

  it('an account that became an admin can no longer be used, even mid-session', async () => {
    const token = (await issue(editorId)).json.token;
    const session = (await lanLogin(token)).cookie;
    await request('POST', `/api/admin/users/${editorId}/admin`, { cookie: admin, body: { isAdmin: true } });
    assert.equal(await me(session), null);
    assert.equal((await lanLogin(token)).status, 400);
    await request('POST', `/api/admin/users/${editorId}/admin`, { cookie: admin, body: { isAdmin: false } });
  });

  it('a deactivated account cannot be used', async () => {
    const token = (await issue(editorId)).json.token;
    getDb().prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(editorId);
    assert.equal((await lanLogin(token)).status, 404);
    getDb().prepare('UPDATE users SET is_active = 1 WHERE id = ?').run(editorId);
  });

  it('revoking turns it off and ends its sessions; password logins are untouched', async () => {
    const token = (await issue(editorId)).json.token;
    const session = (await lanLogin(token)).cookie;
    const passwordSession = (await request('POST', '/api/auth/login', { body: { username: 'lab_pc', password: 'password1' } })).cookie;

    const revoked = await request('DELETE', '/api/admin/lan-login', { cookie: admin });
    assert.equal(revoked.json.enabled, false);
    assert.equal((await lanLogin(token)).status, 401);
    assert.equal(await me(session), null);
    assert.equal((await me(passwordSession)).username, 'lab_pc');
    assert.equal((await me(passwordSession)).lanLogin, false);
    assert.deepEqual((await request('GET', '/api/auth/lan-login')).json, { enabled: false, url: '' });
    assert.equal((await request('PUT', '/api/admin/lan-login/url', { cookie: admin, body: { url: URL_ON_LAN } })).status, 404);
  });
});

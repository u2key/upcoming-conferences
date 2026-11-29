'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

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
const lanLogin = require('../src/services/lanLogin');

function call(port, method, urlPath, { body, cookie, headers = {}, raw = false } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : raw ? String(body) : JSON.stringify(body);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers: {
          ...(payload
            ? { 'Content-Type': raw ? 'text/plain' : 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {}),
          ...(cookie ? { Cookie: cookie } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          const setCookie = res.headers['set-cookie'];
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text,
            json,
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

const request = (method, urlPath, opts) => call(server.address().port, method, urlPath, opts);
const ORIGIN = () => `http://127.0.0.1:${server.address().port}`;
const SIGNER_URL = 'https://www.ourslab.jp/uc-lan';

/** Run a generated Node signer; resolves with its port and a stop function. */
function startNodeSigner(code) {
  const file = path.join(tmpDir, `signer-${crypto.randomBytes(4).toString('hex')}.js`);
  fs.writeFileSync(file, code);
  const child = spawn(process.execPath, [file], { env: { PORT: '0', HOST: '127.0.0.1' } });
  return new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (d) => {
      out += d;
      const m = /listening on .*:(\d+)/.exec(out);
      if (m) resolve({ port: parseInt(m[1], 10), stop: () => child.kill() });
    });
    child.stderr.on('data', (d) => reject(new Error(String(d))));
    child.on('exit', (c) => reject(new Error(`signer exited ${c}`)));
  });
}

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

describe('LAN login by signature', () => {
  let admin;
  let editorId;
  let otherEditorId;
  const signers = [];

  async function addUser(username) {
    const res = await request('POST', '/api/auth/register', {
      body: { email: `${username}@example.com`, fullName: username, affiliation: 'Lab', username, password: 'password1' },
    });
    const approved = await request('POST', `/api/admin/applications/${res.json.application.id}/approve`, { cookie: admin });
    return approved.json.user.id;
  }

  const issue = (body) =>
    request('POST', '/api/admin/lan-login', {
      cookie: admin,
      body: { userId: editorId, url: SIGNER_URL, runtime: 'node', allowedCidrs: '', ...body },
    });

  async function issueNode(body) {
    const res = await issue(body);
    assert.equal(res.status, 200, res.text);
    const signer = await startNodeSigner(res.json.code);
    signers.push(signer);
    return { ...signer, code: res.json.code };
  }

  /** What the login page does. Returns the response of the final step. */
  async function loginVia(signerPort, { cookie, origin = ORIGIN() } = {}) {
    const ch = await request('POST', '/api/auth/lan-login/challenge', { cookie });
    assert.equal(ch.status, 200, ch.text);
    const signed = await call(signerPort, 'POST', '/', { body: ch.json.challenge, raw: true, headers: { Origin: origin } });
    assert.equal(signed.status, 200, signed.text);
    return request('POST', '/api/auth/lan-login', { cookie: ch.cookie, body: { signature: signed.text } });
  }

  const me = async (cookie) => (await request('GET', '/api/auth/me', { cookie })).json.user;

  before(async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    admin = (await request('POST', '/api/auth/login', { body: { username: 'root', password: 'toor' } })).cookie;
    editorId = await addUser('lab_pc');
    otherEditorId = await addUser('other_editor');
  });

  after(async () => {
    signers.forEach((s) => s.stop());
    await new Promise((resolve) => server.close(resolve));
    closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('is off until an admin issues a signer', async () => {
    assert.deepEqual((await request('GET', '/api/auth/lan-login')).json, { enabled: false, url: '' });
    assert.equal((await request('POST', '/api/auth/lan-login/challenge')).status, 404);
  });

  it('only admins can see, issue, change or revoke it', async () => {
    const editor = (await request('POST', '/api/auth/login', { body: { username: 'other_editor', password: 'password1' } })).cookie;
    for (const cookie of [undefined, editor]) {
      const expected = cookie ? 403 : 401;
      assert.equal((await request('GET', '/api/admin/lan-login', { cookie })).status, expected);
      assert.equal((await request('POST', '/api/admin/lan-login', { cookie, body: { userId: editorId, url: SIGNER_URL, runtime: 'node' } })).status, expected);
      assert.equal((await request('PUT', '/api/admin/lan-login/url', { cookie, body: { url: SIGNER_URL } })).status, expected);
      assert.equal((await request('DELETE', '/api/admin/lan-login', { cookie })).status, expected);
    }
  });

  it('validates the account, URL, runtime and address ranges', async () => {
    assert.equal((await issue({ userId: 1 })).status, 400); // root is an admin
    assert.equal((await issue({ userId: 9999 })).status, 404);
    assert.equal((await issue({ url: 'not a url' })).status, 400);
    assert.equal((await issue({ url: 'javascript:alert(1)' })).status, 400);
    assert.equal((await issue({ runtime: 'python' })).status, 400);
    for (const bad of ['10.0.0.0', '10.0.0.0/33', 'fe80::/129', 'abc/8', "1.2.3.4/8'"]) {
      assert.equal((await issue({ allowedCidrs: bad })).status, 400, bad);
    }
    const ok = await issue({ allowedCidrs: '192.168.0.0/16, 10.0.0.0/8\nFD00::/8' });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json.status.allowedCidrs, ['192.168.0.0/16', '10.0.0.0/8', 'fd00::/8']);
  });

  it('logs in through a running Node signer, storing only the public key', async () => {
    const { port, code } = await issueNode();
    const row = getDb().prepare('SELECT * FROM lan_login').get();
    const d = /"d": "([^"]+)"/.exec(code)[1];
    assert.ok(!JSON.stringify(row).includes(d), 'private key must not be stored');
    assert.equal(row.public_key, /"x": "([^"]+)"/.exec(code)[1]);

    const health = await call(port, 'GET', '/');
    assert.deepEqual(health.json, { service: 'uc-lan-signer', ok: true });

    const res = await loginVia(port);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.user.username, 'lab_pc');
    const user = await me(res.cookie);
    assert.equal(user.lanLogin, true);
    assert.equal(user.isAdmin, false);

    // A LAN session ends after 12 hours
    const expires = /Expires=([^;]+)/.exec(res.headers['set-cookie'].join(';'))[1];
    const hours = (Date.parse(expires) - Date.now()) / 3600000;
    assert.ok(hours > 11.9 && hours <= 12, `session lasts ${hours} hours`);

    // Editor rights only
    const created = await request('POST', '/api/conferences', { cookie: res.cookie, body: { name: 'From LAN', type: 'domestic' } });
    assert.equal(created.status, 201);
    assert.equal((await request('GET', '/api/admin/users', { cookie: res.cookie })).status, 403);
    assert.ok((await request('GET', '/api/admin/lan-login', { cookie: admin })).json.lastUsedAt);
  });

  it('a challenge works once, only in the session that asked for it, and only for a minute', async () => {
    const { port } = await issueNode();
    const ch = await request('POST', '/api/auth/lan-login/challenge');
    const sig = (await call(port, 'POST', '/', { body: ch.json.challenge, raw: true })).text;

    // Another browser can't use it
    const other = await request('POST', '/api/auth/lan-login/challenge');
    assert.equal((await request('POST', '/api/auth/lan-login', { cookie: other.cookie, body: { signature: sig } })).status, 401);
    assert.equal((await request('POST', '/api/auth/lan-login', { body: { signature: sig } })).status, 401);

    // A failed try uses up the challenge too
    assert.equal((await request('POST', '/api/auth/lan-login', { cookie: ch.cookie, body: { signature: 'AAAA' } })).status, 401);
    assert.equal((await request('POST', '/api/auth/lan-login', { cookie: ch.cookie, body: { signature: sig } })).status, 401);

    // Success can't be replayed
    const fresh = await request('POST', '/api/auth/lan-login/challenge');
    const freshSig = (await call(port, 'POST', '/', { body: fresh.json.challenge, raw: true })).text;
    assert.equal((await request('POST', '/api/auth/lan-login', { cookie: fresh.cookie, body: { signature: freshSig } })).status, 200);
    assert.equal((await request('POST', '/api/auth/lan-login', { cookie: fresh.cookie, body: { signature: freshSig } })).status, 401);

    // Expiry
    const session = {};
    const challenge = lanLogin.createChallenge(session);
    const late = (await call(port, 'POST', '/', { body: challenge, raw: true })).text;
    assert.throws(() => lanLogin.login({ ...session }, late, Date.now() + 61 * 1000), { status: 401 });
    assert.equal(lanLogin.login({ ...session }, late).user.username, 'lab_pc');
  });

  it('the signer refuses other sites, malformed challenges and unknown methods', async () => {
    const { port } = await issueNode();
    const good = '0'.repeat(64);
    assert.equal((await call(port, 'POST', '/', { body: good, raw: true, headers: { Origin: 'https://evil.example' } })).status, 403);
    for (const bad of ['', 'xyz', good + '0', good.toUpperCase().replace(/0/g, 'A'), 'UCLAN2\n' + good]) {
      assert.equal((await call(port, 'POST', '/', { body: bad, raw: true })).status, 400, JSON.stringify(bad));
    }
    assert.equal((await call(port, 'PUT', '/', { body: good, raw: true })).status, 405);

    // CORS only for this site
    const mine = await call(port, 'POST', '/', { body: good, raw: true, headers: { Origin: ORIGIN() } });
    assert.equal(mine.headers['access-control-allow-origin'], ORIGIN());
    const pre = await call(port, 'OPTIONS', '/', { headers: { Origin: 'https://evil.example' } });
    assert.equal(pre.headers['access-control-allow-origin'], undefined);
  });

  it('the signer answers only the allowed address ranges', async () => {
    const outside = await issueNode({ allowedCidrs: '10.0.0.0/8' });
    assert.equal((await call(outside.port, 'POST', '/', { body: '0'.repeat(64), raw: true })).status, 403);
    assert.equal((await call(outside.port, 'GET', '/')).status, 403);
    // Behind a reverse proxy on the same host, the forwarded address counts
    assert.equal((await call(outside.port, 'GET', '/', { headers: { 'X-Real-IP': '10.1.2.3' } })).status, 200);
    assert.equal((await call(outside.port, 'GET', '/', { headers: { 'X-Forwarded-For': '8.8.8.8, 10.1.2.3' } })).status, 403);

    const inside = await issueNode({ allowedCidrs: '127.0.0.0/8, ::1/128' });
    assert.equal((await loginVia(inside.port)).status, 200);
  });

  it('reissuing makes the old signer useless and ends its sessions', async () => {
    const first = await issueNode();
    const session = (await loginVia(first.port)).cookie;
    assert.equal((await me(session)).username, 'lab_pc');

    const second = await issueNode();
    assert.equal(await me(session), null);
    const stale = await request('POST', '/api/auth/lan-login/challenge');
    const staleSig = (await call(first.port, 'POST', '/', { body: stale.json.challenge, raw: true })).text;
    assert.equal((await request('POST', '/api/auth/lan-login', { cookie: stale.cookie, body: { signature: staleSig } })).status, 401);
    assert.equal((await loginVia(second.port)).status, 200);
  });

  it('switching the account ends sessions of the previous one', async () => {
    const first = await issueNode();
    const session = (await loginVia(first.port)).cookie;
    const next = await issueNode({ userId: otherEditorId });
    assert.equal(await me(session), null);
    assert.equal((await me((await loginVia(next.port)).cookie)).username, 'other_editor');
  });

  it('changing the URL keeps the signer working', async () => {
    const { port } = await issueNode();
    const session = (await loginVia(port)).cookie;
    const changed = await request('PUT', '/api/admin/lan-login/url', { cookie: admin, body: { url: 'https://lan.example/x' } });
    assert.equal(changed.json.url, 'https://lan.example/x');
    assert.equal((await request('GET', '/api/auth/lan-login')).json.url, 'https://lan.example/x');
    assert.equal((await me(session)).username, 'lab_pc');
    assert.equal((await loginVia(port)).status, 200);
  });

  it('an account that became an admin or was deactivated can no longer be used', async () => {
    const { port } = await issueNode();
    const session = (await loginVia(port)).cookie;
    await request('POST', `/api/admin/users/${editorId}/admin`, { cookie: admin, body: { isAdmin: true } });
    assert.equal(await me(session), null);
    assert.equal((await loginVia(port)).status, 400);
    await request('POST', `/api/admin/users/${editorId}/admin`, { cookie: admin, body: { isAdmin: false } });

    getDb().prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(editorId);
    assert.equal((await loginVia(port)).status, 404);
    getDb().prepare('UPDATE users SET is_active = 1 WHERE id = ?').run(editorId);
  });

  it('logging in with a password from an auto-logged-in browser switches account', async () => {
    const { port } = await issueNode();
    const lan = await loginVia(port);
    assert.equal((await me(lan.cookie)).lanLogin, true);

    const switched = await request('POST', '/api/auth/login', {
      cookie: lan.cookie,
      body: { username: 'other_editor', password: 'password1' },
    });
    assert.equal(switched.status, 200);
    assert.notEqual(switched.cookie, lan.cookie, 'a new session id');
    const user = await me(switched.cookie);
    assert.equal(user.username, 'other_editor');
    assert.equal(user.lanLogin, false);
    // Still logged in on later requests, and with the normal session length
    assert.equal((await me(switched.cookie)).username, 'other_editor');
    const expires = /Expires=([^;]+)/.exec(switched.headers['set-cookie'].join(';'))[1];
    assert.ok((Date.parse(expires) - Date.now()) / 86400000 > 6.9);
    // The old auto-login session is gone
    assert.equal(await me(lan.cookie), null);
  });

  it('revoking turns it off and ends its sessions; password logins are untouched', async () => {
    const { port } = await issueNode();
    const session = (await loginVia(port)).cookie;
    const passwordSession = (await request('POST', '/api/auth/login', { body: { username: 'lab_pc', password: 'password1' } })).cookie;

    assert.equal((await request('DELETE', '/api/admin/lan-login', { cookie: admin })).json.enabled, false);
    assert.equal(await me(session), null);
    assert.equal((await me(passwordSession)).lanLogin, false);
    assert.equal((await request('POST', '/api/auth/lan-login/challenge')).status, 404);
    assert.deepEqual((await request('GET', '/api/auth/lan-login')).json, { enabled: false, url: '' });
  });

  it('the PHP signer embeds the same key pair', async () => {
    const res = await issue({ runtime: 'php', allowedCidrs: '192.168.0.0/16' });
    assert.equal(res.json.filename, 'uc-lan.php');
    const code = res.json.code;
    assert.ok(code.startsWith('<?php'));
    const seed = Buffer.from(/\$UC_SEED = '([^']+)'/.exec(code)[1], 'base64');
    assert.equal(seed.length, 32);
    // Derive the public key from the seed the PHP code holds
    const key = crypto.createPrivateKey({
      key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
      format: 'der',
      type: 'pkcs8',
    });
    assert.equal(key.export({ format: 'jwk' }).x, getDb().prepare('SELECT public_key FROM lan_login').get().public_key);
    assert.match(code, new RegExp(`\\$UC_ORIGIN = '${ORIGIN()}'`));
    assert.match(code, /\$UC_ALLOWED_CIDRS = array\('192\.168\.0\.0\/16'\)/);
  });

  // Runs only where PHP with sodium is installed; development had none
  const php = spawnSync('php', ['-r', 'echo function_exists("sodium_crypto_sign_detached") ? "yes" : "no";']);
  const phpReady = !php.error && String(php.stdout) === 'yes';
  it('logs in through a running PHP signer', { skip: phpReady ? false : 'php with sodium is not installed' }, async () => {
    const res = await issue({ runtime: 'php', allowedCidrs: '127.0.0.0/8' });
    const dir = fs.mkdtempSync(path.join(tmpDir, 'php-'));
    fs.writeFileSync(path.join(dir, 'uc-lan.php'), res.json.code);
    assert.equal(spawnSync('php', ['-l', path.join(dir, 'uc-lan.php')]).status, 0);
    const port = await freePort();
    const child = spawn('php', ['-S', `127.0.0.1:${port}`, '-t', dir]);
    try {
      await new Promise((r) => setTimeout(r, 500));
      const health = await call(port, 'GET', '/uc-lan.php');
      assert.deepEqual(health.json, { service: 'uc-lan-signer', ok: true });
      assert.equal((await call(port, 'POST', '/uc-lan.php', { body: '0'.repeat(64), raw: true, headers: { Origin: 'https://evil.example' } })).status, 403);
      const ch = await request('POST', '/api/auth/lan-login/challenge');
      const signed = await call(port, 'POST', '/uc-lan.php', { body: ch.json.challenge, raw: true, headers: { Origin: ORIGIN() } });
      assert.equal(signed.headers['access-control-allow-origin'], ORIGIN());
      const login = await request('POST', '/api/auth/lan-login', { cookie: ch.cookie, body: { signature: signed.text } });
      assert.equal(login.status, 200, login.text);
      assert.equal(signed.headers['cache-control'], 'no-store');
      for (const bad of ['', 'xyz', '0'.repeat(65)]) {
        assert.equal((await call(port, 'POST', '/uc-lan.php', { body: bad, raw: true })).status, 400, bad);
      }
      assert.equal((await call(port, 'PUT', '/uc-lan.php', { body: '0'.repeat(64), raw: true })).status, 405);
    } finally {
      child.kill();
    }

    // Outside the allowed ranges, the PHP signer refuses, for IPv4 and IPv6 ranges alike
    for (const cidrs of ['10.0.0.0/8', '10.0.0.0/8, fd00::/8', '127.0.0.2/32']) {
      const res2 = await issue({ runtime: 'php', allowedCidrs: cidrs });
      const dir2 = fs.mkdtempSync(path.join(tmpDir, 'php-'));
      fs.writeFileSync(path.join(dir2, 'uc-lan.php'), res2.json.code);
      const port2 = await freePort();
      const child2 = spawn('php', ['-S', `127.0.0.1:${port2}`, '-t', dir2]);
      try {
        await new Promise((r) => setTimeout(r, 500));
        assert.equal((await call(port2, 'GET', '/uc-lan.php')).status, 403, cidrs);
        assert.equal((await call(port2, 'POST', '/uc-lan.php', { body: '0'.repeat(64), raw: true })).status, 403, cidrs);
      } finally {
        child2.kill();
      }
    }
    // A /31 boundary inside the last byte
    const res3 = await issue({ runtime: 'php', allowedCidrs: '127.0.0.0/31' });
    const dir3 = fs.mkdtempSync(path.join(tmpDir, 'php-'));
    fs.writeFileSync(path.join(dir3, 'uc-lan.php'), res3.json.code);
    const port3 = await freePort();
    const child3 = spawn('php', ['-S', `127.0.0.1:${port3}`, '-t', dir3]);
    try {
      await new Promise((r) => setTimeout(r, 500));
      assert.equal((await call(port3, 'GET', '/uc-lan.php')).status, 200);
    } finally {
      child3.kill();
    }
  });
});

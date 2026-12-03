'use strict';

/**
 * Fetch pages on behalf of the server without letting a URL reach the lab's own
 * network. Conference websites are typed in by users, so a URL could point at
 * an internal host (SSRF). Every address is checked after DNS resolution, at
 * connect time and again on each redirect, which also defeats DNS rebinding.
 */

const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');
const config = require('../config');

const USER_AGENT_NAME = 'UpcomingConferencesBot';

const blocked = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
]) {
  blocked.addSubnet(address, prefix, 'ipv4');
}
for (const [address, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['2001:db8::', 32],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
]) {
  blocked.addSubnet(address, prefix, 'ipv6');
}

/** Whether an IP address belongs to a private, local or reserved range. */
function isBlockedAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return blocked.check(address, 'ipv4');
  if (family === 6) {
    // IPv4-mapped IPv6 (::ffff:10.0.0.1) reaches the IPv4 address
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped) return blocked.check(mapped[1], 'ipv4');
    return blocked.check(address, 'ipv6');
  }
  return true;
}

function blockedError() {
  const err = new Error('内部ネットワークのアドレスには接続できません');
  err.code = 'EBLOCKED';
  return err;
}

/** Tests talk to a local server, so they may lift the check. Never honored outside tests. */
const testAllowsPrivate = () =>
  process.env.NODE_ENV === 'test' && process.env.UC_TEST_ALLOW_PRIVATE_FETCH === '1';

function guardedLookup(allowPrivate) {
  return (hostname, options, callback) => {
    dns.lookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
      if (err) return callback(err);
      if (!allowPrivate && addresses.some((a) => isBlockedAddress(a.address))) {
        return callback(blockedError());
      }
      if (options && options.all) return callback(null, addresses);
      return callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

function charsetOf(contentType, head) {
  const fromHeader = /charset=["']?([\w-]+)/i.exec(contentType || '');
  if (fromHeader) return fromHeader[1];
  const fromMeta = /<meta[^>]+charset=["']?([\w-]+)/i.exec(head);
  return fromMeta ? fromMeta[1] : 'utf-8';
}

function decode(buffer, contentType) {
  const label = charsetOf(contentType, buffer.subarray(0, 4096).toString('latin1'));
  try {
    return new TextDecoder(label).decode(buffer);
  } catch {
    return new TextDecoder('utf-8').decode(buffer);
  }
}

function requestOnce(url, { allowPrivate, timeoutMs, maxBytes, accept }) {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(
      url,
      {
        method: 'GET',
        lookup: guardedLookup(allowPrivate),
        timeout: timeoutMs,
        headers: {
          'User-Agent': `${USER_AGENT_NAME}/1.0 (+${config.appBaseUrl}/api.html)`,
          Accept: accept,
          'Accept-Language': 'ja,en;q=0.8',
        },
      },
      (res) => {
        const status = res.statusCode;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          return resolve({ status, location: res.headers.location });
        }
        const contentType = res.headers['content-type'] || '';
        if (!/^(text\/(html|plain)|application\/xhtml\+xml)/i.test(contentType)) {
          res.resume();
          return resolve({ status, contentType, text: '' });
        }
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > maxBytes) {
            res.destroy(); // keep what arrived; pages rarely need more
            return;
          }
          chunks.push(chunk);
        });
        const done = () => resolve({ status, contentType, text: decode(Buffer.concat(chunks), contentType) });
        res.on('end', done);
        res.on('close', done);
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error('タイムアウトしました')));
    req.on('error', reject);
    req.end();
  });
}

/**
 * GET a text page. Only http(s) on default ports, at most a few redirects,
 * bounded in time and size. Resolves { status, url, text }; text is empty for
 * non-text responses.
 */
async function fetchText(
  input,
  {
    allowPrivate = testAllowsPrivate(),
    timeoutMs = 10000,
    maxBytes = 2 * 1024 * 1024,
    maxRedirects = 3,
    accept = 'text/html,application/xhtml+xml,text/plain;q=0.8',
  } = {}
) {
  let url = new URL(input);
  for (let hop = 0; ; hop += 1) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('http または https のURLのみ取得できます');
    if (url.username || url.password) throw new Error('認証情報を含むURLは取得できません');
    if (url.port && !['80', '443'].includes(url.port) && !allowPrivate) throw new Error('標準以外のポートには接続できません');
    // An IP literal skips DNS, so check it here as well
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host) && !allowPrivate && isBlockedAddress(host)) throw blockedError();

    const res = await requestOnce(url, { allowPrivate, timeoutMs, maxBytes, accept });
    if (!res.location) return { status: res.status, url: url.href, text: res.text };
    if (hop >= maxRedirects) throw new Error('リダイレクトが多すぎます');
    url = new URL(res.location, url);
  }
}

/** Readable text of an HTML page, for reading by people or a model. */
function htmlToText(html) {
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return String(html)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|iframe)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6]|\/section|\/article|\/table|\/dt|\/dd)\b[^>]*>/gi, '\n')
    .replace(/<\/t[dh]\s*>/gi, '\t')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code) => {
      if (code[0] === '#') {
        const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
        return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ' ';
      }
      return entities[code.toLowerCase()] ?? m;
    })
    .split('\n')
    .map((line) => line.replace(/[ \t 　]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

/** Links in an HTML page as absolute http(s) URLs with their text, fragment dropped. */
function extractLinks(html, baseUrl) {
  const links = [];
  const pattern = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a\s*>/gi;
  for (let m; (m = pattern.exec(String(html))); ) {
    let url;
    try {
      url = new URL((m[1] ?? m[2] ?? m[3] ?? '').trim(), baseUrl);
    } catch {
      continue;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
    url.hash = '';
    links.push({ url: url.href, text: htmlToText(m[4]).replace(/\s+/g, ' ').trim() });
  }
  return links;
}

/* ---------- robots.txt (RFC 9309) ---------- */

/** Rules for this crawler from a robots.txt body: its own group if named, else "*". */
function parseRobots(body) {
  const groups = [];
  let current = null;
  let lastWasAgent = false;
  for (const raw of String(body).split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === 'user-agent') {
      if (!lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else {
      lastWasAgent = false;
      if (current && (key === 'allow' || key === 'disallow') && value) {
        current.rules.push({ allow: key === 'allow', path: value });
      }
    }
  }
  const own = groups.filter((g) => g.agents.some((a) => a !== '*' && USER_AGENT_NAME.toLowerCase().includes(a)));
  const chosen = own.length ? own : groups.filter((g) => g.agents.includes('*'));
  return chosen.flatMap((g) => g.rules);
}

function robotsAllows(rules, pathAndQuery) {
  let best = null;
  for (const rule of rules) {
    const pattern = new RegExp(
      `^${rule.path
        .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\\\$$/, '$')}`
    );
    if (!pattern.test(pathAndQuery)) continue;
    const length = rule.path.length;
    if (!best || length > best.length || (length === best.length && rule.allow)) best = { length, allow: rule.allow };
  }
  return best ? best.allow : true;
}

/**
 * Whether robots.txt lets this crawler fetch the URL. A missing file (4xx)
 * allows everything; an unreachable one disallows, as RFC 9309 says.
 * `cache` (a Map) avoids refetching robots.txt for the same site in one run.
 */
async function isAllowedByRobots(input, { cache = new Map(), ...options } = {}) {
  const url = new URL(input);
  if (!cache.has(url.origin)) {
    let rules;
    try {
      const res = await fetchText(`${url.origin}/robots.txt`, { ...options, accept: 'text/plain', maxBytes: 512 * 1024 });
      if (res.status >= 500) rules = null;
      else rules = res.status >= 400 ? [] : parseRobots(res.text);
    } catch {
      rules = null;
    }
    cache.set(url.origin, rules);
  }
  const rules = cache.get(url.origin);
  if (rules === null) return false;
  return robotsAllows(rules, url.pathname + url.search);
}

module.exports = {
  USER_AGENT_NAME,
  isBlockedAddress,
  fetchText,
  htmlToText,
  extractLinks,
  parseRobots,
  robotsAllows,
  isAllowedByRobots,
};

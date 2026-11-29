'use strict';

/**
 * Source code of the signer that runs on a server inside the LAN, in PHP or
 * Node.js. Each issue embeds a new Ed25519 private key; the public key is all
 * the main server keeps. The signer signs only challenges in the expected
 * format, answers only this site's origin from browsers, and can be limited to
 * client addresses inside the LAN.
 */

const message = (credentialId, challenge) => `UCLAN2\n${credentialId}\n${challenge}`;

function renderNode({ credentialId, privateJwk, origin, allowedCidrs, issuedAt }) {
  const config = JSON.stringify(
    { credentialId, d: privateJwk.d, x: privateJwk.x, origin, allowedCidrs },
    null,
    2
  );
  return `#!/usr/bin/env node
'use strict';
// Upcoming Conferences: LAN login signer for Node.js 16 or later (issued ${issuedAt} UTC)
//
// This file holds a private key. Anyone who has it can log in as the LAN
// account from anywhere, so keep it out of any web-served directory and out of
// version control. If it leaks, reissue it from the admin console.
//
// Run:   PORT=8787 HOST=127.0.0.1 node uc-lan-signer.js
// Then serve it over HTTPS on the registered URL, for example with nginx:
//   location = /uc-lan { proxy_pass http://127.0.0.1:8787; proxy_set_header X-Real-IP $remote_addr; }

const http = require('http');
const crypto = require('crypto');
const net = require('net');

const CONFIG = ${config};

const PORT = parseInt(process.env.PORT || '8787', 10);
const HOST = process.env.HOST || '127.0.0.1';

const privateKey = crypto.createPrivateKey({
  key: { kty: 'OKP', crv: 'Ed25519', d: CONFIG.d, x: CONFIG.x },
  format: 'jwk',
});

const allowed = new net.BlockList();
for (const cidr of CONFIG.allowedCidrs) {
  const [address, prefix] = cidr.split('/');
  allowed.addSubnet(address, parseInt(prefix, 10), net.isIPv6(address) ? 'ipv6' : 'ipv4');
}

const isLoopback = (ip) => ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';

/** The client's address. Behind a reverse proxy on this host, trust what it forwards. */
function clientIp(req) {
  let ip = req.socket.remoteAddress || '';
  if (isLoopback(ip)) {
    const forwarded = req.headers['x-real-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0];
    if (forwarded && forwarded.trim()) ip = forwarded.trim();
  }
  return ip.replace(/^::ffff:(?=\\d+\\.\\d+\\.\\d+\\.\\d+$)/, '');
}

function ipAllowed(ip) {
  if (!CONFIG.allowedCidrs.length) return true;
  const family = net.isIP(ip);
  return family !== 0 && allowed.check(ip, family === 6 ? 'ipv6' : 'ipv4');
}

function send(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const origin = req.headers.origin || '';
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (origin === CONFIG.origin) {
    res.setHeader('Access-Control-Allow-Origin', CONFIG.origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }
  if (req.method === 'OPTIONS') return send(res, 204, '');
  if (!ipAllowed(clientIp(req))) return send(res, 403, 'forbidden');
  if (req.method === 'GET') return send(res, 200, JSON.stringify({ service: 'uc-lan-signer', ok: true }), 'application/json');
  if (req.method !== 'POST') return send(res, 405, 'method not allowed');
  // Browsers on other sites must not get signatures
  if (origin && origin !== CONFIG.origin) return send(res, 403, 'forbidden');

  let body = '';
  req.setEncoding('utf8');
  req.on('data', (chunk) => {
    body += chunk;
    if (body.length > 200) req.destroy();
  });
  req.on('end', () => {
    const challenge = body.trim();
    if (!/^[0-9a-f]{64}$/.test(challenge)) return send(res, 400, 'bad challenge');
    const message = Buffer.from('UCLAN2\\n' + CONFIG.credentialId + '\\n' + challenge);
    send(res, 200, crypto.sign(null, message, privateKey).toString('base64'));
  });
});

server.listen(PORT, HOST, () => {
  const address = server.address();
  console.log('uc-lan-signer listening on ' + address.address + ':' + address.port);
});
`;
}

function renderPhp({ credentialId, privateJwk, origin, allowedCidrs, issuedAt }) {
  // PHP's base64_decode takes standard base64; the JWK seed is base64url
  const seed = Buffer.from(privateJwk.d, 'base64url').toString('base64');
  const cidrs = allowedCidrs.map((c) => `'${c}'`).join(', ');
  return `<?php
// Upcoming Conferences: LAN login signer for PHP 7.2 or later with the sodium extension (issued ${issuedAt} UTC)
//
// This file holds a private key. Anyone who has it can log in as the LAN
// account from anywhere. Make sure the web server runs it as PHP: opening its
// URL must show {"service":"uc-lan-signer","ok":true}, never this source. If the
// source was ever shown, or the file leaked, reissue it from the admin console.

$UC_CREDENTIAL_ID = '${credentialId}';
$UC_SEED = '${seed}';
$UC_ORIGIN = '${origin}';
$UC_ALLOWED_CIDRS = array(${cidrs});

header('Cache-Control: no-store');
header('X-Content-Type-Options: nosniff');

$origin = isset($_SERVER['HTTP_ORIGIN']) ? $_SERVER['HTTP_ORIGIN'] : '';
if ($origin === $UC_ORIGIN) {
    header('Access-Control-Allow-Origin: ' . $UC_ORIGIN);
    header('Vary: Origin');
    header('Access-Control-Allow-Methods: GET, POST');
    header('Access-Control-Allow-Headers: Content-Type');
}

function uc_respond($status, $body, $type = 'text/plain; charset=utf-8')
{
    http_response_code($status);
    header('Content-Type: ' . $type);
    echo $body;
    exit;
}

function uc_ip_in_cidr($ip, $cidr)
{
    $parts = explode('/', $cidr, 2);
    $ipBin = @inet_pton($ip);
    $netBin = @inet_pton($parts[0]);
    if ($ipBin === false || $netBin === false || strlen($ipBin) !== strlen($netBin)) {
        return false;
    }
    $bits = (int) $parts[1];
    $bytes = intdiv($bits, 8);
    if (substr($ipBin, 0, $bytes) !== substr($netBin, 0, $bytes)) {
        return false;
    }
    $rest = $bits % 8;
    if ($rest === 0) {
        return true;
    }
    $mask = (0xff << (8 - $rest)) & 0xff;
    return (ord($ipBin[$bytes]) & $mask) === (ord($netBin[$bytes]) & $mask);
}

$method = isset($_SERVER['REQUEST_METHOD']) ? $_SERVER['REQUEST_METHOD'] : 'GET';
if ($method === 'OPTIONS') {
    uc_respond(204, '');
}

if (count($UC_ALLOWED_CIDRS) > 0) {
    $ip = isset($_SERVER['REMOTE_ADDR']) ? $_SERVER['REMOTE_ADDR'] : '';
    if (preg_match('/^::ffff:(\\d+\\.\\d+\\.\\d+\\.\\d+)$/', $ip, $m)) {
        $ip = $m[1];
    }
    $allowed = false;
    foreach ($UC_ALLOWED_CIDRS as $cidr) {
        if (uc_ip_in_cidr($ip, $cidr)) {
            $allowed = true;
            break;
        }
    }
    if (!$allowed) {
        uc_respond(403, 'forbidden');
    }
}

if (!function_exists('sodium_crypto_sign_detached')) {
    uc_respond(500, 'the sodium extension is required');
}

if ($method === 'GET') {
    uc_respond(200, json_encode(array('service' => 'uc-lan-signer', 'ok' => true)), 'application/json');
}
if ($method !== 'POST') {
    uc_respond(405, 'method not allowed');
}
// Browsers on other sites must not get signatures
if ($origin !== '' && $origin !== $UC_ORIGIN) {
    uc_respond(403, 'forbidden');
}

$challenge = trim((string) file_get_contents('php://input', false, null, 0, 200));
if (!preg_match('/^[0-9a-f]{64}$/', $challenge)) {
    uc_respond(400, 'bad challenge');
}
$keyPair = sodium_crypto_sign_seed_keypair(base64_decode($UC_SEED));
$signature = sodium_crypto_sign_detached(
    "UCLAN2\\n" . $UC_CREDENTIAL_ID . "\\n" . $challenge,
    sodium_crypto_sign_secretkey($keyPair)
);
uc_respond(200, base64_encode($signature));
`;
}

const RUNTIMES = {
  php: { filename: 'uc-lan.php', render: renderPhp },
  node: { filename: 'uc-lan-signer.js', render: renderNode },
};

module.exports = { RUNTIMES, message };

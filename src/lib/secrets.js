'use strict';

/**
 * Secrets-at-Rest (AES-256-GCM) & SSRF-Safe External Proxy Validation.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { ipv4InCidr, parseProxyUrl, redact } = require('./egress');

const ENC_PREFIX = 'enc:v1:';
const BLOCKED_IPV4_CIDRS = Object.freeze([
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4',
]);

/**
 * Loads or generates a 32-byte AES-256-GCM key without relying on plaintext fallbacks.
 */
function loadOrCreateSecretsKey(dataDir, envValue = process.env.DREAMINA_SECRETS_KEY) {
  const raw = typeof envValue === 'string' ? envValue.trim() : '';
  if (raw) {
    return crypto.createHash('sha256').update(raw, 'utf8').digest();
  }
  const keyFile = path.join(dataDir, '.secrets.key');
  if (fs.existsSync(keyFile)) {
    const existing = fs.readFileSync(keyFile, 'utf8').trim();
    if (/^[0-9a-f]{64}$/i.test(existing)) {
      return Buffer.from(existing, 'hex');
    }
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const generated = crypto.randomBytes(32);
  const tmp = `${keyFile}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, `${generated.toString('hex')}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, keyFile);
  try {
    fs.chmodSync(keyFile, 0o600);
  } catch {
    // Windows NTFS ignores POSIX chmod; ignore cleanly
  }
  return generated;
}

function encryptSecret(plaintext, keyBuf) {
  if (plaintext === null || plaintext === undefined || plaintext === '') return null;
  const text = typeof plaintext === 'string' ? plaintext : JSON.stringify(plaintext);
  if (text.startsWith(ENC_PREFIX)) return text;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENC_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

function decryptSecret(value, keyBuf) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') return value;
  if (!value.startsWith(ENC_PREFIX)) return value;
  const parts = value.slice(ENC_PREFIX.length).split(':');
  if (parts.length !== 3) {
    throw new Error('CORRUPT_SECRET_ENVELOPE');
  }
  const iv = Buffer.from(parts[0], 'base64');
  const tag = Buffer.from(parts[1], 'base64');
  const encrypted = Buffer.from(parts[2], 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}

function normalizeProxyHostPort(rawProxyUrl) {
  if (!rawProxyUrl || typeof rawProxyUrl !== 'string') return null;
  try {
    const parsed = parseProxyUrl(rawProxyUrl, 'proxy');
    const url = new URL(parsed.server);
    return `${url.hostname.toLowerCase()}:${url.port}`;
  } catch {
    return null;
  }
}

function maskProxyUrl(rawProxyUrl) {
  if (!rawProxyUrl || typeof rawProxyUrl !== 'string') return null;
  try {
    const parsed = parseProxyUrl(rawProxyUrl, 'proxy');
    return parsed.server;
  } catch {
    return redact(rawProxyUrl);
  }
}

function isBlockedHostname(hostname, extraBlockedHosts = []) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    return true;
  }
  for (const b of extraBlockedHosts) {
    if (b && host === String(b).trim().toLowerCase()) return true;
  }
  const ipVer = net.isIP(host);
  if (ipVer === 4) {
    return BLOCKED_IPV4_CIDRS.some((cidr) => ipv4InCidr(host, cidr));
  }
  if (ipVer === 6) {
    if (host === '::' || host === '::1') return true;
    if (host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return true;
    if (host.startsWith('::ffff:')) {
      const mapped = host.slice('::ffff:'.length);
      if (net.isIP(mapped) === 4 && BLOCKED_IPV4_CIDRS.some((cidr) => ipv4InCidr(mapped, cidr))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Validates and normalizes a user-supplied HTTP/HTTPS/SOCKS4/SOCKS5 proxy URL
 * with strict SSRF protection.
 */
function validateExternalProxyUrl(rawUrl, options = {}) {
  let parsed;
  try {
    parsed = parseProxyUrl(rawUrl, 'proxyUrl');
  } catch (err) {
    throw Object.assign(new Error(redact(err.message)), {
      statusCode: 400,
      code: 'INVALID_PROXY_URL',
    });
  }

  const serverUrl = new URL(parsed.server);
  const hostname = serverUrl.hostname.toLowerCase();
  const extraBlocked = Array.isArray(options.blockedHosts) ? options.blockedHosts : [];

  if (isBlockedHostname(hostname, extraBlocked)) {
    throw Object.assign(
      new Error(`Proxy host "${hostname}" is not allowed (private, loopback, or reserved network)`),
      { statusCode: 400, code: 'SSRF_BLOCKED_PROXY' }
    );
  }

  const authPrefix =
    parsed.username !== undefined
      ? `${encodeURIComponent(parsed.username)}:${encodeURIComponent(parsed.password || '')}@`
      : '';
  const normalizedUrl = `${parsed.scheme}://${authPrefix}${hostname}:${serverUrl.port}`;

  return {
    proxyUrl: normalizedUrl,
    server: parsed.server,
    scheme: parsed.scheme,
    hostPort: `${hostname}:${serverUrl.port}`,
    maskedHost: parsed.server,
  };
}

module.exports = {
  ENC_PREFIX,
  loadOrCreateSecretsKey,
  encryptSecret,
  decryptSecret,
  normalizeProxyHostPort,
  maskProxyUrl,
  validateExternalProxyUrl,
};

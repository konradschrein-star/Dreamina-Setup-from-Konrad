'use strict';

/**
 * Verifies an IP:PORT:USER:PASS proxy list concurrently against api.ipify.org,
 * checks GeoIP timezone coherence, and optionally saves healthy proxies into
 * gitignored local runtime storage (`data/proxies.json`) without printing secrets.
 *
 * Usage:
 *   node scripts/check-proxies.js --file "./proxies.txt" --save
 */

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const tls = require('node:tls');

const { checkEgress, redact } = require('../src/lib/egress');
const { startLocalProxyRelay } = require('../src/lib/local-proxy-relay');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) args[key] = true;
    else { args[key] = next; i++; }
  }
  return args;
}

function parseProxyLine(line) {
  const s = String(line || '').trim();
  if (!s || s.startsWith('#')) return null;
  if (s.includes('://')) return s;
  const parts = s.split(':');
  if (parts.length === 4) {
    const [host, port, user, pass] = parts;
    return `http://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
  }
  return null;
}

async function fetchGeo(proxyUrl) {
  const relay = await startLocalProxyRelay(proxyUrl, { timeoutMs: 8000 });
  try {
    const sock = net.connect(relay.port, '127.0.0.1');
    await new Promise((resolve, reject) => {
      sock.once('connect', resolve);
      sock.once('error', reject);
    });
    sock.write('CONNECT ipinfo.io:443 HTTP/1.1\r\nHost: ipinfo.io:443\r\n\r\n');
    await new Promise((resolve) => sock.once('data', resolve));
    const tsock = await new Promise((resolve, reject) => {
      const t = tls.connect({ socket: sock, servername: 'ipinfo.io' }, () => resolve(t));
      t.once('error', reject);
    });
    tsock.write('GET /json HTTP/1.1\r\nHost: ipinfo.io\r\nUser-Agent: Mozilla/5.0\r\nConnection: close\r\n\r\n');
    const chunks = [];
    for await (const c of tsock) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw.split('\r\n\r\n').slice(1).join('\r\n\r\n');
    return JSON.parse(body);
  } catch {
    return null;
  } finally {
    await relay.close();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const filePath = args.file
    ? path.resolve(String(args.file))
    : path.join(process.env.USERPROFILE || process.env.HOME || '.', 'Downloads', 'proxy_list (5).txt');

  if (!fs.existsSync(filePath)) {
    throw new Error(`Proxy list file not found: ${filePath}`);
  }

  const urls = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).map(parseProxyLine).filter(Boolean);
  const directRes = await checkEgress('direct', { timeoutMs: 6000 }).catch(() => null);
  const hostIp = directRes && directRes.ok ? directRes.ip : null;

  const results = await Promise.all(
    urls.map(async (url, idx) => {
      const res = await checkEgress(url, { timeoutMs: 10000 }).catch((e) => ({
        ok: false,
        error: redact(e.message),
      }));
      const leakedHost = Boolean(hostIp && res.ip && hostIp === res.ip);
      const geo = res.ok && !leakedHost && args.geo ? await fetchGeo(url) : null;
      return {
        index: idx + 1,
        label: redact(url),
        url,
        ok: Boolean(res.ok && !leakedHost),
        exitIp: res.ip || null,
        elapsedMs: res.elapsedMs || null,
        country: geo?.country || null,
        timezone: geo?.timezone || null,
        error: leakedHost ? 'HOST_IP_LEAK' : (res.ok ? null : (res.error || res.code || 'FAILED')),
      };
    })
  );

  const healthy = results.filter((r) => r.ok);
  console.log(`Proxy Check: ${healthy.length}/${results.length} working (hostIp=${hostIp || 'unknown'})`);
  for (const r of results) {
    console.log(
      `${String(r.index).padStart(2, '0')}. ${r.ok ? 'OK  ' : 'FAIL'} | ${r.label.padEnd(40)} | exit=${String(r.exitIp || '-').padEnd(15)} | ${String(r.elapsedMs ?? '-').padStart(4)}ms${r.country ? ` | ${r.country} ${r.timezone}` : ''}${r.error ? ` | ${r.error}` : ''}`
    );
  }

  if (args.save) {
    const outDir = path.resolve(process.env.DREAMINA_DATA_DIR || path.join(process.cwd(), 'data'));
    fs.mkdirSync(outDir, { recursive: true });
    const outPath = path.join(outDir, 'proxies.json');
    const payload = healthy.map((h) => ({
      index: h.index,
      label: h.label,
      proxy: h.url,
      exitIp: h.exitIp,
      country: h.country,
      timezone: h.timezone,
      verifiedAt: new Date().toISOString(),
    }));
    fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8');
    console.log(`Saved ${payload.length} healthy proxies to ${outPath}`);
  }
}

main().catch((err) => {
  console.error('[check-proxies] Fatal:', redact(err.message));
  process.exit(1);
});

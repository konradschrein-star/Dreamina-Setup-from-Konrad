'use strict';

/**
 * Extracts sanitized API request/response schemas (generate, poll, credits, upload)
 * from a saved Dreamina DevTools HAR file, automatically stripping Cookie / Set-Cookie
 * and Authorization headers so no auth tokens ever hit console output or git.
 *
 * Usage:
 *   node scripts/inspect-har.js path/to/dreamina.har
 */

const fs = require('node:fs');
const path = require('node:path');

const SENSITIVE_HEADER_RE = /^(cookie|set-cookie|authorization|x-tt-token|passport)/i;

function summarizeHeaders(headers = []) {
  const out = {};
  for (const h of headers) {
    if (!h || !h.name) continue;
    if (SENSITIVE_HEADER_RE.test(h.name)) continue;
    out[h.name] = h.value;
  }
  return out;
}

function tryJson(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function main() {
  const harPath = process.argv[2]
    ? path.resolve(process.argv[2])
    : path.resolve(process.cwd(), 'data', 'captures', 'dreamina-edge.har');

  if (!fs.existsSync(harPath)) {
    throw new Error(`HAR file not found: ${harPath}`);
  }

  const har = JSON.parse(fs.readFileSync(harPath, 'utf8'));
  const entries = har?.log?.entries || [];
  console.log(`Loaded HAR with ${entries.length} entries`);

  const interesting = [];
  for (const entry of entries) {
    const req = entry.request || {};
    const res = entry.response || {};
    const urlStr = String(req.url || '');
    if (!urlStr.includes('capcut.com') && !urlStr.includes('capcutapi.com')) continue;
    if (urlStr.includes('monitor_browser') || urlStr.includes('monitor_web') || urlStr.includes('batch_collect')) continue;
    if (!/\/(mweb|commerce|lv)\//i.test(urlStr) && !urlStr.includes('generate') && !urlStr.includes('history') && !urlStr.includes('credit')) {
      continue;
    }

    const u = new URL(urlStr);
    const reqBodyText = req.postData?.text || null;
    const resBodyText = res.content?.text || null;
    interesting.push({
      method: req.method,
      origin: u.origin,
      pathname: u.pathname,
      queryKeys: Array.from(u.searchParams.keys()),
      querySample: Object.fromEntries(Array.from(u.searchParams.entries()).filter(([k]) => !/token/i.test(k))),
      status: res.status,
      reqHeaders: summarizeHeaders(req.headers),
      reqJson: tryJson(reqBodyText),
      resJson: tryJson(resBodyText),
      resTextPreview: tryJson(resBodyText) ? undefined : String(resBodyText || '').slice(0, 600),
    });
  }

  const outSummary = path.resolve(path.dirname(harPath), `${path.basename(harPath, '.har')}.summary.json`);
  fs.writeFileSync(outSummary, JSON.stringify(interesting, null, 2), 'utf8');
  console.log(`Extracted ${interesting.length} API calls -> ${outSummary}`);
  for (const item of interesting) {
    console.log(` - ${item.status} ${item.method} ${item.origin}${item.pathname}`);
  }
}

main();

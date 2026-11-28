'use strict';

/**
 * Atomic 1:1 Static ISP Proxy Pool Manager (`data/proxies.json`).
 *
 * Ensures every managed-IP Dreamina account is pinned to its own exclusive
 * ISP proxy, fails closed when all proxies are bound, and never leaks proxy
 * credentials in status API responses.
 */

const fs = require('node:fs');
const path = require('node:path');
const { maskProxyUrl, normalizeProxyHostPort } = require('./secrets');

class StaticProxyPool {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.storePath = path.join(dataDir, 'proxies.json');
    this.entries = [];
    this.load();
  }

  load() {
    this.entries = [];
    if (!fs.existsSync(this.storePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.storePath, 'utf8'));
      if (Array.isArray(parsed)) {
        this.entries = parsed
          .filter((item) => item && typeof item.proxy === 'string' && item.proxy.trim())
          .map((item, idx) => ({
            index: Number.isInteger(item.index) ? item.index : idx + 1,
            proxy: item.proxy.trim(),
            country: item.country ? String(item.country).trim().toUpperCase() : 'US',
            label: item.label ? String(item.label).trim() : null,
            boundToAccountId: item.boundToAccountId ? String(item.boundToAccountId) : null,
            boundAt: item.boundAt || null,
          }));
      }
    } catch {
      this.entries = [];
    }
  }

  save() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const payload = JSON.stringify(this.entries, null, 2);
    const tmp = `${this.storePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.storePath);
    try {
      fs.chmodSync(this.storePath, 0o600);
    } catch {
      // Windows NTFS ignores chmod
    }
  }

  /**
   * Reconciles bindings against live accounts in accounts.json so already-deployed
   * accounts (such as dreamina_us_01) lock their ISP proxy cleanly without double-assigning.
   */
  syncBindings(accounts = []) {
    if (this.entries.length === 0) return { changed: false };
    const byId = new Map();
    const hostPortToAccountId = new Map();

    for (const acc of accounts) {
      if (!acc || !acc.id) continue;
      byId.set(acc.id, acc);
      const hp = normalizeProxyHostPort(acc.proxy);
      if (hp && acc.proxySource !== 'byo') {
        hostPortToAccountId.set(hp, acc.id);
      }
    }

    let changed = false;
    const claimedIds = new Set();

    for (const entry of this.entries) {
      const entryHp = normalizeProxyHostPort(entry.proxy);
      const matchedAccountId = entryHp ? hostPortToAccountId.get(entryHp) : null;

      if (matchedAccountId && !claimedIds.has(matchedAccountId)) {
        if (entry.boundToAccountId !== matchedAccountId) {
          entry.boundToAccountId = matchedAccountId;
          entry.boundAt = entry.boundAt || new Date().toISOString();
          changed = true;
        }
        claimedIds.add(matchedAccountId);
        continue;
      }

      if (entry.boundToAccountId && !byId.has(entry.boundToAccountId)) {
        entry.boundToAccountId = null;
        entry.boundAt = null;
        changed = true;
      } else if (entry.boundToAccountId) {
        claimedIds.add(entry.boundToAccountId);
      }
    }

    if (changed) {
      this.save();
    }
    return { changed };
  }

  hasHostPort(hostPort) {
    if (!hostPort) return false;
    const normalized = String(hostPort).trim().toLowerCase();
    return this.entries.some((entry) => normalizeProxyHostPort(entry.proxy) === normalized);
  }

  findEntryByAccountId(accountId) {
    return this.entries.find((e) => e.boundToAccountId === accountId) || null;
  }

  claimProxyForAccount(accountId, options = {}) {
    const existing = this.findEntryByAccountId(accountId);
    if (existing) {
      return {
        index: existing.index,
        proxy: existing.proxy,
        country: existing.country,
        maskedHost: maskProxyUrl(existing.proxy),
        hostPort: normalizeProxyHostPort(existing.proxy),
      };
    }

    const desiredCountry = options.country ? String(options.country).trim().toUpperCase() : null;
    const freeEntries = this.entries.filter((e) => !e.boundToAccountId);
    if (freeEntries.length === 0) {
      throw Object.assign(
        new Error('All managed static ISP proxies are currently assigned. Supply your own proxy URL to skip the waitlist.'),
        { statusCode: 503, code: 'NO_FREE_PROXY' }
      );
    }

    const chosen = (desiredCountry && freeEntries.find((e) => e.country === desiredCountry)) || freeEntries[0];
    chosen.boundToAccountId = accountId;
    chosen.boundAt = new Date().toISOString();
    this.save();

    return {
      index: chosen.index,
      proxy: chosen.proxy,
      country: chosen.country,
      maskedHost: maskProxyUrl(chosen.proxy),
      hostPort: normalizeProxyHostPort(chosen.proxy),
    };
  }

  releaseProxy(accountId) {
    let releasedCount = 0;
    for (const entry of this.entries) {
      if (entry.boundToAccountId === accountId) {
        entry.boundToAccountId = null;
        entry.boundAt = null;
        releasedCount++;
      }
    }
    if (releasedCount > 0) {
      this.save();
    }
    return { releasedCount };
  }

  getStatus() {
    const bound = this.entries.filter((e) => Boolean(e.boundToAccountId)).length;
    const total = this.entries.length;
    return {
      total,
      bound,
      free: Math.max(0, total - bound),
      entries: this.entries.map((entry) => ({
        index: entry.index,
        country: entry.country,
        label: entry.label || null,
        maskedHost: maskProxyUrl(entry.proxy),
        status: entry.boundToAccountId ? 'bound' : 'free',
        boundToAccountId: entry.boundToAccountId || null,
        boundAt: entry.boundAt || null,
      })),
    };
  }
}

module.exports = {
  StaticProxyPool,
};

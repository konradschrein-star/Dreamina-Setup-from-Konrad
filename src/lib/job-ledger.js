'use strict';

/**
 * Persistent Job Ledger, Multi-Account Concurrency Slot Scheduler & Credit Reservation.
 *
 * Tracks every generation synchronously on disk (`data/jobs.json`) so operators know
 * at any instant which jobs are running on which account, how many credits are reserved
 * vs available, and which running tasks can be recovered across process restarts.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ACTIVE_STATUSES = new Set(['queued', 'submitting', 'running']);
const TERMINAL_STATUSES = new Set(['completed', 'failed']);
const DEFAULT_MAX_CONCURRENCY = 2;
const MAX_HISTORY_RECORDS = 1000;

class DreaminaJobLedger {
  constructor(dataDir, options = {}) {
    this.dataDir = dataDir;
    this.storePath = path.join(dataDir, 'jobs.json');
    this.defaultMaxConcurrency = Number(options.defaultMaxConcurrency) > 0
      ? Number(options.defaultMaxConcurrency)
      : DEFAULT_MAX_CONCURRENCY;
    this.jobs = new Map();
    this.load();
  }

  load() {
    this.jobs.clear();
    if (!fs.existsSync(this.storePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.storePath, 'utf8'));
      if (Array.isArray(parsed)) {
        for (const job of parsed) {
          if (job && job.jobId) {
            this.jobs.set(String(job.jobId), job);
          }
        }
      }
    } catch {
      // Corrupt jobs file starts empty rather than crashing boot
    }
  }

  save() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const all = Array.from(this.jobs.values());
    if (all.length > MAX_HISTORY_RECORDS) {
      const active = all.filter((j) => ACTIVE_STATUSES.has(j.status));
      const terminal = all
        .filter((j) => !ACTIVE_STATUSES.has(j.status))
        .sort((a, b) => Date.parse(b.updatedAt || b.createdAt || 0) - Date.parse(a.updatedAt || a.createdAt || 0))
        .slice(0, Math.max(100, MAX_HISTORY_RECORDS - active.length));
      this.jobs = new Map([...active, ...terminal].map((j) => [j.jobId, j]));
    }
    const payload = JSON.stringify(Array.from(this.jobs.values()), null, 2);
    const tmp = `${this.storePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, this.storePath);
  }

  createJob(fields = {}) {
    const now = new Date().toISOString();
    const jobId = fields.jobId || `job_${crypto.randomUUID()}`;
    const job = {
      jobId,
      accountId: fields.accountId || null,
      status: fields.status || 'submitting',
      prompt: fields.prompt || '',
      model: fields.model || 'seedance-2.5',
      modelReqKey: fields.modelReqKey || 'dreamina_seedance_45_pro',
      resolution: fields.resolution || '480p',
      durationSec: Number(fields.durationSec) || 5,
      aspectRatio: fields.aspectRatio || '16:9',
      estimatedCredits: Number(fields.estimatedCredits) || 0,
      creditsSpent: fields.creditsSpent ?? null,
      submitId: fields.submitId || null,
      taskId: fields.taskId || null,
      historyRecordId: fields.historyRecordId || null,
      videoUrl: null,
      coverUrl: null,
      videoId: null,
      mediaUrl: null,
      sizeBytes: null,
      errorCode: null,
      error: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    this.jobs.set(jobId, job);
    this.save();
    return job;
  }

  updateJob(jobId, patch = {}) {
    const existing = this.jobs.get(String(jobId));
    if (!existing) return null;
    const now = new Date().toISOString();
    const nextStatus = patch.status || existing.status;
    const updated = {
      ...existing,
      ...patch,
      jobId: existing.jobId,
      updatedAt: now,
      completedAt: TERMINAL_STATUSES.has(nextStatus)
        ? (patch.completedAt || existing.completedAt || now)
        : existing.completedAt,
    };
    this.jobs.set(existing.jobId, updated);
    this.save();
    return updated;
  }

  getJob(jobId) {
    return this.jobs.get(String(jobId)) || null;
  }

  getActiveJobs(accountId = null) {
    const out = [];
    for (const job of this.jobs.values()) {
      if (!ACTIVE_STATUSES.has(job.status)) continue;
      if (accountId && job.accountId !== accountId) continue;
      out.push(job);
    }
    return out;
  }

  getActiveCount(accountId) {
    return this.getActiveJobs(accountId).length;
  }

  getReservedCredits(accountId) {
    let sum = 0;
    for (const job of this.getActiveJobs(accountId)) {
      sum += Number(job.estimatedCredits) || 0;
    }
    return sum;
  }

  getRecoverableJobs() {
    return Array.from(this.jobs.values()).filter(
      (j) => j.status === 'running' && Boolean(j.submitId) && Boolean(j.accountId)
    );
  }

  listJobs({ status = null, accountId = null, accountIds = null, limit = 100 } = {}) {
    const allowedSet = Array.isArray(accountIds) ? new Set(accountIds.map(String)) : null;
    const out = [];
    for (const job of this.jobs.values()) {
      if (status && job.status !== status) continue;
      if (accountId && job.accountId !== accountId) continue;
      if (allowedSet && !allowedSet.has(String(job.accountId))) continue;
      out.push(job);
    }
    out.sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0));
    return out.slice(0, Math.max(1, Math.min(500, Number(limit) || 100)));
  }

  /**
   * Computes live slot & credit availability for a single account.
   */
  inspectAccountCapacity(account) {
    const activeCount = this.getActiveCount(account.id);
    const maxConcurrency = Number(account.maxConcurrency) > 0
      ? Number(account.maxConcurrency)
      : this.defaultMaxConcurrency;
    const reservedCredits = this.getReservedCredits(account.id);
    const totalCredits = Number(account.creditsRemaining) || 0;
    const availableCredits = Math.max(0, totalCredits - reservedCredits);
    return {
      activeCount,
      maxConcurrency,
      freeSlots: Math.max(0, maxConcurrency - activeCount),
      totalCredits,
      reservedCredits,
      availableCredits,
    };
  }

  /**
   * Atomically picks the least-loaded eligible account with sufficient unreserved credits
   * and immediately persists a `'submitting'` job lease to prevent double-booking.
   */
  acquireAccountAndCreateJob(accounts, jobParams = {}) {
    const now = Date.now();
    const preferredId = jobParams.accountId ? String(jobParams.accountId).trim() : null;
    const allowedIds = Array.isArray(jobParams.accountIds) ? new Set(jobParams.accountIds.map(String)) : null;
    const requiredOwnerId = jobParams.ownerId ? String(jobParams.ownerId).trim() : null;
    const requiredCredits = jobParams.enableUnlimited ? 0 : (Number(jobParams.estimatedCredits) || 0);

    let pool = accounts.filter(Boolean);
    if (allowedIds) {
      pool = pool.filter((a) => allowedIds.has(String(a.id)));
    }
    if (requiredOwnerId) {
      pool = pool.filter((a) => String(a.ownerId || 'operator') === requiredOwnerId);
    }
    if (preferredId) {
      pool = pool.filter((a) => a.id === preferredId);
    }

    if (pool.length === 0) {
      throw Object.assign(
        new Error(preferredId ? `Account "${preferredId}" not found or not permitted` : 'No Dreamina accounts configured'),
        { code: 'NO_ELIGIBLE_ACCOUNT', reason: 'NO_ACCOUNTS', statusCode: 409 }
      );
    }

    let sawSlotBusy = false;
    let sawInsufficientCredits = false;
    const candidates = [];

    for (const acc of pool) {
      if (acc.status === 'auth_expired' || acc.status === 'banned' || acc.status === 'exhausted' || acc.status === 'risk_challenged') {
        continue;
      }
      if (acc.cooldownUntil && Date.parse(acc.cooldownUntil) > now) {
        continue;
      }
      const cap = this.inspectAccountCapacity(acc);
      if (cap.freeSlots <= 0) {
        sawSlotBusy = true;
        continue;
      }
      if (requiredCredits > 0 && cap.availableCredits < requiredCredits) {
        sawInsufficientCredits = true;
        continue;
      }
      candidates.push({ acc, cap });
    }

    if (candidates.length === 0) {
      const reason = sawInsufficientCredits
        ? 'INSUFFICIENT_CREDITS'
        : sawSlotBusy
        ? 'SLOTS_BUSY'
        : 'NO_HEALTHY_ACCOUNTS';
      throw Object.assign(
        new Error(
          reason === 'INSUFFICIENT_CREDITS'
            ? `No eligible account has at least ${requiredCredits} unreserved credits`
            : reason === 'SLOTS_BUSY'
            ? 'All eligible accounts are at max concurrency'
            : 'No healthy Dreamina accounts available (check auth/cooldown/status)'
        ),
        { code: 'NO_ELIGIBLE_ACCOUNT', reason, statusCode: reason === 'INSUFFICIENT_CREDITS' ? 402 : 409 }
      );
    }

    // Spread load least-loaded across accounts first, then pick highest unreserved credit balance
    candidates.sort((a, b) => {
      if (a.cap.activeCount !== b.cap.activeCount) {
        return a.cap.activeCount - b.cap.activeCount;
      }
      return b.cap.availableCredits - a.cap.availableCredits;
    });

    const chosen = candidates[0].acc;
    const job = this.createJob({
      ...jobParams,
      accountId: chosen.id,
      status: 'submitting',
    });
    return { account: chosen, job, capacity: candidates[0].cap };
  }
}

module.exports = {
  ACTIVE_STATUSES,
  TERMINAL_STATUSES,
  DEFAULT_MAX_CONCURRENCY,
  DreaminaJobLedger,
};

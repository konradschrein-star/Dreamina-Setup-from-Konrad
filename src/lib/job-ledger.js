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
const DEFAULT_MAX_CONCURRENCY = 1;
const DEFAULT_MAX_JOBS_PER_HOUR = 12;
const DEFAULT_MAX_JOBS_PER_DAY = 60;
const MAX_HISTORY_RECORDS = 1000;

class DreaminaJobLedger {
  constructor(dataDir, options = {}) {
    this.dataDir = dataDir;
    this.storePath = path.join(dataDir, 'jobs.json');
    this.defaultMaxConcurrency = Number(options.defaultMaxConcurrency) > 0
      ? Number(options.defaultMaxConcurrency)
      : DEFAULT_MAX_CONCURRENCY;
    this.maxJobsPerHour = options.maxJobsPerHour !== undefined
      ? Math.max(0, Number(options.maxJobsPerHour) || 0)
      : DEFAULT_MAX_JOBS_PER_HOUR;
    this.maxJobsPerDay = options.maxJobsPerDay !== undefined
      ? Math.max(0, Number(options.maxJobsPerDay) || 0)
      : DEFAULT_MAX_JOBS_PER_DAY;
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
      enableUnlimited: Boolean(fields.enableUnlimited),
      unlimitedEligible: Boolean(fields.unlimitedEligible),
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
      startedAt: fields.status === 'queued' ? null : (fields.startedAt || now),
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

  getRecoverableJobs({ includeTimedOut = false, jobIds = null } = {}) {
    const idSet = Array.isArray(jobIds) && jobIds.length > 0 ? new Set(jobIds.map(String)) : null;
    return Array.from(this.jobs.values()).filter((j) => {
      if (!j.submitId || !j.accountId) return false;
      if (idSet && !idSet.has(String(j.jobId))) return false;
      if (j.status === 'running') return true;
      if (includeTimedOut && j.status === 'failed' && j.errorCode === 'POLL_TIMEOUT') return true;
      if (idSet && j.status === 'failed' && j.errorCode === 'POLL_TIMEOUT') return true;
      return false;
    });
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
   * Counts recent jobs dispatched on an account over the past 1h and 24h
   * to keep usage passive and prevent runaway loops from triggering risk bans.
   */
  inspectAccountPace(accountId, nowMs = Date.now()) {
    const oneHourAgo = nowMs - 60 * 60 * 1000;
    const oneDayAgo = nowMs - 24 * 60 * 60 * 1000;
    let jobsLastHour = 0;
    let jobsLastDay = 0;
    let oldestHourJobTs = null;
    let oldestDayJobTs = null;
    for (const job of this.jobs.values()) {
      if (job.accountId !== accountId) continue;
      if (job.errorCode === 'CANCELLED') continue;
      const ts = Date.parse(job.startedAt || job.createdAt || 0);
      if (!Number.isFinite(ts) || ts <= 0) continue;
      if (ts >= oneDayAgo) {
        jobsLastDay += 1;
        if (oldestDayJobTs === null || ts < oldestDayJobTs) oldestDayJobTs = ts;
      }
      if (ts >= oneHourAgo) {
        jobsLastHour += 1;
        if (oldestHourJobTs === null || ts < oldestHourJobTs) oldestHourJobTs = ts;
      }
    }
    const hourLimited = this.maxJobsPerHour > 0 && jobsLastHour >= this.maxJobsPerHour;
    const dayLimited = this.maxJobsPerDay > 0 && jobsLastDay >= this.maxJobsPerDay;
    let retryAfterSec = 0;
    if (hourLimited && oldestHourJobTs !== null) {
      retryAfterSec = Math.max(retryAfterSec, Math.ceil((oldestHourJobTs + 60 * 60 * 1000 - nowMs) / 1000));
    }
    if (dayLimited && oldestDayJobTs !== null) {
      retryAfterSec = Math.max(retryAfterSec, Math.ceil((oldestDayJobTs + 24 * 60 * 60 * 1000 - nowMs) / 1000));
    }
    return {
      jobsLastHour,
      jobsLastDay,
      maxJobsPerHour: this.maxJobsPerHour,
      maxJobsPerDay: this.maxJobsPerDay,
      paceLimited: hourLimited || dayLimited,
      retryAfterSec: Math.max(0, retryAfterSec),
    };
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
    const pace = this.inspectAccountPace(account.id);
    return {
      activeCount,
      maxConcurrency,
      freeSlots: Math.max(0, maxConcurrency - activeCount),
      totalCredits,
      reservedCredits,
      availableCredits,
      jobsLastHour: pace.jobsLastHour,
      jobsLastDay: pace.jobsLastDay,
      paceLimited: pace.paceLimited,
      retryAfterSec: pace.retryAfterSec,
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
    let sawPaceLimited = false;
    let minRetryAfterSec = Infinity;
    const candidates = [];

    for (const acc of pool) {
      if (acc.status === 'auth_expired' || acc.status === 'banned' || acc.status === 'exhausted' || acc.status === 'risk_challenged') {
        continue;
      }
      if (acc.cooldownUntil && Date.parse(acc.cooldownUntil) > now) {
        continue;
      }
      const cap = this.inspectAccountCapacity(acc);
      if (cap.paceLimited) {
        sawPaceLimited = true;
        if (cap.retryAfterSec > 0 && cap.retryAfterSec < minRetryAfterSec) {
          minRetryAfterSec = cap.retryAfterSec;
        }
        continue;
      }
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
        : sawPaceLimited
        ? 'ACCOUNT_PACE_LIMIT'
        : sawSlotBusy
        ? 'SLOTS_BUSY'
        : 'NO_HEALTHY_ACCOUNTS';
      const retryAfterSec = Number.isFinite(minRetryAfterSec) ? minRetryAfterSec : 60;
      throw Object.assign(
        new Error(
          reason === 'INSUFFICIENT_CREDITS'
            ? `No eligible account has at least ${requiredCredits} unreserved credits`
            : reason === 'ACCOUNT_PACE_LIMIT'
            ? `Safe passive pace limit reached (max ${this.maxJobsPerHour}/hr, ${this.maxJobsPerDay}/day). Retry in ~${retryAfterSec}s to keep account safe.`
            : reason === 'SLOTS_BUSY'
            ? 'All eligible accounts are at max concurrency'
            : 'No healthy Dreamina accounts available (check auth/cooldown/status)'
        ),
        {
          code: reason === 'ACCOUNT_PACE_LIMIT' ? 'ACCOUNT_PACE_LIMIT' : 'NO_ELIGIBLE_ACCOUNT',
          reason,
          retryAfterSec: reason === 'ACCOUNT_PACE_LIMIT' ? retryAfterSec : undefined,
          statusCode: reason === 'INSUFFICIENT_CREDITS' ? 402 : reason === 'ACCOUNT_PACE_LIMIT' ? 429 : 409,
        }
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
    let job;
    if (jobParams.existingJobId && this.jobs.has(String(jobParams.existingJobId))) {
      job = this.updateJob(String(jobParams.existingJobId), {
        accountId: chosen.id,
        status: 'submitting',
        startedAt: new Date().toISOString(),
      });
    } else {
      job = this.createJob({
        ...jobParams,
        accountId: chosen.id,
        status: 'submitting',
        startedAt: new Date().toISOString(),
      });
    }
    return { account: chosen, job, capacity: candidates[0].cap };
  }
}

module.exports = {
  ACTIVE_STATUSES,
  TERMINAL_STATUSES,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_MAX_JOBS_PER_HOUR,
  DEFAULT_MAX_JOBS_PER_DAY,
  DreaminaJobLedger,
};

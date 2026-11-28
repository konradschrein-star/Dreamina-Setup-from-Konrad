'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { DreaminaJobLedger } = require('../src/lib/job-ledger');

describe('job-ledger: Persistent Job Tracking, Credit Reservation & Multi-Account Concurrency', () => {
  it('persists job lifecycle across ledger reloads and exposes active/recoverable jobs', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-ledger-'));
    try {
      const ledger1 = new DreaminaJobLedger(tmpDir);
      const created = ledger1.createJob({
        accountId: 'acc_1',
        prompt: 'Golden gate sunset',
        model: 'seedance-2.5',
        modelReqKey: 'dreamina_seedance_45_pro',
        resolution: '480p',
        durationSec: 4,
        aspectRatio: '16:9',
        estimatedCredits: 60,
      });
      assert.equal(created.status, 'submitting');
      assert.equal(ledger1.getActiveCount('acc_1'), 1);
      assert.equal(ledger1.getReservedCredits('acc_1'), 60);

      ledger1.updateJob(created.jobId, {
        status: 'running',
        submitId: 'sub-123',
        taskId: 'task-123',
      });

      // Reload from disk simulating server crash/restart
      const ledger2 = new DreaminaJobLedger(tmpDir);
      const reloaded = ledger2.getJob(created.jobId);
      assert.equal(reloaded.status, 'running');
      assert.equal(reloaded.submitId, 'sub-123');
      assert.equal(ledger2.getReservedCredits('acc_1'), 60);

      const recoverable = ledger2.getRecoverableJobs();
      assert.equal(recoverable.length, 1);
      assert.equal(recoverable[0].jobId, created.jobId);

      // Completing releases the slot and credit reservation
      ledger2.updateJob(created.jobId, {
        status: 'completed',
        videoUrl: 'https://cdn.example/v.mp4',
        creditsSpent: 60,
      });
      assert.equal(ledger2.getActiveCount('acc_1'), 0);
      assert.equal(ledger2.getReservedCredits('acc_1'), 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('spreads concurrent jobs least-loaded across multiple accounts and enforces credit reservation + maxConcurrency', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-ledger-multi-'));
    try {
      const ledger = new DreaminaJobLedger(tmpDir, { defaultMaxConcurrency: 2 });
      const accounts = [
        { id: 'acc_a', status: 'active', creditsRemaining: 100, maxConcurrency: 2 },
        { id: 'acc_b', status: 'active', creditsRemaining: 120, maxConcurrency: 2 },
      ];

      // 1st job (60 cr): both have 0 active; acc_b has more credits -> picks acc_b
      const pick1 = ledger.acquireAccountAndCreateJob(accounts, {
        prompt: 'Clip 1',
        estimatedCredits: 60,
      });
      assert.equal(pick1.account.id, 'acc_b');

      // 2nd job (60 cr): acc_a has 0 active (100 avail), acc_b has 1 active (60 avail) -> picks acc_a
      const pick2 = ledger.acquireAccountAndCreateJob(accounts, {
        prompt: 'Clip 2',
        estimatedCredits: 60,
      });
      assert.equal(pick2.account.id, 'acc_a');

      // 3rd job (60 cr): acc_b still has 120 - 60 = 60 avail and active=1 < maxConcurrency(2); acc_a only has 40 avail -> picks acc_b
      const pick3 = ledger.acquireAccountAndCreateJob(accounts, {
        prompt: 'Clip 3',
        estimatedCredits: 60,
      });
      assert.equal(pick3.account.id, 'acc_b');

      // 4th job (60 cr): acc_b has 0 avail (and 2 active), acc_a has 40 avail -> fails closed with NO_ELIGIBLE_ACCOUNT
      assert.throws(
        () => ledger.acquireAccountAndCreateJob(accounts, { prompt: 'Clip 4', estimatedCredits: 60 }),
        (err) => err.code === 'NO_ELIGIBLE_ACCOUNT' && err.reason === 'INSUFFICIENT_CREDITS'
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

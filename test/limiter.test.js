import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkAndConsumeRpm,
  checkAndReserveTpm,
  estimatePromptTokens,
  finalizeTpmUsage,
  getRpmCount,
  getTpmCount,
  releaseTpmReservation,
  resetRpmBuckets,
  resetTpmBuckets,
  tpmReserveForMessages,
} from '../src/limiter.js';
import { PrismError } from '../src/errors.js';

describe('checkAndConsumeRpm', () => {
  beforeEach(() => {
    resetRpmBuckets();
  });

  it('admits up to the limit and rejects the next', async () => {
    const key = 'test-key-rpm';
    const limit = 10;
    for (let i = 0; i < limit; i += 1) {
      await checkAndConsumeRpm(key, limit);
    }
    assert.equal(getRpmCount(key), limit);
    await assert.rejects(
      () => checkAndConsumeRpm(key, limit),
      (err) =>
        err instanceof PrismError &&
        err.statusCode === 429 &&
        err.type === 'rate_limit_exceeded',
    );
  });

  it('does not over-admit under a sync burst at the ceiling', async () => {
    const key = 'test-key-burst';
    const limit = 10;
    let admitted = 0;
    let rejected = 0;

    for (let i = 0; i < 50; i += 1) {
      try {
        await checkAndConsumeRpm(key, limit);
        admitted += 1;
      } catch (err) {
        if (err instanceof PrismError && err.type === 'rate_limit_exceeded') {
          rejected += 1;
        } else {
          throw err;
        }
      }
    }

    assert.equal(admitted, limit);
    assert.equal(rejected, 40);
    assert.equal(getRpmCount(key), limit);
  });
});

describe('TPM limiter', () => {
  beforeEach(() => {
    resetTpmBuckets();
  });

  it('skips when tpm_limit is null', async () => {
    assert.equal(await checkAndReserveTpm('k-null', null, 500), 0);
    assert.equal(getTpmCount('k-null'), 0);
  });

  it('reserves tokens and rejects when the window would exceed the limit', async () => {
    const key = 'test-key-tpm';
    const limit = 1000;
    const reserved = await checkAndReserveTpm(key, limit, 600);
    assert.equal(reserved, 600);
    assert.equal(getTpmCount(key), 600);

    await assert.rejects(
      () => checkAndReserveTpm(key, limit, 500),
      (err) =>
        err instanceof PrismError &&
        err.statusCode === 429 &&
        err.type === 'tpm_limit_exceeded',
    );
    assert.equal(getTpmCount(key), 600);
  });

  it('finalizes reserve to actual usage without over-counting', async () => {
    const key = 'test-key-tpm-final';
    const reserved = await checkAndReserveTpm(key, 5000, 400);
    await finalizeTpmUsage(key, reserved, 120);
    assert.equal(getTpmCount(key), 120);
  });

  it('releases reserve on failure', async () => {
    const key = 'test-key-tpm-release';
    const reserved = await checkAndReserveTpm(key, 5000, 300);
    await releaseTpmReservation(key, reserved);
    assert.equal(getTpmCount(key), 0);
  });

  it('estimates prompt tokens from message text', () => {
    assert.equal(estimatePromptTokens([{ role: 'user', content: 'abcd' }]), 1);
    assert.equal(
      estimatePromptTokens([{ role: 'user', content: 'a'.repeat(8) }]),
      2,
    );
    assert.ok(tpmReserveForMessages([{ role: 'user', content: 'hi' }]) > 200);
  });
});

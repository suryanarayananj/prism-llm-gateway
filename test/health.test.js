import assert from 'node:assert/strict';
import { describe, it, beforeEach } from 'node:test';
import {
  getRoutingStrategy,
  orderModelChainByHealth,
  recordProviderSample,
  resetProviderHealth,
  getProviderHealth,
} from '../src/health.js';

describe('provider health / degradation', () => {
  beforeEach(() => {
    resetProviderHealth();
  });

  it('keeps original order when no samples', async () => {
    const chain = ['alpha-small', 'beta-small'];
    assert.deepEqual(await orderModelChainByHealth(chain), chain);
  });

  it('moves degraded provider models to the end', async () => {
    for (let i = 0; i < 4; i += 1) {
      await recordProviderSample('alpha', { ok: false, latencyMs: 10 });
    }
    await recordProviderSample('beta', { ok: true, latencyMs: 20 });

    assert.equal((await getProviderHealth('alpha')).degraded, true);
    assert.equal((await getProviderHealth('beta')).degraded, false);

    assert.deepEqual(await orderModelChainByHealth(['alpha-small', 'beta-small']), [
      'beta-small',
      'alpha-small',
    ]);
  });

  it('does not drop every candidate when all are degraded', async () => {
    for (let i = 0; i < 4; i += 1) {
      await recordProviderSample('alpha', { ok: false, latencyMs: 10 });
      await recordProviderSample('beta', { ok: false, latencyMs: 10 });
    }
    const chain = ['alpha-small', 'beta-small'];
    const ordered = await orderModelChainByHealth(chain);
    assert.equal(ordered.length, 2);
    assert.ok(ordered.includes('alpha-small'));
    assert.ok(ordered.includes('beta-small'));
  });

  it('prefers lower average latency among healthy providers (Stretch)', async () => {
    for (let i = 0; i < 3; i += 1) {
      await recordProviderSample('alpha', { ok: true, latencyMs: 200 });
      await recordProviderSample('beta', { ok: true, latencyMs: 40 });
    }

    const ordered = await orderModelChainByHealth(['alpha-small', 'beta-small']);
    if (getRoutingStrategy() === 'failover') {
      assert.deepEqual(ordered, ['alpha-small', 'beta-small']);
      return;
    }
    assert.deepEqual(ordered, ['beta-small', 'alpha-small']);
  });
});

/** Optional Redis Cloud client. In-memory counters are used when REDIS_URL is empty. */

/** @type {import('redis').RedisClientType | null} */
let redis = null;

/**
 * Connect when REDIS_URL is set. A failed connection leaves the in-memory store
 * in place so a local run still serves traffic.
 */
export async function initStateStore() {
  const url = String(process.env.REDIS_URL || '').trim();
  if (!url) {
    return null;
  }
  try {
    const { createClient } = await import('redis');
    const client = createClient({ url });
    client.on('error', (err) => {
      console.error('Redis client error', err.message);
    });
    await client.connect();
    redis = client;
    return client;
  } catch (err) {
    console.error(
      'Redis unavailable; RPM, TPM, and provider health stay in memory.',
      err instanceof Error ? err.message : err,
    );
    redis = null;
    return null;
  }
}

export function getRedis() {
  return redis;
}

export async function closeStateStore() {
  if (!redis) {
    return;
  }
  const client = redis;
  redis = null;
  await client.quit().catch(() => {});
}

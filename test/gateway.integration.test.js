import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';

const dir = mkdtempSync(path.join(tmpdir(), 'prism-gateway-'));
process.env.PRISM_DB_PATH = path.join(dir, 'prism.db');
process.env.NODE_ENV = 'test';
process.env.PRISM_ADMIN_TOKEN = 'prism-admin-demo';
process.env.OPENROUTER_API_KEY = 'test-key';
process.env.REDIS_URL = '';

const { buildApp } = await import('../src/server.js');
const { createAccessUser, findVirtualKey, getCacheEntriesForKeyModel, getDb, getMonthlyUsage } =
  await import('../src/db.js');
const { currentYearMonth, releaseBudgetReservation, reserveBudgetAndCaps } = await import(
  '../src/budget.js'
);
const { hashPassword } = await import('../src/passwords.js');
const { getChatProxySecret, hashSecret } = await import('../src/secrets.js');
const { resolveAdminToken } = await import('../src/adminAuth.js');
const { insertCacheEntry } = await import('../src/db.js');

const completion = (model = 'fast', extra = {}) => ({
  model,
  messages: [{ role: 'user', content: 'hi' }],
  ...extra,
});

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

let app;
const originalFetch = globalThis.fetch;

before(async () => {
  app = await buildApp({ logger: false });
  getDb().prepare('UPDATE virtual_keys SET cache_enabled = 0').run();
});

after(async () => {
  globalThis.fetch = originalFetch;
  await app.close();
});

describe('gateway integration', () => {
  it('rejects a missing virtual key and a model outside the allowlist', async () => {
    const missing = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer not-a-key' },
      payload: completion(),
    });
    assert.equal(missing.statusCode, 401);

    const denied = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer prism-sk-search-1a2b3c' },
      payload: completion('smart'),
    });
    assert.equal(denied.statusCode, 403);
    assert.equal(denied.json().error.type, 'model_not_allowed');
  });

  it('does not let a public proxy header bypass a chat-only key', async () => {
    const user = createAccessUser({
      name: 'Chat only',
      username: `chat-only-${Date.now()}`,
      passwordHash: hashPassword('secret-pass'),
      team: 'research',
      accessMode: 'chat',
    });
    const row = getDb()
      .prepare('SELECT id FROM virtual_keys WHERE user_id = ?')
      .get(user.id);
    getDb()
      .prepare('UPDATE virtual_keys SET cache_enabled = 0 WHERE id = ?')
      .run(row.id);

    globalThis.fetch = async () =>
      jsonResponse({
        choices: [{ message: { role: 'assistant', content: 'ok' } }],
        usage: { prompt_tokens: 2, completion_tokens: 2 },
      });

    const spoofed = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: {
        authorization: `Bearer ${user.virtual_key}`,
        'x-prism-chat-proxy': 'prism-internal',
      },
      payload: completion(),
    });
    assert.equal(spoofed.statusCode, 403);

    const trusted = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: {
        'x-prism-chat-proxy': getChatProxySecret(),
        'x-prism-key-id': String(row.id),
      },
      payload: completion(),
    });
    assert.equal(trusted.statusCode, 200);
  });

  it('fails over to the next provider after upstream errors', async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      if (calls < 4) {
        return jsonResponse({ error: { message: 'primary down' } }, 500);
      }
      return jsonResponse({
        choices: [{ message: { role: 'assistant', content: 'from beta' } }],
        usage: { prompt_tokens: 3, completion_tokens: 4 },
      });
    };

    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer prism-sk-search-1a2b3c' },
      payload: completion(),
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['x-prism-fallback'], 'true');
    assert.equal(res.json().choices[0].message.content, 'from beta');
    assert.ok(calls >= 4);
  });

  it('records usage when a stream fails after the first chunk', async () => {
    const stored = hashSecret('prism-sk-free-7g8h9i');
    const before = getMonthlyUsage(stored, currentYearMonth());
    const beforeRequests = Number(before?.requests || 0);

    globalThis.fetch = async () => {
      let sent = 0;
      const stream = new ReadableStream({
        pull(controller) {
          if (sent === 0) {
            controller.enqueue(
              new TextEncoder().encode(
                `data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello' } }] })}\n\n`,
              ),
            );
            sent += 1;
            return;
          }
          controller.error(new Error('upstream closed'));
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    };

    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer prism-sk-free-7g8h9i' },
      payload: completion('fast', { stream: true }),
    });
    assert.equal(res.statusCode, 200);
    const after = getMonthlyUsage(stored, currentYearMonth());
    assert.ok(Number(after.requests) > beforeRequests);
    assert.ok(Number(after.completion_tokens) > Number(before?.completion_tokens || 0));
  });

  it('keeps semantic cache rows inside one virtual key', () => {
    const search = findVirtualKey('prism-sk-search-1a2b3c');
    const research = findVirtualKey('prism-sk-research-4d5e6f');
    const embedding = Buffer.alloc(8);
    insertCacheEntry({
      virtualKey: search.virtual_key,
      model: 'fast',
      promptHash: 'a',
      promptText: 'shared question',
      embedding,
      responseJson: '{"choices":[]}',
      contextHash: 'ctx-search',
    });
    insertCacheEntry({
      virtualKey: research.virtual_key,
      model: 'fast',
      promptHash: 'b',
      promptText: 'shared question',
      embedding,
      responseJson: '{"choices":[]}',
      contextHash: 'ctx-research',
    });
    const searchRows = getCacheEntriesForKeyModel(search.virtual_key, 'fast');
    const researchRows = getCacheEntriesForKeyModel(research.virtual_key, 'fast');
    assert.ok(searchRows.every((row) => row.virtual_key === search.virtual_key));
    assert.ok(researchRows.every((row) => row.virtual_key === research.virtual_key));
    assert.equal(searchRows.at(-1).context_hash, 'ctx-search');
    assert.notEqual(search.virtual_key, research.virtual_key);
  });

  it('holds budget so a second reservation cannot pass a full cap', () => {
    const key = findVirtualKey('prism-sk-search-1a2b3c');
    const hold = reserveBudgetAndCaps(key, { estimatedCost: 50, estimatedTokens: 1 });
    try {
      assert.throws(
        () => reserveBudgetAndCaps(key, { estimatedCost: 1, estimatedTokens: 1 }),
        (err) => err.type === 'budget_exceeded',
      );
    } finally {
      releaseBudgetReservation(key, hold);
    }
  });

  it('requires the admin token and hides new key material as a hash', async () => {
    const open = await app.inject({ method: 'GET', url: '/admin/keys' });
    assert.equal(open.statusCode, 401);

    const authed = await app.inject({
      method: 'GET',
      url: '/admin/keys',
      headers: { authorization: 'Bearer prism-admin-demo' },
    });
    assert.equal(authed.statusCode, 200);
    const keys = authed.json().keys;
    assert.ok(keys.some((key) => key.virtual_key === 'prism-sk-search-1a2b3c'));
    const stored = findVirtualKey('prism-sk-search-1a2b3c');
    assert.equal(stored.virtual_key, hashSecret('prism-sk-search-1a2b3c'));
    assert.notEqual(stored.virtual_key, 'prism-sk-search-1a2b3c');
  });

  it('reflects only allowlisted browser origins', async () => {
    const blocked = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: 'https://evil.example' },
    });
    assert.equal(blocked.headers['access-control-allow-origin'], undefined);

    const allowed = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: 'http://localhost:5174' },
    });
    assert.equal(allowed.headers['access-control-allow-origin'], 'http://localhost:5174');
  });

  it('has no admin token when production does not set one', () => {
    const previousEnv = process.env.NODE_ENV;
    const previousToken = process.env.PRISM_ADMIN_TOKEN;
    process.env.NODE_ENV = 'production';
    delete process.env.PRISM_ADMIN_TOKEN;
    try {
      assert.equal(resolveAdminToken(), null);
    } finally {
      process.env.NODE_ENV = previousEnv;
      process.env.PRISM_ADMIN_TOKEN = previousToken;
    }
  });
});

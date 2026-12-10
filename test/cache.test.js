import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  cosineSimilarity,
  cacheContextHash,
  cachePromptText,
  normalizeCacheEmbedText,
} from '../src/cache.js';

describe('cache helpers', () => {
  it('cosineSimilarity is 1 for identical vectors', () => {
    const a = new Float32Array([1, 0, 0]);
    assert.ok(Math.abs(cosineSimilarity(a, a) - 1) < 1e-6);
  });

  it('cachePromptText uses last user message', () => {
    const text = cachePromptText([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'second' },
    ]);
    assert.equal(text, 'second');
  });

  it('changes the cache partition when history or system text changes', () => {
    const base = [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'what is a cache' },
    ];
    const otherSystem = [
      { role: 'system', content: 'be detailed' },
      { role: 'user', content: 'what is a cache' },
    ];
    const withHistory = [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'earlier question' },
      { role: 'assistant', content: 'earlier answer' },
      { role: 'user', content: 'what is a cache' },
    ];
    assert.equal(cachePromptText(base), cachePromptText(otherSystem));
    assert.notEqual(cacheContextHash(base), cacheContextHash(otherSystem));
    assert.notEqual(cacheContextHash(base), cacheContextHash(withHistory));
  });

  it('normalizeCacheEmbedText drops question-frame wording', () => {
    assert.equal(
      normalizeCacheEmbedText('What is Nural Network'),
      normalizeCacheEmbedText('Explain me Nural Network'),
    );
    assert.equal(normalizeCacheEmbedText('What is Nural Network'), 'nural network');
  });
});

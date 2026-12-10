import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** SHA-256 hex digest. Stored form for virtual keys and chat session tokens. */
export function hashSecret(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

/** True when a stored virtual key or session token is already a SHA-256 hex digest. */
export function isStoredHash(value) {
  return /^[a-f0-9]{64}$/.test(String(value || ''));
}

/** Non-secret label safe to show in the admin console after the secret is stored. */
export function keyHint(secret) {
  const text = String(secret || '');
  if (text.length <= 12) {
    return `${text.slice(0, 4)}…`;
  }
  return `${text.slice(0, 16)}…`;
}

/** Lookup form: plaintext secrets become hashes; hashes pass through. */
export function canonicalVirtualKey(value) {
  const text = String(value || '');
  if (!text) {
    return text;
  }
  if (isStoredHash(text)) {
    return text;
  }
  return hashSecret(text);
}

let chatProxySecret = null;

/**
 * Secret known only inside this process. The browser never receives it.
 * Set PRISM_CHAT_PROXY_SECRET to keep the same value across restarts.
 */
export function getChatProxySecret() {
  if (!chatProxySecret) {
    chatProxySecret =
      String(process.env.PRISM_CHAT_PROXY_SECRET || '').trim() ||
      randomBytes(32).toString('hex');
  }
  return chatProxySecret;
}

/** Constant-time match for the in-process chat proxy header. */
export function chatProxyMatches(headerValue) {
  const expected = Buffer.from(getChatProxySecret());
  const actual = Buffer.from(String(headerValue || ''));
  if (expected.length !== actual.length) {
    return false;
  }
  return timingSafeEqual(expected, actual);
}

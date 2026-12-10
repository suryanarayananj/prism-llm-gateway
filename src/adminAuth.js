import { timingSafeEqual } from 'node:crypto';
import { PrismError } from './errors.js';
import { hashSecret } from './secrets.js';

/**
 * Production refuses to run without PRISM_ADMIN_TOKEN.
 * Local and test runs keep the public demo token when the variable is unset.
 */
export function resolveAdminToken() {
  const configured = String(process.env.PRISM_ADMIN_TOKEN || '').trim();
  if (configured) {
    return configured;
  }
  if (process.env.NODE_ENV === 'production') {
    return null;
  }
  return 'prism-admin-demo';
}

/**
 * @param {string | undefined} authorization
 */
export function assertAdminAuth(authorization) {
  const expected = resolveAdminToken();
  if (!expected) {
    throw new PrismError({
      statusCode: 503,
      type: 'server_error',
      message: 'PRISM_ADMIN_TOKEN is required in production',
    });
  }
  if (!authorization || typeof authorization !== 'string') {
    throw new PrismError({
      statusCode: 401,
      type: 'authentication_error',
      message: 'Admin authorization required',
    });
  }
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  const token = match ? match[1].trim() : '';
  const actual = Buffer.from(hashSecret(token));
  const want = Buffer.from(hashSecret(expected));
  if (!timingSafeEqual(actual, want)) {
    throw new PrismError({
      statusCode: 401,
      type: 'authentication_error',
      message: 'Invalid admin token',
    });
  }
}

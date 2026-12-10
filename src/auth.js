import {
  accessModeAllowsApi,
  findVirtualKey,
  findVirtualKeyById,
  getUserById,
  normalizeAccessMode,
} from './db.js';
import { PrismError } from './errors.js';
import { chatProxyMatches } from './secrets.js';

/** Header set by the chat route when it calls /v1. The value is a process secret. */
export const CHAT_PROXY_HEADER = 'x-prism-chat-proxy';
export const CHAT_KEY_HEADER = 'x-prism-key-id';

/**
 * @param {string | undefined} authorization
 * @returns {string | null}
 */
export function extractBearer(authorization) {
  if (!authorization || typeof authorization !== 'string') {
    return null;
  }
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

/**
 * @param {object} keyRecord
 * @param {{ allowChatOnly?: boolean }} [opts]
 */
function assertKeyUsable(keyRecord, opts = {}) {
  if (!keyRecord || keyRecord.status !== 'active') {
    throw new PrismError({
      statusCode: 401,
      type: 'authentication_error',
      message: 'Invalid virtual key',
    });
  }

  if (keyRecord.user_id) {
    const user = getUserById(keyRecord.user_id);
    if (!user) {
      throw new PrismError({
        statusCode: 403,
        type: 'permission_error',
        message:
          'This key is linked to a user that no longer exists. Ask an admin to fix the key before using the API.',
      });
    }
    const mode = normalizeAccessMode(user.access_mode);
    if (!accessModeAllowsApi(mode) && !opts.allowChatOnly) {
      throw new PrismError({
        statusCode: 403,
        type: 'permission_error',
        message:
          'This key is Chat-only. Use the Prism chat app, or ask an admin to set access to API or Both.',
      });
    }
  }

  return keyRecord;
}

/**
 * Authenticate a virtual key from the Authorization header.
 * Chat-only keys are rejected here. The chat route uses authenticateChatRequest.
 *
 * @param {string | undefined} authorization
 * @returns {object} keyRecord from SQLite
 */
export function authenticateVirtualKey(authorization) {
  const virtualKey = extractBearer(authorization);
  if (!virtualKey) {
    throw new PrismError({
      statusCode: 401,
      type: 'authentication_error',
      message: 'Missing or invalid Authorization Bearer token',
    });
  }

  return assertKeyUsable(findVirtualKey(virtualKey));
}

/**
 * Trust the chat route only when it presents the process secret and a key id.
 * A caller who only knows the virtual key cannot set this header to a working value.
 *
 * @param {import('fastify').FastifyRequest} request
 */
export function authenticateChatRequest(request) {
  const proxyHeader = request.headers[CHAT_PROXY_HEADER];
  if (!chatProxyMatches(proxyHeader)) {
    return authenticateVirtualKey(request.headers.authorization);
  }

  const keyId = Number(request.headers[CHAT_KEY_HEADER]);
  if (!Number.isInteger(keyId) || keyId <= 0) {
    throw new PrismError({
      statusCode: 401,
      type: 'authentication_error',
      message: 'Invalid virtual key',
    });
  }

  return assertKeyUsable(findVirtualKeyById(keyId), { allowChatOnly: true });
}

/**
 * Enforce model/alias allowlist on the key.
 * @param {object} keyRecord
 * @param {string} requestedModel
 */
export function assertModelAllowed(keyRecord, requestedModel) {
  let allowlist = [];
  try {
    allowlist = JSON.parse(keyRecord.model_allowlist || '[]');
  } catch {
    allowlist = [];
  }

  if (!allowlist.includes(requestedModel)) {
    throw new PrismError({
      statusCode: 403,
      type: 'model_not_allowed',
      message: `Model or alias '${requestedModel}' is not allowed for this key`,
    });
  }
}

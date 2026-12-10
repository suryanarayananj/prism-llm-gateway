/** Origins the live demo and local Vite apps use. Extra origins: PRISM_CORS_ORIGINS. */
const DEFAULT_ORIGINS = [
  'http://localhost:5173',
  'http://localhost:5174',
  'http://127.0.0.1:5173',
  'http://127.0.0.1:5174',
  'https://prism-chat-theta.vercel.app',
  'https://prism-admin-theta.vercel.app',
  'https://chat-ten-kohl-47.vercel.app',
];

export function allowedOrigins() {
  const extra = String(process.env.PRISM_CORS_ORIGINS || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  return [...new Set([...DEFAULT_ORIGINS, ...extra])];
}

export function isAllowedOrigin(origin) {
  if (!origin) {
    return true;
  }
  return allowedOrigins().includes(origin);
}

/** @type {import('@fastify/cors').FastifyCorsOptions['origin']} */
export function corsOriginOption(origin, callback) {
  if (!origin || isAllowedOrigin(origin)) {
    callback(null, true);
    return;
  }
  callback(null, false);
}

/**
 * Headers for hijacked SSE responses. Reflects only an allowlisted Origin.
 * @param {import('fastify').FastifyRequest} request
 */
export function streamCorsHeaders(request) {
  const origin = String(request.headers.origin || '');
  /** @type {Record<string, string>} */
  const headers = {
    Vary: 'Origin',
    'Access-Control-Expose-Headers':
      'x-prism-provider, x-prism-cache, x-prism-fallback, x-prism-escalation, x-prism-conversation-id, x-prism-verified, x-prism-cost-usd',
  };
  if (origin && isAllowedOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

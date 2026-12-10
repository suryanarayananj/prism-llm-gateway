import { pathToFileURL } from 'node:url';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import { resolveAdminToken } from './adminAuth.js';
import { config } from './config.js';
import { corsOriginOption } from './cors.js';
import { displayVirtualKey, initDb, listSeededVirtualKeys } from './db.js';
import { prismErrorHandler } from './errors.js';
import { registerChatRoutes } from './routes/chat.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerAppChatRoutes } from './routes/appChat.js';
import { initStateStore } from './stateStore.js';

export async function buildApp({ logger = true } = {}) {
  initDb();
  await initStateStore();

  const app = Fastify({ logger });

  await app.register(cors, {
    origin: corsOriginOption,
  });

  app.setErrorHandler(prismErrorHandler);

  app.get('/health', async () => ({
    status: 'ok',
    upstream: config.upstreamMode,
    aliases: Object.keys(config.modelAliases),
  }));

  await registerChatRoutes(app);
  await registerAdminRoutes(app);
  await registerAppChatRoutes(app);
  return app;
}

async function main() {
  if (process.env.NODE_ENV === 'production' && !resolveAdminToken()) {
    console.error('PRISM_ADMIN_TOKEN is required in production');
    process.exit(1);
  }

  const app = await buildApp();
  await app.listen({ port: config.port, host: config.host });

  const keys = listSeededVirtualKeys().map((key) => displayVirtualKey(key));
  app.log.info(
    {
      port: config.port,
      dbPath: config.dbPath,
      upstream: config.upstreamMode,
      seededKeys: keys.length,
      aliases: Object.keys(config.modelAliases),
    },
    'Prism gateway listening',
  );
}

const isDirectRun =
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

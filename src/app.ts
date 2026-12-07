import Fastify, { type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import type { PrismaClient } from '@prisma/client';
import { incidentRoutes } from './routes/incidents.js';
import { disasterRoutes } from './routes/disasters.js';
import { lostReportRoutes } from './routes/lost-reports.js';
import { foundReportRoutes } from './routes/found-reports.js';
import { matchSuggestionRoutes } from './routes/match-suggestions.js';

export type BuildAppOptions = {
  prisma: PrismaClient;
  logger?: boolean;
};

// A lost or found report is a few short text fields. 16 KB leaves plenty of room.
const BODY_LIMIT_BYTES = 16 * 1024;

// The return token is a key to a lost report, so it must not end up in the logs. No other
// path or query carries a secret (found reports have no token; the queue's ?disasterId= is not one).
function redactUrl(url: string) {
  return url.replace(/(\/lost-reports\/by-token\/)[^/?#]+/, '$1[redacted]');
}

export async function buildApp({ prisma, logger = true }: BuildAppOptions) {
  const app = Fastify({
    bodyLimit: BODY_LIMIT_BYTES,
    logger: logger && {
      serializers: {
        // Method and path only. Request bodies are never logged.
        req: (req: FastifyRequest) => ({ method: req.method, url: redactUrl(req.url) })
      }
    }
  });
  await app.register(cors, { origin: true });
  await app.register(helmet);

  app.get('/health', async () => ({ ok: true, service: 'disasterpaws-backend' }));

  await app.register(incidentRoutes);
  await app.register(disasterRoutes, { prisma });
  await app.register(lostReportRoutes, { prisma });
  await app.register(foundReportRoutes, { prisma });
  await app.register(matchSuggestionRoutes, { prisma });

  return app;
}

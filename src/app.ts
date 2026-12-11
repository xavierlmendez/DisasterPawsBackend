import Fastify, { type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import type { PrismaClient } from '@prisma/client';
import { incidentRoutes } from './routes/incidents.js';
import { disasterRoutes } from './routes/disasters.js';
import { lostReportRoutes } from './routes/lost-reports.js';
import { foundReportRoutes } from './routes/found-reports.js';
import { matchSuggestionRoutes } from './routes/match-suggestions.js';
import { isByTokenPath, redactReturnToken, sendLinkNotFound } from './reports/return-token.js';

export type BuildAppOptions = {
  prisma: PrismaClient;
  /** `true` logs to standard output. Tests may pass a stream to capture the log lines. */
  logger?: boolean | { stream: NodeJS.WritableStream };
};

// A lost or found report is a few short text fields. 16 KB leaves plenty of room.
const BODY_LIMIT_BYTES = 16 * 1024;

export async function buildApp({ prisma, logger = true }: BuildAppOptions) {
  const app = Fastify({
    bodyLimit: BODY_LIMIT_BYTES,
    logger: logger && {
      ...(typeof logger === 'object' ? { stream: logger.stream } : {}),
      serializers: {
        // Method and path only. Request bodies are never logged. A return token is a key to a
        // lost or found report, so it is cut out of the path. No other path or query carries a
        // secret (the queue's ?disasterId= is not one).
        req: (req: FastifyRequest) => ({ method: req.method, url: redactReturnToken(req.url) })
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

  // A by-token path the router cannot match (no token, a token too long for the router, an extra
  // segment) gets the same answer as an unknown token. Fastify's own 404 would log the path and
  // echo it back, token and all. Every other unknown path is answered as Fastify would, except
  // that anything shaped like a token is cut out of it first: a mistyped route can still carry one.
  app.setNotFoundHandler((req, reply) => {
    if (isByTokenPath(req.url)) return sendLinkNotFound(reply);
    const message = `Route ${req.method}:${redactReturnToken(req.url)} not found`;
    req.log.info(message);
    return reply.code(404).send({ message, error: 'Not Found', statusCode: 404 });
  });

  return app;
}

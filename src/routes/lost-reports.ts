import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { suggestAfterFiling } from '../matcher/run.js';
import { CLOSE_OUTCOMES, closeLostReport } from '../reports/close-lost-report.js';
import { infoRequestsForReport } from '../info-requests/info-requests.js';
import { answerInfoRequestHandler } from './info-request-answer.js';
import { guardByTokenRoute, newReturnToken, sendLinkNotFound } from '../reports/return-token.js';
import { FIVE_MINUTES_MS, contactSchema, coordinate, toIssues } from './report-fields.js';

const lostReportBody = z.object({
  disasterId: z
    .string({ error: 'Choose the disaster you are in.' })
    .min(1, { error: 'Choose the disaster you are in.' }),
  kind: z.enum(['DOG', 'CAT', 'BIRD', 'RABBIT', 'OTHER'], {
    error: 'Choose what kind of animal it is: dog, cat, bird, rabbit or other.'
  }),
  description: z
    .string({ error: 'Describe your pet in a few words.' })
    .trim()
    .min(1, { error: 'Describe your pet in a few words.' })
    .max(1000, { error: 'Keep the description under 1000 characters.' }),
  lastSeenPlace: z
    .string({ error: 'Say where your pet was last seen.' })
    .trim()
    .min(1, { error: 'Say where your pet was last seen.' })
    .max(200, { error: 'Keep the place under 200 characters.' }),
  lastSeenAt: z
    .iso.datetime({ offset: true, error: 'Give the date and time your pet was last seen.' })
    .refine((s) => new Date(s).getTime() <= Date.now() + FIVE_MINUTES_MS, {
      error: 'The time your pet was last seen cannot be in the future.'
    }),
  lastSeenLat: coordinate(90),
  lastSeenLng: coordinate(180),
  contact: contactSchema
}, { error: 'The report could not be read. Try sending it again.' });

const closeBody = z.object(
  {
    outcome: z.enum(CLOSE_OUTCOMES, {
      error: 'Choose what happened: my pet is home, my pet has passed, or I have stopped looking.'
    })
  },
  { error: 'The answer could not be read. Try sending it again.' }
);

export async function lostReportRoutes(app: FastifyInstance, { prisma }: { prisma: PrismaClient }) {
  app.post('/lost-reports', async (req, reply) => {
    const parsed = lostReportBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_report', issues: toIssues(parsed.error) });
    }
    const { disasterId, contact, lastSeenAt, ...report } = parsed.data;

    const disaster = await prisma.disaster.findFirst({
      where: { id: disasterId, endedAt: null },
      select: { id: true }
    });
    if (!disaster) return reply.code(404).send({ error: 'unknown_disaster' });

    // A nested create writes the contact details and the report in one transaction.
    // Only report fields are selected back, so contact details never reach the response.
    const created = await prisma.lostReport.create({
      data: {
        ...report,
        disaster: { connect: { id: disasterId } },
        lastSeenAt: new Date(lastSeenAt),
        returnToken: newReturnToken(),
        contact: { create: contact }
      },
      select: { id: true, returnToken: true, status: true, createdAt: true }
    });
    // The response is the same whether or not a match was suggested.
    await suggestAfterFiling(prisma, req.log, 'lost', created.id);
    return reply.code(201).send(created);
  });

  // Both by-token routes start with guardByTokenRoute: no caching, and a token of the wrong shape
  // gets the one "opens nothing" answer before the database is asked.
  app.get<{ Params: { token: string } }>('/lost-reports/by-token/:token', { onRequest: guardByTokenRoute }, async (req, reply) => {
    const report = await prisma.lostReport.findUnique({
      where: { returnToken: req.params.token },
      select: {
        id: true,
        createdAt: true,
        status: true,
        kind: true,
        description: true,
        lastSeenAt: true,
        lastSeenPlace: true,
        closedReason: true,
        closedAt: true,
        disaster: { select: { id: true, name: true, region: true } }
      }
    });
    if (!report) return sendLinkNotFound(reply);
    // Only this side's questions on this report, in this side's wording. Never an answer.
    return { ...report, infoRequests: await infoRequestsForReport(prisma, 'OWNER', report.id) };
  });

  // The owner closes her report: "What happened?" The answer is the same shape whether or not a
  // match was approved (architecture rule 1); the work is in src/reports/close-lost-report.ts.
  app.post<{ Params: { token: string } }>('/lost-reports/by-token/:token/close', { onRequest: guardByTokenRoute }, async (req, reply) => {
    const parsed = closeBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_close', issues: toIssues(parsed.error) });
    }
    const result = await closeLostReport(prisma, { returnToken: req.params.token, outcome: parsed.data.outcome });

    if (result.kind === 'not_found') return sendLinkNotFound(reply);
    if (result.kind === 'already_closed') {
      const { closedReason, closedAt } = result;
      return reply.code(409).send({ error: 'already_closed', closedReason, closedAt });
    }
    return reply.code(200).send(result.record);
  });

  // The owner answers a coordinator's question from the report's page. The request must be this
  // report's and asked of this side; anything else gets the one "opens nothing" answer.
  app.post<{ Params: { token: string; id: string } }>(
    '/lost-reports/by-token/:token/info-requests/:id/answer',
    { onRequest: guardByTokenRoute },
    answerInfoRequestHandler(prisma, 'OWNER')
  );
}

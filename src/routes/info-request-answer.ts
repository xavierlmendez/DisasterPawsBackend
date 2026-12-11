// The answer route on both return-link pages:
// POST /lost-reports/by-token/:token/info-requests/:id/answer (side OWNER) and the same under
// /found-reports (side HOLDER). Each is registered with guardByTokenRoute, so the token's shape is
// checked first, then the body here, then the database (day 8's order).
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { PrismaClient, ReportSide } from '@prisma/client';
import { z } from 'zod';
import { answerInfoRequest } from '../info-requests/info-requests.js';
import { sendLinkNotFound } from '../reports/return-token.js';
import { toIssues } from './report-fields.js';

const NO_ANSWER = 'Write your answer.';

const answerBody = z.object(
  {
    answer: z
      .string({ error: NO_ANSWER })
      .trim()
      .min(1, { error: NO_ANSWER })
      .max(1000, { error: 'Keep your answer under 1000 characters.' })
  },
  { error: 'Your answer could not be read. Try sending it again.' }
);

type AnswerRequest = FastifyRequest<{ Params: { token: string; id: string } }>;

export function answerInfoRequestHandler(prisma: PrismaClient, side: ReportSide) {
  return async (req: AnswerRequest, reply: FastifyReply) => {
    const parsed = answerBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_answer', issues: toIssues(parsed.error) });
    }
    const result = await answerInfoRequest(prisma, {
      side,
      returnToken: req.params.token,
      requestId: req.params.id,
      answer: parsed.data.answer
    });
    // A token that opens nothing, and a request that is not this report's and this side's, get the
    // one answer: the person learns nothing about requests elsewhere.
    if (result.kind === 'not_found') return sendLinkNotFound(reply);
    if (result.kind === 'already_answered') return reply.code(409).send({ error: 'already_answered' });
    if (result.kind === 'no_longer_needed') return reply.code(409).send({ error: 'no_longer_needed' });
    return reply.code(200).send({ id: result.id, answeredAt: result.answeredAt });
  };
}

// What a return-link page shows of the info requests on its own report, and the answer a person
// sends back from it.
//
// Rule 1: the page gets only this side's requests on this report, with the sentence written for
// this side. Never the answer (rule 2: it could hold a phone number, so it is not shown back even
// to the person who wrote it), the suggestion's or the decision's id, the coordinator's name, the
// note, the question's key or anything about the other side.
import type { Prisma, PrismaClient, ReportSide } from '@prisma/client';
import { sentenceFor } from './questions.js';

/** What a return-link page lists for one request. */
export type InfoRequestForPerson = {
  id: string;
  askedAt: Date;
  question: string;
  answeredAt: Date | null;
};

/** The suggestions of one report, seen from the side that filed it. */
function onReport(side: ReportSide, reportId: string): Prisma.MatchSuggestionWhereInput {
  return side === 'OWNER' ? { lostReportId: reportId } : { foundReportId: reportId };
}

/**
 * This side's requests on one report, oldest first. An unanswered one is listed only while its
 * suggestion still waits for information: once the suggestion is decided or withdrawn the question
 * is no longer asked. An answered one stays listed.
 */
export async function infoRequestsForReport(
  prisma: PrismaClient,
  side: ReportSide,
  reportId: string
): Promise<InfoRequestForPerson[]> {
  const rows = await prisma.infoRequest.findMany({
    where: {
      side,
      suggestion: onReport(side, reportId),
      OR: [{ answeredAt: { not: null } }, { suggestion: { status: 'NEEDS_INFO' } }]
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, createdAt: true, question: true, answeredAt: true }
  });
  return rows.map((r) => ({
    id: r.id,
    askedAt: r.createdAt,
    question: sentenceFor(r.question, side),
    answeredAt: r.answeredAt
  }));
}

export type AnswerResult =
  | { kind: 'answered'; id: string; answeredAt: Date }
  /** The token opens nothing, or the request is not this report's and this side's. */
  | { kind: 'not_found' }
  | { kind: 'already_answered' }
  /** The suggestion was decided, or withdrawn because the report was closed. */
  | { kind: 'no_longer_needed' };

/** Who the audit trail names for an answer. Owners and holders have no account. */
const ACTOR: Record<ReportSide, string> = { OWNER: 'owner', HOLDER: 'holder' };

/**
 * Stores a person's answer, in one transaction with its audit entry. The answer is written only if
 * the request is still unanswered (a conditional update, as for decisions), so two answers at once
 * store one.
 */
export async function answerInfoRequest(
  prisma: PrismaClient,
  input: { side: ReportSide; returnToken: string; requestId: string; answer: string }
): Promise<AnswerResult> {
  const { side, returnToken, requestId, answer } = input;

  return prisma.$transaction(async (tx: Prisma.TransactionClient): Promise<AnswerResult> => {
    const report =
      side === 'OWNER'
        ? await tx.lostReport.findUnique({ where: { returnToken }, select: { id: true } })
        : await tx.foundReport.findUnique({ where: { returnToken }, select: { id: true } });
    if (!report) return { kind: 'not_found' };

    const request = await tx.infoRequest.findFirst({
      where: { id: requestId, side, suggestion: onReport(side, report.id) },
      select: { id: true, suggestionId: true, answeredAt: true }
    });
    if (!request) return { kind: 'not_found' };
    if (request.answeredAt) return { kind: 'already_answered' };

    // Read the suggestion's status under a shared row lock. A decision or a report's close moves
    // the status with an UPDATE, which takes the row lock: if one is under way, this waits for it
    // and then reads the committed status, and while this holds the lock, they wait for the answer.
    const [suggestion] = await tx.$queryRaw<{ status: string }[]>`
      SELECT "status"::text AS "status" FROM "MatchSuggestion" WHERE "id" = ${request.suggestionId} FOR SHARE`;
    if (suggestion?.status !== 'NEEDS_INFO') return { kind: 'no_longer_needed' };

    // Only if still unanswered. A second answer at the same moment waits for this row lock,
    // re-checks the WHERE against the committed row and updates nothing.
    const answeredAt = new Date();
    const moved = await tx.infoRequest.updateMany({
      where: { id: request.id, answeredAt: null },
      data: { answer, answeredAt }
    });
    if (moved.count === 0) return { kind: 'already_answered' };

    // Ids and the side only: never the answer or the question's sentence.
    await tx.auditEntry.create({
      data: {
        actor: ACTOR[side],
        action: 'info_request.answered',
        subjectType: 'MatchSuggestion',
        subjectId: request.suggestionId,
        detail: { infoRequestId: request.id, side }
      }
    });

    return { kind: 'answered', id: request.id, answeredAt };
  });
}

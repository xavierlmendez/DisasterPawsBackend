// A coordinator's ruling on a match suggestion, written in one transaction: the suggestion's
// status, the Decision, the Introduction when approved, the InfoRequest when more information is
// asked for, and the audit entries. Nothing here
// contacts anyone: an Introduction row is a record that a person approved the match, and its
// notified-at fields stay empty until a notifier exists (architecture rule 1, ADR 0001).
import { Prisma, type DecisionOutcome, type InfoQuestion, type PrismaClient, type ReportSide, type SuggestionStatus } from '@prisma/client';
import { lockReports, type ReportKind } from '../reports/close-report.js';

export type DecideInput = {
  suggestionId: string;
  outcome: DecisionOutcome;
  /** The name the coordinator typed. Not verified: there is no sign-in yet. */
  coordinator: string;
  note?: string;
  /** NEEDS_INFO only: which side is asked, and which set question. */
  askSide?: ReportSide;
  question?: InfoQuestion;
};

export type DecideResult =
  | {
      kind: 'decided';
      decision: { id: string; createdAt: Date; outcome: DecisionOutcome; coordinator: string; note: string | null };
      suggestion: { id: string; status: SuggestionStatus };
      introduction: { id: string; createdAt: Date } | null;
      infoRequest: { id: string; side: ReportSide; question: InfoQuestion } | null;
    }
  | { kind: 'unknown_suggestion' }
  | { kind: 'already_decided'; status: SuggestionStatus }
  /** The side asked still has an unanswered request on this suggestion. Nothing was written. */
  | { kind: 'request_open' }
  /** The suggestion is still open but one of its reports is closed. Nothing was written. */
  | { kind: 'report_closed'; report: ReportKind };

// Thrown inside the transaction to roll back the status move when the ask is refused.
class RequestOpen extends Error {}

/** A suggestion can still be decided while it is in one of these states. */
export const OPEN_SUGGESTION_STATUSES: SuggestionStatus[] = ['PENDING', 'NEEDS_INFO'];

// The outcome and the status it moves the suggestion to have the same names.
const STATUS_FOR: Record<DecisionOutcome, SuggestionStatus> = {
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  NEEDS_INFO: 'NEEDS_INFO'
};

export async function decide(prisma: PrismaClient, input: DecideInput): Promise<DecideResult> {
  const { suggestionId, outcome, coordinator } = input;
  const note = input.note ?? null;
  if (outcome === 'NEEDS_INFO' && (!input.askSide || !input.question)) {
    throw new Error('A NEEDS_INFO decision must name a side and a question.');
  }
  if (outcome !== 'NEEDS_INFO' && (input.askSide || input.question)) {
    throw new Error('Only a NEEDS_INFO decision names a side and a question.');
  }

  try {
    return await decideInTransaction(prisma, input, note);
  } catch (err) {
    if (err instanceof RequestOpen) return { kind: 'request_open' };
    // Two asks to the same side at once: the partial unique index in the day 9 migration lets one
    // unanswered request per side per suggestion, so the loser's transaction fails and writes
    // nothing.
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === 'P2002' &&
      outcome === 'NEEDS_INFO'
    ) {
      return { kind: 'request_open' };
    }
    throw err;
  }
}

async function decideInTransaction(prisma: PrismaClient, input: DecideInput, note: string | null): Promise<DecideResult> {
  const { suggestionId, outcome, coordinator } = input;
  return prisma.$transaction(async (tx: Prisma.TransactionClient): Promise<DecideResult> => {
    const ids = await tx.matchSuggestion.findUnique({
      where: { id: suggestionId },
      select: { lostReportId: true, foundReportId: true }
    });
    if (!ids) return { kind: 'unknown_suggestion' };

    // Both reports first, lost before found, FOR SHARE (lock order, src/reports/close-report.ts).
    // A close holds its report FOR UPDATE until it has withdrawn the report's suggestions, so a
    // decision that arrives during a close waits here and then reads the report as closed; a
    // close that arrives during a decision waits for it. Nothing is approved, and no
    // introduction made, on a report that is closed by the time this commits.
    const reports = await lockReports(tx, { lost: [ids.lostReportId], found: [ids.foundReportId] }, 'SHARE');
    const closedSide: ReportKind | null =
      reports.lost.get(ids.lostReportId) !== 'OPEN'
        ? 'LOST'
        : reports.found.get(ids.foundReportId) !== 'OPEN'
          ? 'FOUND'
          : null;
    if (closedSide) {
      // Nothing is written. A suggestion already decided or withdrawn says so, as before; one
      // still open on a closed report (only rows written before day 10 could be) is refused.
      const current = await tx.matchSuggestion.findUniqueOrThrow({ where: { id: suggestionId }, select: { status: true } });
      if (!OPEN_SUGGESTION_STATUSES.includes(current.status)) return { kind: 'already_decided', status: current.status };
      return { kind: 'report_closed', report: closedSide };
    }

    // The status moves only if it is still open. This is a single conditional UPDATE, so when
    // two coordinators decide at once, Postgres makes the second wait for the first one's row
    // lock, re-checks the WHERE against the committed row and updates nothing. That one loses.
    const moved = await tx.matchSuggestion.updateMany({
      where: { id: suggestionId, status: { in: OPEN_SUGGESTION_STATUSES } },
      data: { status: STATUS_FOR[outcome] }
    });
    if (moved.count === 0) {
      // Nothing was written; say why.
      const current = await tx.matchSuggestion.findUniqueOrThrow({
        where: { id: suggestionId },
        select: { status: true }
      });
      return { kind: 'already_decided', status: current.status };
    }

    // An ask goes to one side at a time, and that side can have only one unanswered request on
    // this suggestion (suggestions before info requests). The status move above holds the
    // suggestion's row lock, so a second ask waits here until the first has committed, and then
    // sees its request.
    if (outcome === 'NEEDS_INFO') {
      const open = await tx.infoRequest.count({
        where: { suggestionId, side: input.askSide, answeredAt: null }
      });
      if (open > 0) throw new RequestOpen();
    }

    const decision = await tx.decision.create({
      data: { suggestionId, outcome, coordinator, note },
      select: { id: true, createdAt: true, outcome: true, coordinator: true, note: true }
    });

    // The detail names the decision and its outcome only. The note and the report text stay
    // out of the audit trail.
    await tx.auditEntry.create({
      data: {
        actor: coordinator,
        action: 'decision.recorded',
        subjectType: 'MatchSuggestion',
        subjectId: suggestionId,
        detail: { decisionId: decision.id, outcome }
      }
    });

    let introduction: { id: string; createdAt: Date } | null = null;
    if (outcome === 'APPROVED') {
      // THE ONLY PLACE IN THE CODEBASE THAT CREATES AN INTRODUCTION. It is reached only after a
      // person approved the match, and the Introduction points at that APPROVED decision.
      // Nothing is sent: ownerNotifiedAt and holderNotifiedAt stay null (no notifier yet).
      introduction = await tx.introduction.create({
        data: { suggestionId, decisionId: decision.id },
        select: { id: true, createdAt: true }
      });
      await tx.auditEntry.create({
        data: {
          actor: coordinator,
          action: 'introduction.created',
          subjectType: 'MatchSuggestion',
          subjectId: suggestionId,
          detail: { introductionId: introduction.id, decisionId: decision.id }
        }
      });
    }

    let infoRequest: { id: string; side: ReportSide; question: InfoQuestion } | null = null;
    if (outcome === 'NEEDS_INFO' && input.askSide && input.question) {
      // The question reaches only the side named, on its own return-link page. It is one of the
      // set questions in src/info-requests/questions.ts; the note stays with the decision.
      infoRequest = await tx.infoRequest.create({
        data: { decisionId: decision.id, suggestionId, side: input.askSide, question: input.question },
        select: { id: true, side: true, question: true }
      });
      // Ids and the side only: never the question's sentence, the note or an answer.
      await tx.auditEntry.create({
        data: {
          actor: coordinator,
          action: 'info_request.created',
          subjectType: 'MatchSuggestion',
          subjectId: suggestionId,
          detail: { infoRequestId: infoRequest.id, decisionId: decision.id, side: infoRequest.side }
        }
      });
    }

    return {
      kind: 'decided',
      decision,
      suggestion: { id: suggestionId, status: STATUS_FOR[outcome] },
      introduction,
      infoRequest
    };
  });
}

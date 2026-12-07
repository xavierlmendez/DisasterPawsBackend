// A coordinator's ruling on a match suggestion, written in one transaction: the suggestion's
// status, the Decision, the Introduction when approved, and the audit entries. Nothing here
// contacts anyone: an Introduction row is a record that a person approved the match, and its
// notified-at fields stay empty until a notifier exists (architecture rule 1, ADR 0001).
import type { DecisionOutcome, Prisma, PrismaClient, SuggestionStatus } from '@prisma/client';

export type DecideInput = {
  suggestionId: string;
  outcome: DecisionOutcome;
  /** The name the coordinator typed. Not verified: there is no sign-in yet. */
  coordinator: string;
  note?: string;
};

export type DecideResult =
  | {
      kind: 'decided';
      decision: { id: string; createdAt: Date; outcome: DecisionOutcome; coordinator: string; note: string | null };
      suggestion: { id: string; status: SuggestionStatus };
      introduction: { id: string; createdAt: Date } | null;
    }
  | { kind: 'unknown_suggestion' }
  | { kind: 'already_decided'; status: SuggestionStatus };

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

  return prisma.$transaction(async (tx: Prisma.TransactionClient): Promise<DecideResult> => {
    // The status moves only if it is still open. This is a single conditional UPDATE, so when
    // two coordinators decide at once, Postgres makes the second wait for the first one's row
    // lock, re-checks the WHERE against the committed row and updates nothing. That one loses.
    const moved = await tx.matchSuggestion.updateMany({
      where: { id: suggestionId, status: { in: OPEN_SUGGESTION_STATUSES } },
      data: { status: STATUS_FOR[outcome] }
    });
    if (moved.count === 0) {
      // Nothing was written; say why.
      const current = await tx.matchSuggestion.findUnique({
        where: { id: suggestionId },
        select: { status: true }
      });
      if (!current) return { kind: 'unknown_suggestion' };
      return { kind: 'already_decided', status: current.status };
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

    return {
      kind: 'decided',
      decision,
      suggestion: { id: suggestionId, status: STATUS_FOR[outcome] },
      introduction
    };
  });
}

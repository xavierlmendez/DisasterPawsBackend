// An owner closes her lost report by its return link, written in one transaction: the lost
// report's status and close reason, the reunion when her pet is home, the found report from an
// approved match when there is exactly one, the withdrawal of the report's open match
// suggestions, and the audit entries.
//
// Architecture rule 1: the owner must not learn from this, its timing aside, whether a match was
// approved. The result for the owner is the same shape whether or not a found report was linked;
// `how` and the found report stay inside this module and the audit trail.
import type { CloseReason, Prisma, PrismaClient, ReunionHow } from '@prisma/client';
import { OPEN_SUGGESTION_STATUSES } from '../decisions/decide.js';

/** What the owner answered to "What happened?". */
export type CloseOutcome = 'HOME' | 'DIED' | 'STOPPED_LOOKING';

export const CLOSE_OUTCOMES = ['HOME', 'DIED', 'STOPPED_LOOKING'] as const satisfies readonly CloseOutcome[];

const REASON_FOR: Record<CloseOutcome, CloseReason> = {
  HOME: 'REUNITED',
  DIED: 'DECEASED',
  STOPPED_LOOKING: 'WITHDRAWN_BY_OWNER'
};

/** Who the audit trail names for everything an owner does. Owners have no account. */
const ACTOR = 'owner';

/** The only thing the owner is told. Never `how`, never a found report. */
export type ClosedRecord = {
  status: 'CLOSED';
  closedReason: CloseReason;
  closedAt: Date;
  reunion: { id: string; confirmedAt: Date } | null;
};

export type CloseResult =
  | { kind: 'closed'; record: ClosedRecord }
  | { kind: 'not_found' }
  | { kind: 'already_closed'; closedReason: CloseReason | null; closedAt: Date | null };

export async function closeLostReport(
  prisma: PrismaClient,
  input: { returnToken: string; outcome: CloseOutcome }
): Promise<CloseResult> {
  const closedReason = REASON_FOR[input.outcome];

  return prisma.$transaction(async (tx: Prisma.TransactionClient): Promise<CloseResult> => {
    const lost = await tx.lostReport.findUnique({
      where: { returnToken: input.returnToken },
      select: { id: true, disasterId: true }
    });
    if (!lost) return { kind: 'not_found' };

    // The report closes only if it is still open. As in decide.ts, this is a single conditional
    // UPDATE: when two requests arrive at once, the second waits for the first one's row lock,
    // re-checks the WHERE against the committed row and updates nothing.
    const closedAt = new Date();
    const moved = await tx.lostReport.updateMany({
      where: { id: lost.id, status: 'OPEN' },
      data: { status: 'CLOSED', closedReason, closedAt }
    });
    if (moved.count === 0) {
      // Already closed. The same answer again changes nothing and gets the stored record back;
      // a different answer is refused.
      const current = await tx.lostReport.findUniqueOrThrow({
        where: { id: lost.id },
        select: { closedReason: true, closedAt: true, reunion: { select: { id: true, confirmedAt: true } } }
      });
      if (current.closedReason !== closedReason || !current.closedAt) {
        return { kind: 'already_closed', closedReason: current.closedReason, closedAt: current.closedAt };
      }
      return {
        kind: 'closed',
        record: { status: 'CLOSED', closedReason, closedAt: current.closedAt, reunion: current.reunion ?? null }
      };
    }

    // Nothing in the coordinator's queue may invite anyone to contact this owner now. Only
    // suggestions still open are moved, and the rows actually moved are the ones audited, so a
    // suggestion decided a moment earlier keeps its decision.
    const withdrawn = await tx.matchSuggestion.updateManyAndReturn({
      where: { lostReportId: lost.id, status: { in: OPEN_SUGGESTION_STATUSES } },
      data: { status: 'WITHDRAWN' },
      select: { id: true }
    });

    let reunion: { id: string; confirmedAt: Date } | null = null;
    let linkedFoundReportId: string | null = null;
    if (input.outcome === 'HOME') {
      linkedFoundReportId = await closeMatchedFoundReport(tx, lost.id, closedAt);
      const how: ReunionHow = linkedFoundReportId ? 'THROUGH_MATCH' : 'ANOTHER_WAY';
      reunion = await tx.reunion.create({
        data: { lostReportId: lost.id, foundReportId: linkedFoundReportId, disasterId: lost.disasterId, how },
        select: { id: true, confirmedAt: true }
      });
    }

    // Ids, reasons and counts only: no report text, no contact details.
    await tx.auditEntry.create({
      data: {
        actor: ACTOR,
        action: 'lost_report.closed',
        subjectType: 'LostReport',
        subjectId: lost.id,
        detail: { closedReason, withdrawnSuggestions: withdrawn.length }
      }
    });
    if (reunion) {
      await tx.auditEntry.create({
        data: {
          actor: ACTOR,
          action: 'reunion.confirmed',
          subjectType: 'Reunion',
          subjectId: reunion.id,
          detail: {
            lostReportId: lost.id,
            foundReportId: linkedFoundReportId,
            how: linkedFoundReportId ? 'THROUGH_MATCH' : 'ANOTHER_WAY'
          }
        }
      });
    }
    if (reunion && linkedFoundReportId) {
      await tx.auditEntry.create({
        data: {
          actor: ACTOR,
          action: 'found_report.closed',
          subjectType: 'FoundReport',
          subjectId: linkedFoundReportId,
          detail: { closedReason: 'REUNITED', reunionId: reunion.id, lostReportId: lost.id }
        }
      });
    }
    for (const s of withdrawn) {
      await tx.auditEntry.create({
        data: {
          actor: ACTOR,
          action: 'suggestion.withdrawn',
          subjectType: 'MatchSuggestion',
          subjectId: s.id,
          detail: { lostReportId: lost.id, closedReason }
        }
      });
    }

    return { kind: 'closed', record: { status: 'CLOSED', closedReason, closedAt, reunion } };
  });
}

/**
 * When exactly one approved match with an introduction exists for the lost report, and its found
 * report is still open with no reunion, closes that found report as REUNITED and returns its id.
 * Otherwise touches nothing and returns null: with no approval there is nothing to link, and with
 * two or more the app cannot tell which animal came home.
 *
 * Known gap: if the pet came home another way while one approved introduction exists, that found
 * report is closed wrongly. The owner cannot be asked without revealing the approval until
 * introductions are delivered. See docs/architecture.md.
 */
async function closeMatchedFoundReport(
  tx: Prisma.TransactionClient,
  lostReportId: string,
  closedAt: Date
): Promise<string | null> {
  const approved = await tx.matchSuggestion.findMany({
    where: { lostReportId, status: 'APPROVED', introduction: { isNot: null } },
    select: { foundReportId: true }
  });
  if (approved.length !== 1) return null;
  const foundReportId = approved[0].foundReportId;
  // Conditional, like the lost report's close: a found report another owner has just closed is
  // left alone.
  const moved = await tx.foundReport.updateMany({
    where: { id: foundReportId, status: 'OPEN', reunion: { is: null } },
    data: { status: 'CLOSED', closedReason: 'REUNITED', closedAt }
  });
  return moved.count === 1 ? foundReportId : null;
}

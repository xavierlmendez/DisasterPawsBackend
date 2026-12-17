// An owner closes her lost report by its return link, written in one transaction: the lost
// report's status and close reason, the reunion when her pet is home, the found report from an
// approved match when there is exactly one, the withdrawal of the open match suggestions on
// every report it closes, and the audit entries. The closing and withdrawing is close-report.ts's
// closeReport, called once for the lost report and once for a linked found report.
//
// Architecture rule 1: the owner must not learn from this, its timing aside, whether a match was
// approved. The result for the owner is the same shape whether or not a found report was linked;
// `how` and the found report stay inside this module and the audit trail.
import type { CloseReason, Prisma, PrismaClient, ReunionHow } from '@prisma/client';
import { closeReport, lockOpenSuggestions, lockReports } from './close-report.js';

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

    // The lost report first (lock order, close-report.ts). When two requests arrive at once, the
    // second waits here for the first one's lock, then reads the committed status.
    const locked = await lockReports(tx, { lost: [lost.id] }, 'UPDATE');
    if (locked.lost.get(lost.id) !== 'OPEN') {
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

    // Then the found report from an approved match, if there is one to link; then every open
    // suggestion on either report, in one statement. Only after that is anything written, so this
    // transaction never waits for a report while it holds a suggestion.
    const linkedFoundReportId = input.outcome === 'HOME' ? await lockMatchedFoundReport(tx, lost.id) : null;
    await lockOpenSuggestions(tx, { lostReportId: lost.id, foundReportId: linkedFoundReportId ?? undefined });

    const closedAt = new Date();
    const lostClosed = await closeReport(tx, { report: 'LOST', id: lost.id, closedReason, actor: ACTOR, closedAt });
    if (!lostClosed.closed) throw new Error('The lost report was locked open and did not close.');

    let reunion: { id: string; confirmedAt: Date } | null = null;
    if (input.outcome === 'HOME') {
      const how: ReunionHow = linkedFoundReportId ? 'THROUGH_MATCH' : 'ANOTHER_WAY';
      reunion = await tx.reunion.create({
        data: { lostReportId: lost.id, foundReportId: linkedFoundReportId, disasterId: lost.disasterId, how },
        select: { id: true, confirmedAt: true }
      });
      // Ids, reasons and counts only: no report text, no contact details.
      await tx.auditEntry.create({
        data: {
          actor: ACTOR,
          action: 'reunion.confirmed',
          subjectType: 'Reunion',
          subjectId: reunion.id,
          detail: { lostReportId: lost.id, foundReportId: linkedFoundReportId, how }
        }
      });
    }
    if (reunion && linkedFoundReportId) {
      // The animal is home, so the open suggestions pointing at it from other owners' lost reports
      // are withdrawn too: nobody may be introduced to an animal that has gone home.
      const foundClosed = await closeReport(tx, {
        report: 'FOUND',
        id: linkedFoundReportId,
        closedReason: 'REUNITED',
        actor: ACTOR,
        closedAt,
        detail: { reunionId: reunion.id, lostReportId: lost.id }
      });
      if (!foundClosed.closed) throw new Error('The linked found report was locked open and did not close.');
    }

    return { kind: 'closed', record: { status: 'CLOSED', closedReason, closedAt, reunion } };
  });
}

/**
 * When exactly one approved match with an introduction exists for the lost report, and its found
 * report is still open with no reunion, locks that found report and returns its id. Otherwise
 * touches nothing and returns null: with no approval there is nothing to link, and with two or more
 * the app cannot tell which animal came home.
 *
 * The caller holds the lost report's lock, so no approval on it can be recorded meanwhile: a
 * decision locks the lost report first (decide.ts) and waits.
 *
 * Known gap: if the pet came home another way while one approved introduction exists, that found
 * report is closed wrongly. The owner cannot be asked without revealing the approval until
 * introductions are delivered. See docs/architecture.md.
 */
async function lockMatchedFoundReport(tx: Prisma.TransactionClient, lostReportId: string): Promise<string | null> {
  const approved = await tx.matchSuggestion.findMany({
    where: { lostReportId, status: 'APPROVED', introduction: { isNot: null } },
    select: { foundReportId: true }
  });
  if (approved.length !== 1) return null;
  const foundReportId = approved[0].foundReportId;
  const locked = await lockReports(tx, { found: [foundReportId] }, 'UPDATE');
  // A found report another owner has just closed is left alone.
  if (locked.found.get(foundReportId) !== 'OPEN') return null;
  const reunited = await tx.reunion.count({ where: { foundReportId } });
  return reunited === 0 ? foundReportId : null;
}

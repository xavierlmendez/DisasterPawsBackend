// Closing a report, lost or found, and withdrawing every match suggestion still open on it. This
// is the only code that sets a report to CLOSED or a suggestion to WITHDRAWN: the owner's close
// (close-lost-report.ts) calls it for her lost report and, on a reunion through a match, for the
// found report too; days 53 and 54 (delete, expiry) are to call it as well.
//
// The rule it keeps: no PENDING or NEEDS_INFO suggestion ever points at a report that is not OPEN.
// There is no database trigger for it. It holds because every transaction that closes a report,
// decides a suggestion or writes new suggestions takes its row locks in one order:
//
//   LOCK ORDER
//   1. lost reports before found reports (several of one kind: by id),
//   2. reports before suggestions (several suggestions: by id),
//   3. suggestions before info requests.
//
// A close takes its reports FOR UPDATE; a decision (decide.ts) and the matcher's write (run.ts)
// take theirs FOR SHARE and re-read the status under the lock. So a decision or a matcher run that
// starts while a close is under way waits for it and then sees the report closed, and a close that
// starts while one of them is under way waits for it and then withdraws what it wrote. Taking the
// locks in the same order everywhere is what keeps two of them from waiting on each other forever.
import { Prisma, type CloseReason } from '@prisma/client';

/** Which kind of report a close is about. Also stored in `suggestion.withdrawn` audit details. */
export type ReportKind = 'LOST' | 'FOUND';

/** How a lock is taken: FOR UPDATE by a close, FOR SHARE by anything that only needs it to stay open. */
export type LockMode = 'UPDATE' | 'SHARE';

/** The suggestion statuses still waiting for a coordinator. Only these are withdrawn. */
const OPEN_STATUSES = ['PENDING', 'NEEDS_INFO'] as const;

/**
 * Locks the given reports in the lock order (lost before found, each by id) and returns the status
 * of each one found, read under the lock. Ids that do not exist are left out of the answer.
 */
export async function lockReports(
  tx: Prisma.TransactionClient,
  reports: { lost?: string[]; found?: string[] },
  mode: LockMode
): Promise<{ lost: Map<string, string>; found: Map<string, string> }> {
  // The mode is one of two fixed words, never anything a person sent.
  const lockClause = Prisma.raw(mode === 'UPDATE' ? 'FOR UPDATE' : 'FOR SHARE');
  const lostIds = [...new Set(reports.lost ?? [])].sort();
  const foundIds = [...new Set(reports.found ?? [])].sort();
  const lost = new Map<string, string>();
  const found = new Map<string, string>();
  // ORDER BY before the lock clause: Postgres locks the rows in the order it returns them.
  if (lostIds.length > 0) {
    const rows = await tx.$queryRaw<{ id: string; status: string }[]>(Prisma.sql`
      SELECT "id", "status"::text AS "status" FROM "LostReport"
      WHERE "id" = ANY(${lostIds}) ORDER BY "id" ${lockClause}`);
    for (const r of rows) lost.set(r.id, r.status);
  }
  if (foundIds.length > 0) {
    const rows = await tx.$queryRaw<{ id: string; status: string }[]>(Prisma.sql`
      SELECT "id", "status"::text AS "status" FROM "FoundReport"
      WHERE "id" = ANY(${foundIds}) ORDER BY "id" ${lockClause}`);
    for (const r of rows) found.set(r.id, r.status);
  }
  return { lost, found };
}

/**
 * Locks, FOR UPDATE and by id, every open suggestion pointing at the given reports, in one
 * statement. A close that withdraws on both sides calls this once for both, after it has locked
 * both reports and before it withdraws anything: two statements could take the suggestion locks
 * out of id order and wait on another close doing the same.
 */
export async function lockOpenSuggestions(
  tx: Prisma.TransactionClient,
  reports: { lostReportId?: string; foundReportId?: string }
): Promise<void> {
  const lostId = reports.lostReportId ?? null;
  const foundId = reports.foundReportId ?? null;
  if (!lostId && !foundId) return;
  await tx.$queryRaw`
    SELECT "id" FROM "MatchSuggestion"
    WHERE ("lostReportId" = ${lostId} OR "foundReportId" = ${foundId})
      AND "status"::text IN ('PENDING', 'NEEDS_INFO')
    ORDER BY "id" FOR UPDATE`;
}

export type CloseReportInput = {
  report: ReportKind;
  id: string;
  closedReason: CloseReason;
  /** Who the audit trail names: whoever closed the report (today always `owner`). */
  actor: string;
  /** When it closed. A reunion closes both its reports with the same time. */
  closedAt: Date;
  /** More ids for the report's own `…closed` audit entry. Ids and reasons only, never text. */
  detail?: Record<string, string | number | null>;
};

export type CloseReportResult =
  | { closed: true; closedAt: Date; withdrawnSuggestionIds: string[] }
  /** The report was not OPEN (or does not exist). Nothing was written. */
  | { closed: false };

/**
 * Closes one report if it is still OPEN, withdraws every PENDING or NEEDS_INFO suggestion that
 * points at it, and writes the report's `lost_report.closed` or `found_report.closed` audit entry
 * and one `suggestion.withdrawn` entry per suggestion actually moved. Must run inside the caller's
 * transaction; it takes its own locks in the lock order, and a caller closing two reports takes
 * them all first (see close-lost-report.ts).
 */
export async function closeReport(tx: Prisma.TransactionClient, input: CloseReportInput): Promise<CloseReportResult> {
  const { report, id, closedReason, actor, closedAt } = input;
  const isLost = report === 'LOST';

  // Reports, then suggestions. When the caller already holds these locks, taking them again
  // waits for nothing.
  const locked = await lockReports(tx, isLost ? { lost: [id] } : { found: [id] }, 'UPDATE');
  if ((isLost ? locked.lost : locked.found).get(id) !== 'OPEN') return { closed: false };
  await lockOpenSuggestions(tx, isLost ? { lostReportId: id } : { foundReportId: id });

  const data = { status: 'CLOSED' as const, closedReason, closedAt };
  const moved = isLost
    ? await tx.lostReport.updateMany({ where: { id, status: 'OPEN' }, data })
    : await tx.foundReport.updateMany({ where: { id, status: 'OPEN' }, data });
  if (moved.count === 0) return { closed: false };

  // Nothing in the coordinator's queue may invite anyone to contact this person now. Only
  // suggestions still open are moved, and the rows actually moved are the ones audited, so a
  // suggestion decided a moment earlier keeps its decision.
  const withdrawn = await tx.matchSuggestion.updateManyAndReturn({
    where: { ...(isLost ? { lostReportId: id } : { foundReportId: id }), status: { in: [...OPEN_STATUSES] } },
    data: { status: 'WITHDRAWN' },
    select: { id: true, lostReportId: true, foundReportId: true }
  });

  // Ids, reasons and counts only: no report text, no contact details.
  await tx.auditEntry.create({
    data: {
      actor,
      action: isLost ? 'lost_report.closed' : 'found_report.closed',
      subjectType: isLost ? 'LostReport' : 'FoundReport',
      subjectId: id,
      detail: { closedReason, withdrawnSuggestions: withdrawn.length, ...input.detail }
    }
  });
  for (const s of withdrawn) {
    await tx.auditEntry.create({
      data: {
        actor,
        action: 'suggestion.withdrawn',
        subjectType: 'MatchSuggestion',
        subjectId: s.id,
        // Day 7's entries held lostReportId and closedReason; those keys stay so old and new read alike.
        detail: { lostReportId: s.lostReportId, foundReportId: s.foundReportId, closedReport: report, closedReason }
      }
    });
  }

  return { closed: true, closedAt, withdrawnSuggestionIds: withdrawn.map((s) => s.id) };
}

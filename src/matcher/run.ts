// Runs the rules in rules.ts against the database: a new report is compared with the open
// reports of the other type in the same disaster, and the best pairs become PENDING match
// suggestions for a coordinator. Nothing here contacts anyone.
import type { PrismaClient } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';
import { scoreMatch, type FoundSide, type LostSide } from './rules.js';

/** At most this many suggestions are written for one new report. */
export const MAX_SUGGESTIONS_PER_REPORT = 5;

// Report fields the rules need. Never contact details.
const lostFields = {
  id: true, disasterId: true, kind: true, description: true,
  lastSeenAt: true, lastSeenPlace: true, lastSeenLat: true, lastSeenLng: true
} as const;
const foundFields = {
  id: true, disasterId: true, kind: true, description: true,
  foundAt: true, foundPlace: true, foundLat: true, foundLng: true
} as const;

type Pair = { lostReportId: string; foundReportId: string; score: number; reasons: string[] };

// Keeps the best pairs and writes them. Pairs already suggested are skipped, so running the
// matcher twice never fails and never duplicates. Returns the ids of new suggestions.
async function writeBest(prisma: PrismaClient, pairs: Pair[]): Promise<string[]> {
  const best = pairs.sort((a, b) => b.score - a.score).slice(0, MAX_SUGGESTIONS_PER_REPORT);
  if (best.length === 0) return [];
  const created = await prisma.matchSuggestion.createManyAndReturn({
    data: best.map((p) => ({ ...p, status: 'PENDING' as const })),
    skipDuplicates: true,
    select: { id: true }
  });
  return created.map((s) => s.id);
}

export async function suggestForFoundReport(prisma: PrismaClient, foundReportId: string): Promise<string[]> {
  const found = await prisma.foundReport.findFirst({
    where: { id: foundReportId, status: 'OPEN' },
    select: foundFields
  });
  if (!found) return [];
  const candidates = await prisma.lostReport.findMany({
    where: { disasterId: found.disasterId, kind: found.kind, status: 'OPEN' },
    select: lostFields
  });
  const pairs: Pair[] = [];
  for (const lost of candidates) {
    const match = scoreMatch(lost as LostSide, found as FoundSide);
    if (match) pairs.push({ lostReportId: lost.id, foundReportId: found.id, ...match });
  }
  return writeBest(prisma, pairs);
}

export async function suggestForLostReport(prisma: PrismaClient, lostReportId: string): Promise<string[]> {
  const lost = await prisma.lostReport.findFirst({
    where: { id: lostReportId, status: 'OPEN' },
    select: lostFields
  });
  if (!lost) return [];
  const candidates = await prisma.foundReport.findMany({
    where: { disasterId: lost.disasterId, kind: lost.kind, status: 'OPEN' },
    select: foundFields
  });
  const pairs: Pair[] = [];
  for (const found of candidates) {
    const match = scoreMatch(lost as LostSide, found as FoundSide);
    if (match) pairs.push({ lostReportId: lost.id, foundReportId: found.id, ...match });
  }
  return writeBest(prisma, pairs);
}

/**
 * Runs the matcher for a report that was just filed. A matcher failure must never fail the
 * filing, so errors are caught and logged with the report id and error type only: no report
 * text and no contact details (database errors can quote the values they were given).
 */
export async function suggestAfterFiling(
  prisma: PrismaClient,
  log: FastifyBaseLogger,
  side: 'lost' | 'found',
  reportId: string
): Promise<void> {
  try {
    if (side === 'lost') await suggestForLostReport(prisma, reportId);
    else await suggestForFoundReport(prisma, reportId);
  } catch (err) {
    const e = err as { name?: unknown; code?: unknown };
    log.error(
      {
        reportSide: side,
        reportId,
        errorName: typeof e?.name === 'string' ? e.name : 'unknown',
        errorCode: typeof e?.code === 'string' ? e.code : undefined
      },
      'matcher failed; the report was saved without suggestions'
    );
  }
}

// The rule day 10 holds: no PENDING or NEEDS_INFO match suggestion points at a report that is not
// OPEN. Every test file that writes to the database runs this after every test.
//
// It looks only at the calling file's own disasters. Test files run at the same time against one
// database, and the day 10 tests break the rule on purpose for a moment (inside a transaction that
// is rolled back, or for one test that repairs it before it ends); another file must not see that.
import assert from 'node:assert/strict';
import { afterEach } from 'node:test';
import type { Prisma, PrismaClient } from '@prisma/client';

type Db = PrismaClient | Prisma.TransactionClient;

/** The open suggestions, in these disasters, that point at a report that is not OPEN. */
export function openSuggestionsOnClosedReports(db: Db, disasterIds: string[]) {
  return db.matchSuggestion.findMany({
    where: {
      status: { in: ['PENDING', 'NEEDS_INFO'] },
      AND: [
        { OR: [{ lostReport: { status: { not: 'OPEN' } } }, { foundReport: { status: { not: 'OPEN' } } }] },
        { OR: [{ lostReport: { disasterId: { in: disasterIds } } }, { foundReport: { disasterId: { in: disasterIds } } }] }
      ]
    },
    select: {
      id: true,
      status: true,
      lostReport: { select: { id: true, status: true } },
      foundReport: { select: { id: true, status: true } }
    }
  });
}

export async function assertNoOpenSuggestionOnClosedReport(db: Db, disasterIds: string[]): Promise<void> {
  const broken = await openSuggestionsOnClosedReports(db, disasterIds);
  assert.deepEqual(broken, [], `open suggestions point at closed reports: ${JSON.stringify(broken)}`);
}

/**
 * Registers the check to run after every test in the calling file. `disasterIds` is the file's own
 * list, filled in by its `before` hook; it is read when each check runs.
 */
export function checkAfterEveryTest(prisma: PrismaClient, disasterIds: string[]): void {
  afterEach(async () => {
    await assertNoOpenSuggestionOnClosedReport(prisma, disasterIds);
  });
}

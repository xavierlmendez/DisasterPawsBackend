// Day 10: a pet goes home and the other suggestions are withdrawn. No PENDING or NEEDS_INFO
// suggestion may point at a closed report: not on the lost side, not on the found side, not after
// a decision or a matcher run that races the close.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';
import { buildApp } from '../src/app.js';
import { decide, type DecideResult } from '../src/decisions/decide.js';
import { suggestForFoundReport, writeBest } from '../src/matcher/run.js';
import { closeLostReport } from '../src/reports/close-lost-report.js';
import { newReturnToken } from '../src/reports/return-token.js';
import { assertNoOpenSuggestionOnClosedReport, checkAfterEveryTest, openSuggestionsOnClosedReports } from './helpers/invariant.js';

// These tests write to a real database. Refuse to run against anything but a test one.
if (!process.env.DATABASE_URL?.match(/_test(\?|$)/)) {
  throw new Error('DATABASE_URL must point at a *_test database. Run the tests with: npm test');
}

const prisma = new PrismaClient();
const app = await buildApp({ prisma, logger: false });

const createdDisasterIds: string[] = [];
checkAfterEveryTest(prisma, createdDisasterIds);

// Invented people and text only.
const OWNER_PHONE = '555-0163';
const OWNER_EMAIL = 'owner.maya@example.com';
const OWNER_NAME = 'Maya';
const FINDER_PHONE = '555-0157';
const FINDER_EMAIL = 'finder.derik@example.com';
const FINDER_NAME = 'Derik';
const COORDINATOR = 'Abby';
const LOST_DESCRIPTION = 'Beagle, three years old, brown and white, red collar with no tag. Answers to Biscuit.';
const LOST_PLACE = 'Front porch on Alder Street, near the canal (invented)';
const FOUND_DESCRIPTION = 'Beagle, brown and white, red collar, no tag. Was hiding under my truck.';
const FOUND_PLACE = 'Alder Street by the canal bridge (invented)';
const REASONS = ['Both reports are about a dog.', 'Found 4 hours after it was last seen.'];

const HOUR_MS = 60 * 60 * 1000;
let disasterId = '';

type Report = { id: string; returnToken: string };

// Written straight to the database, as in close-lost-report.test.ts. The text and places match
// each other, so the matcher pairs them where a test runs it.
function makeLost(): Promise<Report> {
  return prisma.lostReport.create({
    data: {
      disaster: { connect: { id: disasterId } },
      kind: 'DOG',
      description: LOST_DESCRIPTION,
      lastSeenAt: new Date(Date.now() - 6 * HOUR_MS),
      lastSeenPlace: LOST_PLACE,
      lastSeenLat: 29.95,
      lastSeenLng: -90.07,
      returnToken: newReturnToken(),
      contact: { create: { name: OWNER_NAME, phone: OWNER_PHONE, email: OWNER_EMAIL } }
    },
    select: { id: true, returnToken: true }
  });
}

function makeFound(): Promise<Report> {
  return prisma.foundReport.create({
    data: {
      disaster: { connect: { id: disasterId } },
      kind: 'DOG',
      description: FOUND_DESCRIPTION,
      foundAt: new Date(Date.now() - 2 * HOUR_MS),
      foundPlace: FOUND_PLACE,
      foundLat: 29.95,
      foundLng: -90.07,
      holderKind: 'FINDER',
      returnToken: newReturnToken(),
      contact: { create: { name: FINDER_NAME, phone: FINDER_PHONE, email: FINDER_EMAIL } }
    },
    select: { id: true, returnToken: true }
  });
}

async function makeSuggestion(lostReportId: string, foundReportId: string): Promise<string> {
  const s = await prisma.matchSuggestion.create({
    data: { lostReportId, foundReportId, score: 0.8, reasons: REASONS },
    select: { id: true }
  });
  return s.id;
}

async function approve(suggestionId: string) {
  const r = await decide(prisma, { suggestionId, outcome: 'APPROVED', coordinator: COORDINATOR });
  assert.equal(r.kind, 'decided');
}

const close = (token: string, outcome: string) =>
  app.inject({ method: 'POST', url: `/lost-reports/by-token/${token}/close`, payload: { outcome } });
const postDecision = (suggestionId: string, body: object) =>
  app.inject({ method: 'POST', url: `/match-suggestions/${suggestionId}/decisions`, payload: body });
const page = (side: 'lost' | 'found', token: string) =>
  app.inject({ method: 'GET', url: `/${side}-reports/by-token/${token}` });

const statusOf = async (id: string) => (await prisma.matchSuggestion.findUniqueOrThrow({ where: { id } })).status;
const lostStatus = async (id: string) => (await prisma.lostReport.findUniqueOrThrow({ where: { id } })).status;
const foundRow = (id: string) => prisma.foundReport.findUniqueOrThrow({ where: { id } });

function auditFor(subjectType: string, subjectId: string) {
  return prisma.auditEntry.findMany({ where: { subjectType, subjectId }, orderBy: [{ at: 'asc' }, { id: 'asc' }] });
}

async function withdrawnEntries(suggestionId: string) {
  return (await auditFor('MatchSuggestion', suggestionId)).filter((a) => a.action === 'suggestion.withdrawn');
}

function assertNoContactOrToken(body: string, tokens: string[]) {
  for (const s of [
    OWNER_PHONE, OWNER_EMAIL, OWNER_NAME, FINDER_PHONE, FINDER_EMAIL, FINDER_NAME,
    'contactId', '"contact"', 'phone', 'email', 'returnToken', ...tokens
  ]) {
    assert.ok(!body.includes(s), `answer must not contain ${s}: ${body}`);
  }
}

/** Rows a refused decision must not have written. */
async function rowCounts(suggestionId: string) {
  return {
    decisions: await prisma.decision.count({ where: { suggestionId } }),
    introductions: await prisma.introduction.count({ where: { suggestionId } }),
    infoRequests: await prisma.infoRequest.count({ where: { suggestionId } }),
    audit: await prisma.auditEntry.count({ where: { subjectType: 'MatchSuggestion', subjectId: suggestionId } })
  };
}

/** Thrown to roll back a transaction that broke the rule on purpose. */
class RollBack extends Error {}

before(async () => {
  const d = await prisma.disaster.create({
    data: { name: `Test Storm Pet Goes Home ${Date.now()}`, region: 'Test region (invented)', startedAt: new Date() }
  });
  disasterId = d.id;
  createdDisasterIds.push(d.id);
});

after(async () => {
  const inMine = { disasterId: { in: createdDisasterIds } };
  const lost = await prisma.lostReport.findMany({ where: inMine, select: { id: true, contactId: true } });
  const found = await prisma.foundReport.findMany({ where: inMine, select: { id: true, contactId: true } });
  const suggestions = await prisma.matchSuggestion.findMany({
    where: { OR: [{ lostReport: inMine }, { foundReport: inMine }] },
    select: { id: true }
  });
  const reunions = await prisma.reunion.findMany({ where: inMine, select: { id: true } });
  const subjects = [...lost, ...found, ...suggestions, ...reunions].map((r) => r.id);
  const suggestionIds = suggestions.map((s) => s.id);
  // Foreign keys: info requests and introductions point at decisions and suggestions; reunions at
  // reports; suggestions at reports; reports at contact details.
  await prisma.auditEntry.deleteMany({ where: { subjectId: { in: subjects } } });
  await prisma.reunion.deleteMany({ where: inMine });
  await prisma.infoRequest.deleteMany({ where: { suggestionId: { in: suggestionIds } } });
  await prisma.introduction.deleteMany({ where: { suggestionId: { in: suggestionIds } } });
  await prisma.decision.deleteMany({ where: { suggestionId: { in: suggestionIds } } });
  await prisma.matchSuggestion.deleteMany({ where: { id: { in: suggestionIds } } });
  await prisma.lostReport.deleteMany({ where: inMine });
  await prisma.foundReport.deleteMany({ where: inMine });
  await prisma.contactDetails.deleteMany({ where: { id: { in: [...lost, ...found].map((r) => r.contactId) } } });
  await prisma.disaster.deleteMany({ where: { id: { in: createdDisasterIds } } });
  await app.close();
  await prisma.$disconnect();
});

describe('the check run after every test', () => {
  test('fails when an open suggestion points at a closed report, on either side', async () => {
    for (const side of ['LOST', 'FOUND'] as const) {
      // Broken inside a transaction that is rolled back, so no other test or file ever sees it.
      await assert.rejects(
        prisma.$transaction(async (tx) => {
          const lost = await tx.lostReport.create({
            data: {
              disaster: { connect: { id: disasterId } }, kind: 'DOG', description: LOST_DESCRIPTION,
              lastSeenAt: new Date(), lastSeenPlace: LOST_PLACE, returnToken: newReturnToken(),
              contact: { create: { name: OWNER_NAME } }
            }
          });
          const found = await tx.foundReport.create({
            data: {
              disaster: { connect: { id: disasterId } }, kind: 'DOG', description: FOUND_DESCRIPTION,
              foundAt: new Date(), foundPlace: FOUND_PLACE, holderKind: 'FINDER', returnToken: newReturnToken(),
              contact: { create: { name: FINDER_NAME } }
            }
          });
          const s = await tx.matchSuggestion.create({
            data: { lostReportId: lost.id, foundReportId: found.id, score: 0.8, reasons: REASONS }
          });
          await assertNoOpenSuggestionOnClosedReport(tx, [disasterId]);
          const closed = { status: 'CLOSED' as const, closedReason: 'DELETED' as const, closedAt: new Date() };
          if (side === 'LOST') await tx.lostReport.update({ where: { id: lost.id }, data: closed });
          else await tx.foundReport.update({ where: { id: found.id }, data: closed });
          const broken = await openSuggestionsOnClosedReports(tx, [disasterId]);
          assert.deepEqual(broken.map((b) => b.id), [s.id]);
          await assert.rejects(assertNoOpenSuggestionOnClosedReport(tx, [disasterId]), /open suggestions point at closed reports/);
          throw new RollBack();
        }),
        RollBack
      );
    }
  });
});

describe('a reunion withdraws the open suggestions on both of its reports', () => {
  test('four suggestions on one lost report, one approved: the three others are withdrawn, their found reports stay open', async () => {
    const lost = await makeLost();
    const founds = [await makeFound(), await makeFound(), await makeFound(), await makeFound()];
    const ids = [];
    for (const f of founds) ids.push(await makeSuggestion(lost.id, f.id));
    await approve(ids[0]);
    // One of the three is waiting on an answer: NEEDS_INFO is withdrawn like PENDING.
    await decide(prisma, { suggestionId: ids[3], outcome: 'NEEDS_INFO', coordinator: COORDINATOR, askSide: 'OWNER', question: 'COLLAR' });

    const res = await close(lost.returnToken, 'HOME');
    assert.equal(res.statusCode, 200, res.body);

    assert.equal(await statusOf(ids[0]), 'APPROVED');
    assert.equal((await foundRow(founds[0].id)).status, 'CLOSED');
    for (let i = 1; i < 4; i++) {
      assert.equal(await statusOf(ids[i]), 'WITHDRAWN');
      const entries = await withdrawnEntries(ids[i]);
      assert.equal(entries.length, 1, `one audit entry for ${ids[i]}`);
      assert.equal(entries[0].actor, 'owner');
      assert.deepEqual(entries[0].detail, {
        lostReportId: lost.id, foundReportId: founds[i].id, closedReport: 'LOST', closedReason: 'REUNITED'
      });
      const f = await foundRow(founds[i].id);
      assert.equal(f.status, 'OPEN');
      assert.equal(f.closedReason, null);
    }
    assert.deepEqual((await withdrawnEntries(ids[0])), []);
    const lostAudit = await auditFor('LostReport', lost.id);
    assert.deepEqual(lostAudit.map((a) => a.detail), [{ closedReason: 'REUNITED', withdrawnSuggestions: 3 }]);
  });

  test("the found report's side: another owner's suggestion for the animal that went home is withdrawn", async () => {
    const maya = await makeLost();
    const other = await makeLost();
    const found = await makeFound();
    const mine = await makeSuggestion(maya.id, found.id);
    const theirs = await makeSuggestion(other.id, found.id);
    await approve(mine);
    const otherPageBefore = await page('lost', other.returnToken);

    const res = await close(maya.returnToken, 'HOME');
    assert.equal(res.statusCode, 200, res.body);

    const f = await foundRow(found.id);
    assert.equal(f.status, 'CLOSED');
    assert.equal(f.closedReason, 'REUNITED');
    assert.equal(await statusOf(mine), 'APPROVED');
    assert.equal(await statusOf(theirs), 'WITHDRAWN');
    const entries = await withdrawnEntries(theirs);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].actor, 'owner');
    assert.deepEqual(entries[0].detail, {
      lostReportId: other.id, foundReportId: found.id, closedReport: 'FOUND', closedReason: 'REUNITED'
    });

    const reunion = await prisma.reunion.findUniqueOrThrow({ where: { lostReportId: maya.id } });
    const foundAudit = await auditFor('FoundReport', found.id);
    assert.deepEqual(foundAudit.map((a) => [a.actor, a.action]), [['owner', 'found_report.closed']]);
    assert.deepEqual(foundAudit[0].detail, {
      closedReason: 'REUNITED', withdrawnSuggestions: 1, reunionId: reunion.id, lostReportId: maya.id
    });

    // The other owner's report stays open, and her page says nothing new.
    assert.equal(await lostStatus(other.id), 'OPEN');
    const otherPageAfter = await page('lost', other.returnToken);
    assert.equal(otherPageAfter.statusCode, 200);
    assert.equal(otherPageAfter.body, otherPageBefore.body);
  });

  test('passed or stopped looking withdraws the lost report\'s suggestions and closes no found report', async () => {
    for (const outcome of ['DIED', 'STOPPED_LOOKING'] as const) {
      const maya = await makeLost();
      const other = await makeLost();
      const found = await makeFound();
      const elsewhere = await makeFound();
      const approved = await makeSuggestion(maya.id, found.id);
      await approve(approved);
      const pending = await makeSuggestion(maya.id, elsewhere.id);
      const theirs = await makeSuggestion(other.id, found.id);

      assert.equal((await close(maya.returnToken, outcome)).statusCode, 200);
      assert.equal(await statusOf(approved), 'APPROVED');
      assert.equal(await statusOf(pending), 'WITHDRAWN');
      assert.equal(await statusOf(theirs), 'PENDING');
      assert.equal((await foundRow(found.id)).status, 'OPEN');
      assert.equal((await foundRow(elsewhere.id)).status, 'OPEN');
      const [entry] = await withdrawnEntries(pending);
      assert.deepEqual(entry.detail, {
        lostReportId: maya.id,
        foundReportId: elsewhere.id,
        closedReport: 'LOST',
        closedReason: outcome === 'DIED' ? 'DECEASED' : 'WITHDRAWN_BY_OWNER'
      });
    }
  });
});

describe('an unanswered question on a withdrawn suggestion', () => {
  for (const how of ['the lost report closes', 'the found report closes'] as const) {
    test(`leaves the holder's page and its answer is refused when ${how}`, async () => {
      const maya = await makeLost();
      const found = await makeFound();
      const asked = await makeSuggestion(maya.id, found.id);
      let closer = maya;
      if (how === 'the found report closes') {
        // Another owner's approved match on the same animal; her reunion closes the found report.
        closer = await makeLost();
        await approve(await makeSuggestion(closer.id, found.id));
      }
      const r = await decide(prisma, {
        suggestionId: asked, outcome: 'NEEDS_INFO', coordinator: COORDINATOR, askSide: 'HOLDER', question: 'COLLAR'
      });
      assert.ok(r.kind === 'decided' && r.infoRequest);
      const requestId = r.infoRequest.id;
      assert.deepEqual((await page('found', found.returnToken)).json().infoRequests.map((q: { id: string }) => q.id), [requestId]);

      assert.equal((await close(closer.returnToken, 'HOME')).statusCode, 200);
      assert.equal(await statusOf(asked), 'WITHDRAWN');

      assert.deepEqual((await page('found', found.returnToken)).json().infoRequests, []);
      const answer = await app.inject({
        method: 'POST',
        url: `/found-reports/by-token/${found.returnToken}/info-requests/${requestId}/answer`,
        payload: { answer: 'A red collar with a small bell, no tag.' }
      });
      assert.equal(answer.statusCode, 409, answer.body);
      assert.deepEqual(answer.json(), { error: 'no_longer_needed' });
      assert.equal((await prisma.infoRequest.findUniqueOrThrow({ where: { id: requestId } })).answeredAt, null);
    });
  }
});

describe('a decision on a suggestion whose report is closed', () => {
  // Only rows written before day 10 can be like this: the code withdraws as it closes. The test
  // makes one by hand, then withdraws it before it ends so the check after the test holds.
  for (const side of ['LOST', 'FOUND'] as const) {
    test(`is refused with report_closed and writes nothing (${side.toLowerCase()} side)`, async () => {
      const lost = await makeLost();
      const found = await makeFound();
      const id = await makeSuggestion(lost.id, found.id);
      const closed = { status: 'CLOSED' as const, closedReason: 'DELETED' as const, closedAt: new Date() };
      if (side === 'LOST') await prisma.lostReport.update({ where: { id: lost.id }, data: closed });
      else await prisma.foundReport.update({ where: { id: found.id }, data: closed });
      try {
        for (const body of [
          { outcome: 'APPROVED', coordinator: COORDINATOR },
          { outcome: 'REJECTED', coordinator: COORDINATOR, note: 'Different dog.' },
          { outcome: 'NEEDS_INFO', coordinator: COORDINATOR, askSide: 'OWNER', question: 'COLLAR' }
        ]) {
          const res = await postDecision(id, body);
          assert.equal(res.statusCode, 409, res.body);
          assert.deepEqual(res.json(), { error: 'report_closed', report: side });
          assert.deepEqual(await rowCounts(id), { decisions: 0, introductions: 0, infoRequests: 0, audit: 0 });
          assert.equal(await statusOf(id), 'PENDING');
        }
      } finally {
        await prisma.matchSuggestion.update({ where: { id }, data: { status: 'WITHDRAWN' } });
      }
    });
  }

  test('a suggestion already withdrawn keeps answering already_decided with WITHDRAWN', async () => {
    const maya = await makeLost();
    const other = await makeLost();
    const found = await makeFound();
    await approve(await makeSuggestion(maya.id, found.id));
    const theirs = await makeSuggestion(other.id, found.id);
    assert.equal((await close(maya.returnToken, 'HOME')).statusCode, 200);
    const res = await postDecision(theirs, { outcome: 'APPROVED', coordinator: COORDINATOR });
    assert.equal(res.statusCode, 409, res.body);
    assert.deepEqual(res.json(), { error: 'already_decided', status: 'WITHDRAWN' });
    assert.equal(await prisma.introduction.count({ where: { suggestionId: theirs } }), 0);
  });
});

/** Waits 0 to 3 ms, so the racing requests start in a different order from round to round. */
const jitter = () => new Promise((r) => setTimeout(r, Math.floor(Math.random() * 4)));

function isDeadlock(reason: unknown): boolean {
  const text = String((reason as { message?: unknown })?.message ?? reason);
  return /deadlock|40P01/i.test(text);
}

describe('a close and decisions sent together', () => {
  const ROUNDS = 40;

  test(`${ROUNDS} rounds: every decision lands before the close or is refused, never a deadlock`, async () => {
    const seen = { approvedBefore: 0, refused: 0 };
    for (let round = 0; round < ROUNDS; round++) {
      // Maya's report has an approved match (found) and a pending one (elsewhere); another owner's
      // report has a pending suggestion for the same found animal. Maya says home while Abby
      // approves both pending ones.
      const maya = await makeLost();
      const other = await makeLost();
      const found = await makeFound();
      const elsewhere = await makeFound();
      await approve(await makeSuggestion(maya.id, found.id));
      const mayasOther = await makeSuggestion(maya.id, elsewhere.id);
      const theirs = await makeSuggestion(other.id, found.id);

      const run = async <T>(f: () => Promise<T>) => {
        await jitter();
        return f();
      };
      const settled = await Promise.allSettled([
        run(() => closeLostReport(prisma, { returnToken: maya.returnToken, outcome: 'HOME' })),
        run(() => decide(prisma, { suggestionId: mayasOther, outcome: 'APPROVED', coordinator: COORDINATOR })),
        run(() => decide(prisma, { suggestionId: theirs, outcome: 'APPROVED', coordinator: COORDINATOR }))
      ]);
      for (const s of settled) {
        if (s.status === 'rejected') {
          assert.ok(!isDeadlock(s.reason), `round ${round}: a deadlock surfaced: ${String(s.reason)}`);
          assert.fail(`round ${round}: a request failed: ${String(s.reason)}`);
        }
      }
      const [closeResult, ...decisions] = settled.map((s) => (s as PromiseFulfilledResult<unknown>).value);
      assert.equal((closeResult as { kind: string }).kind, 'closed', `round ${round}`);

      const f = await foundRow(found.id);
      for (const [i, id] of [mayasOther, theirs].entries()) {
        const r = decisions[i] as DecideResult;
        const status = await statusOf(id);
        if (r.kind === 'decided') {
          // Approved before the close of either of its reports: the introduction exists and was
          // made no later than the earliest close. (Another owner's suggestion whose found report
          // stayed open can be approved at any time.)
          seen.approvedBefore += 1;
          assert.equal(status, 'APPROVED', `round ${round}`);
          const intro = await prisma.introduction.findUniqueOrThrow({
            where: { suggestionId: id },
            include: { suggestion: { select: { lostReport: { select: { closedAt: true } }, foundReport: { select: { closedAt: true } } } } }
          });
          const closes = [intro.suggestion.lostReport.closedAt, intro.suggestion.foundReport.closedAt]
            .filter((d): d is Date => d !== null)
            .map((d) => d.getTime());
          for (const closedAt of closes) {
            assert.ok(intro.createdAt.getTime() <= closedAt, `round ${round}: an introduction made after the close`);
          }
        } else {
          // Refused: nothing written, and the close withdrew it.
          seen.refused += 1;
          assert.ok(
            (r.kind === 'already_decided' && r.status === 'WITHDRAWN') || r.kind === 'report_closed',
            `round ${round}: ${JSON.stringify(r)}`
          );
          assert.equal(status, 'WITHDRAWN', `round ${round}`);
          assert.equal(await prisma.decision.count({ where: { suggestionId: id } }), 0);
          assert.equal(await prisma.introduction.count({ where: { suggestionId: id } }), 0);
        }
      }

      // The close saw exactly the approvals that landed before it: with Maya's second match
      // approved first she has two, and no found report is linked.
      const mayasSecondApproved = (decisions[0] as DecideResult).kind === 'decided';
      const reunion = await prisma.reunion.findUniqueOrThrow({ where: { lostReportId: maya.id } });
      assert.equal(reunion.how, mayasSecondApproved ? 'ANOTHER_WAY' : 'THROUGH_MATCH', `round ${round}`);
      assert.equal(f.status, mayasSecondApproved ? 'OPEN' : 'CLOSED', `round ${round}`);
      if (f.status === 'OPEN') assert.equal(await statusOf(theirs), (decisions[1] as DecideResult).kind === 'decided' ? 'APPROVED' : 'PENDING');
      // In the round, not only after it.
      await assertNoOpenSuggestionOnClosedReport(prisma, [disasterId]);
    }
    assert.equal(seen.approvedBefore + seen.refused, ROUNDS * 2);
  });
});

describe('the matcher and a close', () => {
  test('never writes a suggestion against a report that closed between its read and its write', async () => {
    const maya = await makeLost();
    const found = await makeFound();
    // What the matcher read while both were open:
    const pairs = [{ lostReportId: maya.id, foundReportId: found.id, score: 0.9, reasons: REASONS }];
    assert.equal((await close(maya.returnToken, 'STOPPED_LOOKING')).statusCode, 200);
    assert.deepEqual(await writeBest(prisma, pairs), []);
    assert.equal(await prisma.matchSuggestion.count({ where: { lostReportId: maya.id } }), 0);

    // The same on the found side: a found report closed by another owner's reunion.
    const other = await makeLost();
    const closer = await makeLost();
    const animal = await makeFound();
    await approve(await makeSuggestion(closer.id, animal.id));
    const stale = [{ lostReportId: other.id, foundReportId: animal.id, score: 0.9, reasons: REASONS }];
    assert.equal((await close(closer.returnToken, 'HOME')).statusCode, 200);
    assert.equal((await foundRow(animal.id)).status, 'CLOSED');
    assert.deepEqual(await writeBest(prisma, stale), []);
    assert.equal(await prisma.matchSuggestion.count({ where: { lostReportId: other.id } }), 0);

    // A pair whose reports are both open is still written.
    const open = await makeLost();
    const fresh = await makeFound();
    assert.equal((await writeBest(prisma, [{ lostReportId: open.id, foundReportId: fresh.id, score: 0.9, reasons: REASONS }])).length, 1);
  });

  test('20 rounds of a matcher run racing a close: no open suggestion on a closed report, no deadlock', async () => {
    for (let round = 0; round < 20; round++) {
      const maya = await makeLost();
      const found = await makeFound();
      const settled = await Promise.allSettled([
        (async () => {
          await jitter();
          return suggestForFoundReport(prisma, found.id);
        })(),
        (async () => {
          await jitter();
          return closeLostReport(prisma, { returnToken: maya.returnToken, outcome: 'STOPPED_LOOKING' });
        })()
      ]);
      for (const s of settled) {
        if (s.status === 'rejected') {
          assert.ok(!isDeadlock(s.reason), `round ${round}: a deadlock surfaced: ${String(s.reason)}`);
          assert.fail(`round ${round}: a request failed: ${String(s.reason)}`);
        }
      }
      const s = await prisma.matchSuggestion.findUnique({
        where: { lostReportId_foundReportId: { lostReportId: maya.id, foundReportId: found.id } }
      });
      // Written before the close and then withdrawn by it, or never written.
      if (s) {
        assert.equal(s.status, 'WITHDRAWN', `round ${round}`);
        assert.equal((await withdrawnEntries(s.id)).length, 1);
      }
      await assertNoOpenSuggestionOnClosedReport(prisma, [disasterId]);
    }
  });
});

describe('GET /match-suggestions?status=WITHDRAWN', () => {
  test('lists withdrawn suggestions with why; the default list never does; no contact details, no token', async () => {
    const maya = await makeLost();
    const other = await makeLost();
    const found = await makeFound();
    const elsewhere = await makeFound();
    await approve(await makeSuggestion(maya.id, found.id));
    const lostSide = await makeSuggestion(maya.id, elsewhere.id);
    const foundSide = await makeSuggestion(other.id, found.id);
    const stillOpen = await makeSuggestion(other.id, elsewhere.id);
    assert.equal((await close(maya.returnToken, 'HOME')).statusCode, 200);

    const tokens = [maya.returnToken, other.returnToken, found.returnToken, elsewhere.returnToken];
    const res = await app.inject({ method: 'GET', url: `/match-suggestions?disasterId=${disasterId}&status=WITHDRAWN` });
    assert.equal(res.statusCode, 200, res.body);
    assertNoContactOrToken(res.body, tokens);
    const listed = res.json().suggestions as { id: string; status: string; reasons: string[]; withdrawal: Record<string, unknown> }[];
    assert.ok(listed.every((s) => s.status === 'WITHDRAWN'));
    const byId = new Map(listed.map((s) => [s.id, s]));
    for (const [id, closedReport] of [[lostSide, 'LOST'], [foundSide, 'FOUND']] as const) {
      const s = byId.get(id);
      assert.ok(s, `${id} should be listed`);
      assert.deepEqual(Object.keys(s.withdrawal).sort(), ['at', 'closedReason', 'closedReport']);
      assert.equal(s.withdrawal.closedReport, closedReport);
      assert.equal(s.withdrawal.closedReason, 'REUNITED');
      const [entry] = await withdrawnEntries(id);
      assert.equal(s.withdrawal.at, entry.at.toISOString());
      // Rule 4: it keeps its reasons.
      assert.deepEqual(s.reasons, REASONS);
    }
    assert.ok(!byId.has(stillOpen));

    // The default list (PENDING) and the other lists never hold them; every other suggestion has
    // `withdrawal: null`.
    for (const status of ['', '&status=PENDING', '&status=NEEDS_INFO', '&status=APPROVED', '&status=REJECTED']) {
      const other = await app.inject({ method: 'GET', url: `/match-suggestions?disasterId=${disasterId}${status}` });
      const ids = other.json().suggestions.map((s: { id: string }) => s.id);
      assert.ok(!ids.includes(lostSide) && !ids.includes(foundSide), `listed under ${status || 'the default'}`);
      for (const s of other.json().suggestions) assert.equal(s.withdrawal, null);
    }
    const all = (await app.inject({ method: 'GET', url: `/match-suggestions?disasterId=${disasterId}&status=all` })).json();
    assert.ok(all.suggestions.some((s: { id: string; withdrawal: unknown }) => s.id === foundSide && s.withdrawal));

    // One suggestion carries the same.
    const one = await app.inject({ method: 'GET', url: `/match-suggestions/${foundSide}` });
    assert.equal(one.statusCode, 200);
    assertNoContactOrToken(one.body, tokens);
    assert.deepEqual(one.json().suggestion.withdrawal, byId.get(foundSide)!.withdrawal);
    const pending = await app.inject({ method: 'GET', url: `/match-suggestions/${stillOpen}` });
    assert.equal(pending.json().suggestion.withdrawal, null);
  });

  test("a day 7 entry, with no closedReport, reads as the lost report's close", async () => {
    const maya = await makeLost();
    const found = await makeFound();
    const id = await makeSuggestion(maya.id, found.id);
    // Written as day 7 wrote it, by hand: the report closed and the old detail.
    const closedAt = new Date();
    await prisma.$transaction([
      prisma.lostReport.update({ where: { id: maya.id }, data: { status: 'CLOSED', closedReason: 'DECEASED', closedAt } }),
      prisma.matchSuggestion.update({ where: { id }, data: { status: 'WITHDRAWN' } }),
      prisma.auditEntry.create({
        data: {
          actor: 'owner', action: 'suggestion.withdrawn', subjectType: 'MatchSuggestion', subjectId: id,
          detail: { lostReportId: maya.id, closedReason: 'DECEASED' }
        }
      })
    ]);
    const res = await app.inject({ method: 'GET', url: `/match-suggestions/${id}` });
    const { withdrawal } = res.json().suggestion;
    assert.equal(withdrawal.closedReport, 'LOST');
    assert.equal(withdrawal.closedReason, 'DECEASED');
  });

  test('WITHDRAWN is a status the list accepts; the message names it', async () => {
    const bad = await app.inject({ method: 'GET', url: '/match-suggestions?status=GONE' });
    assert.equal(bad.statusCode, 400);
    assert.ok(bad.body.includes('WITHDRAWN'), bad.body);
  });
});

describe('what the audit trail holds', () => {
  test('withdrawal entries hold ids and reasons only: no report text, no contact details, no token', async () => {
    const lost = await prisma.lostReport.findMany({ where: { disasterId }, select: { id: true, returnToken: true } });
    const found = await prisma.foundReport.findMany({ where: { disasterId }, select: { id: true, returnToken: true } });
    const suggestions = await prisma.matchSuggestion.findMany({ where: { lostReport: { disasterId } }, select: { id: true } });
    const audit = await prisma.auditEntry.findMany({
      where: { subjectId: { in: [...lost, ...found, ...suggestions].map((r) => r.id) } }
    });
    assert.ok(audit.some((a) => a.action === 'suggestion.withdrawn'));
    const tokens = [...lost, ...found].map((r) => r.returnToken);
    for (const a of audit) {
      const detail = JSON.stringify(a.detail);
      for (const t of [LOST_DESCRIPTION, LOST_PLACE, FOUND_DESCRIPTION, FOUND_PLACE, 'Biscuit']) {
        assert.ok(!detail.includes(t), `audit detail must not contain "${t}": ${detail}`);
      }
      assertNoContactOrToken(detail, tokens);
    }
  });
});

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';
import { buildApp } from '../src/app.js';
import { checkAfterEveryTest } from './helpers/invariant.js';
import { newReturnToken } from '../src/reports/return-token.js';
import { decide } from '../src/decisions/decide.js';
import { suggestForLostReport } from '../src/matcher/run.js';

// These tests write to a real database. Refuse to run against anything but a test one.
if (!process.env.DATABASE_URL?.match(/_test(\?|$)/)) {
  throw new Error('DATABASE_URL must point at a *_test database. Run the tests with: npm test');
}

const prisma = new PrismaClient();
const app = await buildApp({ prisma, logger: false });

// Invented contact details only.
const OWNER_PHONE = '555-0163';
const OWNER_EMAIL = 'owner.maya@example.com';
const OWNER_NAME = 'Maya';
const FINDER_PHONE = '555-0157';
const FINDER_EMAIL = 'finder.derik@example.com';
const FINDER_NAME = 'Derik';
const COORDINATOR = 'Abby';

// Report text, so the audit trail can be checked for it.
const LOST_DESCRIPTION = 'Beagle, three years old, brown and white, red collar with no tag. Answers to Biscuit.';
const LOST_PLACE = 'Front porch on Alder Street, near the canal (invented)';
const FOUND_DESCRIPTION = 'Beagle, brown and white, red collar, no tag. Was hiding under my truck.';
const FOUND_PLACE = 'Alder Street by the canal bridge (invented)';

const HOUR_MS = 60 * 60 * 1000;

let disasterId = '';
let otherDisasterId = '';
const createdDisasterIds: string[] = [];
// Day 10's rule, checked after every test in this file: see test/helpers/invariant.ts.
checkAfterEveryTest(prisma, createdDisasterIds);

// Written straight to the database, as in decisions.test.ts: the matcher has its own tests.
async function makeLost(inDisaster = disasterId) {
  return prisma.lostReport.create({
    data: {
      disaster: { connect: { id: inDisaster } },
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

async function makeFound(inDisaster = disasterId) {
  return prisma.foundReport.create({
    data: {
      disaster: { connect: { id: inDisaster } },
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
    select: { id: true }
  });
}

async function makeSuggestion(lostReportId: string, foundReportId: string) {
  const s = await prisma.matchSuggestion.create({
    data: {
      lostReportId,
      foundReportId,
      score: 0.8,
      reasons: ['Both reports are about a dog.', 'Found 4 hours after it was last seen.']
    },
    select: { id: true }
  });
  return s.id;
}

/** A lost report with one found report approved for it by Abby: an introduction exists. */
async function makeApproved(lost: { id: string }) {
  const found = await makeFound();
  const suggestionId = await makeSuggestion(lost.id, found.id);
  const r = await decide(prisma, { suggestionId, outcome: 'APPROVED', coordinator: COORDINATOR });
  assert.equal(r.kind, 'decided');
  return { foundReportId: found.id, suggestionId };
}

function close(token: string, body: unknown) {
  return app.inject({
    method: 'POST',
    url: `/lost-reports/by-token/${encodeURIComponent(token)}/close`,
    payload: body as object
  });
}

function count(id: string) {
  return app.inject({ method: 'GET', url: `/disasters/${id}/reunions/count` });
}

// Rows this file can have written. Scoped to its own disasters, and to the owner's audit entries
// about its own rows, because other test files run at the same time (return-links.test.ts closes
// reports too).
async function writes() {
  const inMine = { disasterId: { in: createdDisasterIds } };
  const subjects = [
    ...(await prisma.lostReport.findMany({ where: inMine, select: { id: true } })),
    ...(await prisma.foundReport.findMany({ where: inMine, select: { id: true } })),
    ...(await prisma.reunion.findMany({ where: inMine, select: { id: true } })),
    ...(await prisma.matchSuggestion.findMany({ where: { lostReport: inMine }, select: { id: true } }))
  ].map((r) => r.id);
  return {
    reunions: await prisma.reunion.count({ where: inMine }),
    audit: await prisma.auditEntry.count({ where: { actor: 'owner', subjectId: { in: subjects } } }),
    closedLost: await prisma.lostReport.count({ where: { ...inMine, status: 'CLOSED' } }),
    closedFound: await prisma.foundReport.count({ where: { ...inMine, status: 'CLOSED' } }),
    withdrawn: await prisma.matchSuggestion.count({ where: { lostReport: inMine, status: 'WITHDRAWN' } })
  };
}

function assertNoContact(json: string) {
  for (const s of [
    OWNER_PHONE, OWNER_EMAIL, OWNER_NAME, FINDER_PHONE, FINDER_EMAIL, FINDER_NAME,
    'contactId', '"contact"', 'phone', 'email'
  ]) {
    assert.ok(!json.includes(s), `response must not contain ${s}: ${json}`);
  }
}

/** Rule 1: nothing in an owner's answer may say whether a match was approved. */
function assertNothingAboutMatches(json: string, foundReportIds: string[] = []) {
  for (const s of [
    'how', 'THROUGH_MATCH', 'ANOTHER_WAY', 'foundReport', 'found', 'introduction', 'suggestion',
    'decision', 'match', ...foundReportIds
  ]) {
    assert.ok(!json.includes(s), `owner's answer must not contain ${s}: ${json}`);
  }
}

/** The kind of every value, so two answers can be compared without their ids and times. */
function shapeOf(value: unknown): unknown {
  if (value === null) return 'null';
  if (Array.isArray(value)) return value.map(shapeOf);
  if (typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as object).sort().map(([k, v]) => [k, shapeOf(v)]));
  }
  return typeof value;
}

function auditFor(subjectType: string, subjectId: string) {
  return prisma.auditEntry.findMany({ where: { subjectType, subjectId }, orderBy: [{ at: 'asc' }, { id: 'asc' }] });
}

before(async () => {
  const stamp = Date.now();
  const d = await prisma.disaster.create({
    data: { name: `Test Storm Close ${stamp}`, region: 'Test region (invented)', startedAt: new Date() }
  });
  const o = await prisma.disaster.create({
    data: { name: `Test Storm Close Other ${stamp}`, region: 'Test region (invented)', startedAt: new Date() }
  });
  disasterId = d.id;
  otherDisasterId = o.id;
  createdDisasterIds.push(d.id, o.id);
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
  // Foreign keys: reunions point at reports and disasters; introductions at decisions and
  // suggestions; decisions at suggestions; suggestions at reports; reports at contact details.
  await prisma.auditEntry.deleteMany({ where: { subjectId: { in: subjects } } });
  await prisma.reunion.deleteMany({ where: inMine });
  const suggestionIds = suggestions.map((s) => s.id);
  await prisma.introduction.deleteMany({ where: { suggestionId: { in: suggestionIds } } });
  await prisma.infoRequest.deleteMany({ where: { suggestionId: { in: suggestionIds } } });
  await prisma.decision.deleteMany({ where: { suggestionId: { in: suggestionIds } } });
  await prisma.matchSuggestion.deleteMany({ where: { id: { in: suggestionIds } } });
  await prisma.lostReport.deleteMany({ where: inMine });
  await prisma.foundReport.deleteMany({ where: inMine });
  await prisma.contactDetails.deleteMany({ where: { id: { in: [...lost, ...found].map((r) => r.contactId) } } });
  await prisma.disaster.deleteMany({ where: { id: { in: createdDisasterIds } } });
  await app.close();
  await prisma.$disconnect();
});

describe('POST /lost-reports/by-token/:token/close', () => {
  test('home with no approved introduction: a reunion with no found report, counted another way', async () => {
    const lost = await makeLost();
    const res = await close(lost.returnToken, { outcome: 'HOME' });
    assert.equal(res.statusCode, 200, res.body);
    assertNoContact(res.body);
    assertNothingAboutMatches(res.body);

    const json = res.json();
    assert.deepEqual(Object.keys(json).sort(), ['closedAt', 'closedReason', 'reunion', 'status']);
    assert.equal(json.status, 'CLOSED');
    assert.equal(json.closedReason, 'REUNITED');
    assert.deepEqual(Object.keys(json.reunion).sort(), ['confirmedAt', 'id']);

    const row = await prisma.lostReport.findUniqueOrThrow({ where: { id: lost.id } });
    assert.equal(row.status, 'CLOSED');
    assert.equal(row.closedReason, 'REUNITED');
    assert.equal(row.closedAt?.toISOString(), json.closedAt);

    const reunion = await prisma.reunion.findUniqueOrThrow({ where: { lostReportId: lost.id } });
    assert.equal(reunion.id, json.reunion.id);
    assert.equal(reunion.foundReportId, null);
    assert.equal(reunion.how, 'ANOTHER_WAY');
    assert.equal(reunion.disasterId, disasterId);

    const audit = await auditFor('LostReport', lost.id);
    assert.deepEqual(audit.map((a) => [a.actor, a.action]), [['owner', 'lost_report.closed']]);
    assert.deepEqual(audit[0].detail, { closedReason: 'REUNITED', withdrawnSuggestions: 0 });
    const reunionAudit = await auditFor('Reunion', reunion.id);
    assert.deepEqual(reunionAudit.map((a) => a.action), ['reunion.confirmed']);
    assert.deepEqual(reunionAudit[0].detail, { lostReportId: lost.id, foundReportId: null, how: 'ANOTHER_WAY' });
  });

  test('home with one approved introduction: its found report is linked and closed too', async () => {
    const lost = await makeLost();
    const { foundReportId, suggestionId } = await makeApproved(lost);
    const res = await close(lost.returnToken, { outcome: 'HOME' });
    assert.equal(res.statusCode, 200, res.body);
    assertNoContact(res.body);
    assertNothingAboutMatches(res.body, [foundReportId, suggestionId]);

    const reunion = await prisma.reunion.findUniqueOrThrow({ where: { lostReportId: lost.id } });
    assert.equal(reunion.foundReportId, foundReportId);
    assert.equal(reunion.how, 'THROUGH_MATCH');
    assert.equal(reunion.id, res.json().reunion.id);

    const found = await prisma.foundReport.findUniqueOrThrow({ where: { id: foundReportId } });
    assert.equal(found.status, 'CLOSED');
    assert.equal(found.closedReason, 'REUNITED');
    assert.equal(found.closedAt?.toISOString(), res.json().closedAt);

    // The approved suggestion keeps its decision; only open ones are withdrawn.
    const s = await prisma.matchSuggestion.findUniqueOrThrow({ where: { id: suggestionId } });
    assert.equal(s.status, 'APPROVED');

    const foundAudit = await auditFor('FoundReport', foundReportId);
    assert.deepEqual(foundAudit.map((a) => [a.actor, a.action]), [['owner', 'found_report.closed']]);
    // Day 10: the entry also counts the suggestions on the found report that the close withdrew.
    assert.deepEqual(foundAudit[0].detail, {
      closedReason: 'REUNITED', withdrawnSuggestions: 0, reunionId: reunion.id, lostReportId: lost.id
    });
    const reunionAudit = await auditFor('Reunion', reunion.id);
    assert.deepEqual(reunionAudit[0].detail, { lostReportId: lost.id, foundReportId, how: 'THROUGH_MATCH' });
  });

  test('rule 1: the two home answers have the same keys and the same kinds of value', async () => {
    const plain = await makeLost();
    const matched = await makeLost();
    const { foundReportId } = await makeApproved(matched);
    const a = await close(plain.returnToken, { outcome: 'HOME' });
    const b = await close(matched.returnToken, { outcome: 'HOME' });
    assert.equal(a.statusCode, 200);
    assert.equal(b.statusCode, 200);
    assert.deepEqual(shapeOf(JSON.parse(a.body)), shapeOf(JSON.parse(b.body)));
    assert.equal(a.headers['content-type'], b.headers['content-type']);
    for (const res of [a, b]) assertNothingAboutMatches(res.body, [foundReportId]);

    // Reading the report back afterwards says nothing more.
    for (const token of [plain.returnToken, matched.returnToken]) {
      const read = await app.inject({ method: 'GET', url: `/lost-reports/by-token/${token}` });
      assertNoContact(read.body);
      assertNothingAboutMatches(read.body, [foundReportId]);
    }
    const ra = await app.inject({ method: 'GET', url: `/lost-reports/by-token/${plain.returnToken}` });
    const rb = await app.inject({ method: 'GET', url: `/lost-reports/by-token/${matched.returnToken}` });
    assert.deepEqual(shapeOf(ra.json()), shapeOf(rb.json()));
  });

  test('home with two approved introductions links neither', async () => {
    const lost = await makeLost();
    const first = await makeApproved(lost);
    const second = await makeApproved(lost);
    const res = await close(lost.returnToken, { outcome: 'HOME' });
    assert.equal(res.statusCode, 200, res.body);
    assertNothingAboutMatches(res.body, [first.foundReportId, second.foundReportId]);

    const reunion = await prisma.reunion.findUniqueOrThrow({ where: { lostReportId: lost.id } });
    assert.equal(reunion.foundReportId, null);
    assert.equal(reunion.how, 'ANOTHER_WAY');
    for (const id of [first.foundReportId, second.foundReportId]) {
      const f = await prisma.foundReport.findUniqueOrThrow({ where: { id } });
      assert.equal(f.status, 'OPEN');
      assert.equal(f.closedReason, null);
    }
  });

  test('home when the approved found report is already in another reunion links nothing', async () => {
    const lostA = await makeLost();
    const lostB = await makeLost();
    const { foundReportId } = await makeApproved(lostA);
    const s = await makeSuggestion(lostB.id, foundReportId);
    await decide(prisma, { suggestionId: s, outcome: 'APPROVED', coordinator: COORDINATOR });

    assert.equal((await close(lostA.returnToken, { outcome: 'HOME' })).statusCode, 200);
    assert.equal((await close(lostB.returnToken, { outcome: 'HOME' })).statusCode, 200);
    const a = await prisma.reunion.findUniqueOrThrow({ where: { lostReportId: lostA.id } });
    const b = await prisma.reunion.findUniqueOrThrow({ where: { lostReportId: lostB.id } });
    assert.equal(a.foundReportId, foundReportId);
    assert.equal(b.foundReportId, null);
    assert.equal(b.how, 'ANOTHER_WAY');
  });

  test('died closes the report as DECEASED with no reunion, and the count does not move', async () => {
    const lost = await makeLost();
    const { foundReportId } = await makeApproved(lost);
    const before = (await count(disasterId)).json();
    const res = await close(lost.returnToken, { outcome: 'DIED' });
    assert.equal(res.statusCode, 200, res.body);
    assertNoContact(res.body);
    assertNothingAboutMatches(res.body, [foundReportId]);
    const json = res.json();
    assert.deepEqual(Object.keys(json).sort(), ['closedAt', 'closedReason', 'reunion', 'status']);
    assert.equal(json.closedReason, 'DECEASED');
    assert.equal(json.reunion, null);

    const row = await prisma.lostReport.findUniqueOrThrow({ where: { id: lost.id } });
    assert.equal(row.status, 'CLOSED');
    assert.equal(row.closedReason, 'DECEASED');
    assert.equal(await prisma.reunion.count({ where: { lostReportId: lost.id } }), 0);
    const found = await prisma.foundReport.findUniqueOrThrow({ where: { id: foundReportId } });
    assert.equal(found.status, 'OPEN');
    assert.deepEqual((await count(disasterId)).json(), before);

    const audit = await auditFor('LostReport', lost.id);
    assert.deepEqual(audit.map((a) => a.action), ['lost_report.closed']);
    assert.deepEqual(audit[0].detail, { closedReason: 'DECEASED', withdrawnSuggestions: 0 });
  });

  test('stopped looking closes the report as WITHDRAWN_BY_OWNER with no reunion', async () => {
    const lost = await makeLost();
    const res = await close(lost.returnToken, { outcome: 'STOPPED_LOOKING' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().closedReason, 'WITHDRAWN_BY_OWNER');
    assert.equal(res.json().reunion, null);
    const row = await prisma.lostReport.findUniqueOrThrow({ where: { id: lost.id } });
    assert.equal(row.closedReason, 'WITHDRAWN_BY_OWNER');
    assert.equal(await prisma.reunion.count({ where: { lostReportId: lost.id } }), 0);
  });

  test('the same answer twice is once: 200 with the stored record, nothing written', async () => {
    for (const outcome of ['HOME', 'DIED', 'STOPPED_LOOKING']) {
      const lost = await makeLost();
      const first = await close(lost.returnToken, { outcome });
      assert.equal(first.statusCode, 200, first.body);
      const before = await writes();
      const again = await close(lost.returnToken, { outcome });
      assert.equal(again.statusCode, 200, again.body);
      assert.deepEqual(again.json(), first.json());
      assert.deepEqual(await writes(), before);
    }
  });

  test('a different answer on a closed report is 409 and changes nothing', async () => {
    const lost = await makeLost();
    const first = (await close(lost.returnToken, { outcome: 'HOME' })).json();
    const before = await writes();
    for (const outcome of ['DIED', 'STOPPED_LOOKING']) {
      const res = await close(lost.returnToken, { outcome });
      assert.equal(res.statusCode, 409, res.body);
      assert.deepEqual(res.json(), { error: 'already_closed', closedReason: 'REUNITED', closedAt: first.closedAt });
      assertNothingAboutMatches(res.body);
    }
    assert.deepEqual(await writes(), before);
    const row = await prisma.lostReport.findUniqueOrThrow({ where: { id: lost.id } });
    assert.equal(row.closedReason, 'REUNITED');
  });

  test('two requests at once make one reunion', async () => {
    const lost = await makeLost();
    const { foundReportId } = await makeApproved(lost);
    const results = await Promise.all([
      close(lost.returnToken, { outcome: 'HOME' }),
      close(lost.returnToken, { outcome: 'HOME' }),
      close(lost.returnToken, { outcome: 'HOME' })
    ]);
    for (const r of results) assert.equal(r.statusCode, 200, r.body);
    const ids = new Set(results.map((r) => r.json().reunion.id));
    assert.equal(ids.size, 1);
    assert.equal(await prisma.reunion.count({ where: { lostReportId: lost.id } }), 1);
    assert.equal(await prisma.reunion.count({ where: { foundReportId } }), 1);
    assert.equal((await auditFor('LostReport', lost.id)).length, 1);
  });

  test('two different answers at once: one is recorded, the other is 409', async () => {
    const lost = await makeLost();
    const [a, b] = await Promise.all([
      close(lost.returnToken, { outcome: 'HOME' }),
      close(lost.returnToken, { outcome: 'DIED' })
    ]);
    assert.deepEqual([a.statusCode, b.statusCode].sort(), [200, 409], `${a.body} ${b.body}`);
    const winner = a.statusCode === 200 ? a : b;
    const row = await prisma.lostReport.findUniqueOrThrow({ where: { id: lost.id } });
    assert.equal(row.closedReason, winner.json().closedReason);
    assert.equal(await prisma.reunion.count({ where: { lostReportId: lost.id } }), row.closedReason === 'REUNITED' ? 1 : 0);
  });

  test('a missing or unknown outcome is 400 and writes nothing', async () => {
    const lost = await makeLost();
    const before = await writes();
    for (const body of [{}, { outcome: 'FOUND' }, { outcome: 'home' }, { outcome: null }]) {
      const res = await close(lost.returnToken, body);
      assert.equal(res.statusCode, 400, res.body);
      const json = res.json();
      assert.equal(json.error, 'invalid_close');
      assert.ok(json.issues.some((i: { path: string }) => i.path === 'outcome'), res.body);
    }
    assert.deepEqual(await writes(), before);
    const row = await prisma.lostReport.findUniqueOrThrow({ where: { id: lost.id } });
    assert.equal(row.status, 'OPEN');
  });

  test('an unknown token is 404', async () => {
    const res = await close('not-a-real-token', { outcome: 'HOME' });
    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.json(), { error: 'not_found' });
  });
});

describe('what a close does to match suggestions', () => {
  test('pending and needs-info suggestions are withdrawn and leave the queue', async () => {
    const lost = await makeLost();
    const pending = await makeSuggestion(lost.id, (await makeFound()).id);
    const needsInfo = await makeSuggestion(lost.id, (await makeFound()).id);
    await decide(prisma, {
      suggestionId: needsInfo, outcome: 'NEEDS_INFO', coordinator: COORDINATOR, note: 'Ask about the collar.',
      askSide: 'OWNER', question: 'COLLAR'
    });
    const rejected = await makeSuggestion(lost.id, (await makeFound()).id);
    await decide(prisma, { suggestionId: rejected, outcome: 'REJECTED', coordinator: COORDINATOR, note: 'Different dog.' });

    const queue = async (status: string) =>
      (await app.inject({ method: 'GET', url: `/match-suggestions?disasterId=${disasterId}&status=${status}` }))
        .json()
        .suggestions.map((s: { id: string }) => s.id);
    assert.ok((await queue('PENDING')).includes(pending));
    assert.ok((await queue('NEEDS_INFO')).includes(needsInfo));

    const res = await close(lost.returnToken, { outcome: 'STOPPED_LOOKING' });
    assert.equal(res.statusCode, 200, res.body);
    assertNothingAboutMatches(res.body);

    const statuses = Object.fromEntries(
      (await prisma.matchSuggestion.findMany({ where: { lostReportId: lost.id } })).map((s) => [s.id, s.status])
    );
    assert.deepEqual(statuses, { [pending]: 'WITHDRAWN', [needsInfo]: 'WITHDRAWN', [rejected]: 'REJECTED' });
    assert.ok(!(await queue('PENDING')).includes(pending));
    assert.ok(!(await queue('NEEDS_INFO')).includes(needsInfo));

    const lostAudit = await auditFor('LostReport', lost.id);
    assert.deepEqual(lostAudit[0].detail, { closedReason: 'WITHDRAWN_BY_OWNER', withdrawnSuggestions: 2 });
    for (const id of [pending, needsInfo]) {
      const a = await auditFor('MatchSuggestion', id);
      const last = a[a.length - 1];
      assert.equal(last.action, 'suggestion.withdrawn');
      assert.equal(last.actor, 'owner');
      // Day 10 adds the found report's id and which report's close withdrew it.
      const s = await prisma.matchSuggestion.findUniqueOrThrow({ where: { id } });
      assert.deepEqual(last.detail, {
        lostReportId: lost.id, foundReportId: s.foundReportId, closedReport: 'LOST', closedReason: 'WITHDRAWN_BY_OWNER'
      });
    }
    assert.ok(!(await auditFor('MatchSuggestion', rejected)).some((a) => a.action === 'suggestion.withdrawn'));
  });

  test('a suggestion withdrawn by a close cannot be decided', async () => {
    const lost = await makeLost();
    const id = await makeSuggestion(lost.id, (await makeFound()).id);
    await close(lost.returnToken, { outcome: 'DIED' });
    const res = await app.inject({
      method: 'POST',
      url: `/match-suggestions/${id}/decisions`,
      payload: { outcome: 'APPROVED', coordinator: COORDINATOR }
    });
    assert.equal(res.statusCode, 409, res.body);
    assert.deepEqual(res.json(), { error: 'already_decided', status: 'WITHDRAWN' });
    assert.equal(await prisma.introduction.count({ where: { suggestionId: id } }), 0);
  });

  test('the matcher makes no suggestion for a closed report', async () => {
    const open = await makeLost();
    const closed = await makeLost();
    await close(closed.returnToken, { outcome: 'STOPPED_LOOKING' });
    assert.deepEqual(await suggestForLostReport(prisma, closed.id), []);

    // A found report filed afterwards is suggested for the open twin and not for the closed one.
    const res = await app.inject({
      method: 'POST',
      url: '/found-reports',
      payload: {
        disasterId,
        kind: 'DOG',
        description: FOUND_DESCRIPTION,
        foundPlace: FOUND_PLACE,
        foundAt: new Date(Date.now() - 1 * HOUR_MS).toISOString(),
        foundLat: 29.95,
        foundLng: -90.07,
        holderKind: 'FINDER',
        contact: { name: FINDER_NAME, phone: FINDER_PHONE }
      }
    });
    assert.equal(res.statusCode, 201, res.body);
    const made = await prisma.matchSuggestion.findMany({ where: { foundReportId: res.json().id } });
    const lostIds = made.map((s) => s.lostReportId);
    assert.ok(lostIds.includes(open.id), 'the open twin should have been suggested');
    assert.ok(!lostIds.includes(closed.id));
  });
});

describe('GET /lost-reports/by-token/:token after a close', () => {
  test('returns closedReason and closedAt, and nothing about a match', async () => {
    const lost = await makeLost();
    const before = await app.inject({ method: 'GET', url: `/lost-reports/by-token/${lost.returnToken}` });
    assert.equal(before.json().closedReason, null);
    assert.equal(before.json().closedAt, null);

    const { foundReportId } = await makeApproved(lost);
    const closed = (await close(lost.returnToken, { outcome: 'HOME' })).json();
    const res = await app.inject({ method: 'GET', url: `/lost-reports/by-token/${lost.returnToken}` });
    assert.equal(res.statusCode, 200);
    assertNoContact(res.body);
    assertNothingAboutMatches(res.body, [foundReportId]);
    const json = res.json();
    assert.deepEqual(Object.keys(json).sort(), [
      'closedAt', 'closedReason', 'createdAt', 'description', 'disaster', 'id', 'infoRequests', 'kind',
      'lastSeenAt', 'lastSeenPlace', 'status'
    ]);
    assert.deepEqual(json.infoRequests, []);
    assert.equal(json.status, 'CLOSED');
    assert.equal(json.closedReason, 'REUNITED');
    assert.equal(json.closedAt, closed.closedAt);
  });
});

describe('GET /disasters/:id/reunions/count', () => {
  test('counts the reunions in one disaster, and never says how', async () => {
    const empty = await count(otherDisasterId);
    assert.equal(empty.statusCode, 200);
    assert.deepEqual(empty.json(), { count: 0 });

    const matched = await makeLost(otherDisasterId);
    const found = await makeFound(otherDisasterId);
    const s = await makeSuggestion(matched.id, found.id);
    await decide(prisma, { suggestionId: s, outcome: 'APPROVED', coordinator: COORDINATOR });
    await close(matched.returnToken, { outcome: 'HOME' });
    const walkedHome = await makeLost(otherDisasterId);
    await close(walkedHome.returnToken, { outcome: 'HOME' });
    const died = await makeLost(otherDisasterId);
    await close(died.returnToken, { outcome: 'DIED' });
    const stopped = await makeLost(otherDisasterId);
    await close(stopped.returnToken, { outcome: 'STOPPED_LOOKING' });

    const res = await count(otherDisasterId);
    assert.equal(res.statusCode, 200);
    // Only the total: a split by how would tell an owner whether her match was approved.
    assert.deepEqual(res.json(), { count: 2 });
    for (const s of ['how', 'THROUGH_MATCH', 'ANOTHER_WAY', 'throughMatch', 'anotherWay']) {
      assert.ok(!res.body.includes(s), `the count must not contain ${s}: ${res.body}`);
    }
    // The split is still kept, in the database.
    const kept = await prisma.reunion.groupBy({ by: ['how'], where: { disasterId: otherDisasterId }, _count: { _all: true } });
    assert.deepEqual(
      Object.fromEntries(kept.map((g) => [g.how, g._count._all])),
      { THROUGH_MATCH: 1, ANOTHER_WAY: 1 }
    );

    // The other disaster's reunions are not counted here.
    const mine = (await count(disasterId)).json();
    const expected = await prisma.reunion.count({ where: { disasterId } });
    assert.equal(mine.count, expected);
  });

  test('an unknown disaster is 404', async () => {
    const res = await count('no-such-disaster');
    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.json(), { error: 'unknown_disaster' });
  });
});

describe('the rules the close keeps', () => {
  test('the database refuses a closed report with no reason, and a reason on an open one', async () => {
    const lost = await makeLost();
    await assert.rejects(prisma.lostReport.update({ where: { id: lost.id }, data: { status: 'CLOSED' } }));
    await assert.rejects(
      prisma.lostReport.update({ where: { id: lost.id }, data: { status: 'CLOSED', closedReason: 'REUNITED' } })
    );
    await assert.rejects(prisma.lostReport.update({ where: { id: lost.id }, data: { closedReason: 'DECEASED' } }));
    const found = await makeFound();
    await assert.rejects(prisma.foundReport.update({ where: { id: found.id }, data: { status: 'CLOSED' } }));
    await assert.rejects(prisma.foundReport.update({ where: { id: found.id }, data: { closedAt: new Date() } }));
    const row = await prisma.lostReport.findUniqueOrThrow({ where: { id: lost.id } });
    assert.equal(row.status, 'OPEN');
  });

  test('the database refuses a reunion whose how does not match its found report', async () => {
    const lost = await makeLost();
    const found = await makeFound();
    await assert.rejects(prisma.reunion.create({ data: { lostReportId: lost.id, disasterId, how: 'THROUGH_MATCH' } }));
    await assert.rejects(
      prisma.reunion.create({ data: { lostReportId: lost.id, foundReportId: found.id, disasterId, how: 'ANOTHER_WAY' } })
    );
    assert.equal(await prisma.reunion.count({ where: { lostReportId: lost.id } }), 0);
  });

  test('audit details from a close carry no report text and no contact details', async () => {
    const lost = await prisma.lostReport.findMany({ where: { disasterId: { in: createdDisasterIds } }, select: { id: true } });
    const reunions = await prisma.reunion.findMany({ where: { disasterId: { in: createdDisasterIds } }, select: { id: true } });
    const found = await prisma.foundReport.findMany({ where: { disasterId: { in: createdDisasterIds } }, select: { id: true } });
    const audit = await prisma.auditEntry.findMany({
      where: { actor: 'owner', subjectId: { in: [...lost, ...reunions, ...found].map((r) => r.id) } }
    });
    assert.ok(audit.length > 0);
    for (const a of audit) {
      const detail = JSON.stringify(a.detail);
      for (const text of [LOST_DESCRIPTION, LOST_PLACE, FOUND_DESCRIPTION, FOUND_PLACE, 'Biscuit']) {
        assert.ok(!detail.includes(text), `audit detail must not contain "${text}": ${detail}`);
      }
      assertNoContact(detail);
    }
  });
});

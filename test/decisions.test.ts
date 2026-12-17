import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';
import { buildApp } from '../src/app.js';
import { checkAfterEveryTest } from './helpers/invariant.js';
import { decide } from '../src/decisions/decide.js';
import { newReturnToken } from '../src/reports/return-token.js';

// These tests write to a real database. Refuse to run against anything but a test one.
if (!process.env.DATABASE_URL?.match(/_test(\?|$)/)) {
  throw new Error('DATABASE_URL must point at a *_test database. Run the tests with: npm test');
}

const prisma = new PrismaClient();
const app = await buildApp({ prisma, logger: false });

// Invented contact details only.
const OWNER_PHONE = '555-0171';
const OWNER_EMAIL = 'owner.rosalind@example.com';
const OWNER_NAME = 'Rosalind Quillfeather';
const FINDER_PHONE = '555-0172';
const FINDER_EMAIL = 'finder.tobias@example.com';
const FINDER_NAME = 'Tobias Wrenfield';

// Report text, so the audit trail can be checked for it.
const LOST_DESCRIPTION = 'Grey tabby, green eyes, white socks on both front paws. Answers to Pebble.';
const LOST_PLACE = 'Back yard on Heron Lane (invented)';
const FOUND_DESCRIPTION = 'Grey tabby with white front socks, sheltering in my garage.';
const FOUND_PLACE = 'Heron Lane garage (invented)';

const COORDINATOR = 'Abby';
const HOUR_MS = 60 * 60 * 1000;

let disasterId = '';
const createdDisasterIds: string[] = [];
// Day 10's rule, checked after every test in this file: see test/helpers/invariant.ts.
checkAfterEveryTest(prisma, createdDisasterIds);
const createdSuggestionIds: string[] = [];

// One lost report, one found report and a PENDING suggestion between them, in this file's
// disaster. Written straight to the database: the matcher has its own tests.
async function makeSuggestion() {
  const lost = await prisma.lostReport.create({
    data: {
      disaster: { connect: { id: disasterId } },
      kind: 'CAT',
      description: LOST_DESCRIPTION,
      lastSeenAt: new Date(Date.now() - 6 * HOUR_MS),
      lastSeenPlace: LOST_PLACE,
      returnToken: newReturnToken(),
      contact: { create: { name: OWNER_NAME, phone: OWNER_PHONE, email: OWNER_EMAIL } }
    }
  });
  const found = await prisma.foundReport.create({
    data: {
      disaster: { connect: { id: disasterId } },
      kind: 'CAT',
      description: FOUND_DESCRIPTION,
      foundAt: new Date(Date.now() - 2 * HOUR_MS),
      foundPlace: FOUND_PLACE,
      holderKind: 'FINDER',
      returnToken: newReturnToken(),
      contact: { create: { name: FINDER_NAME, phone: FINDER_PHONE, email: FINDER_EMAIL } }
    }
  });
  const s = await prisma.matchSuggestion.create({
    data: {
      lostReportId: lost.id,
      foundReportId: found.id,
      score: 0.8,
      reasons: ['Both reports are about a cat.', 'Found 4 hours after it was last seen.']
    }
  });
  createdSuggestionIds.push(s.id);
  return s.id;
}

function postDecision(suggestionId: string, body: unknown) {
  return app.inject({
    method: 'POST',
    url: `/match-suggestions/${suggestionId}/decisions`,
    payload: body as object
  });
}

async function rowCounts(suggestionId: string) {
  return {
    decisions: await prisma.decision.count({ where: { suggestionId } }),
    introductions: await prisma.introduction.count({ where: { suggestionId } }),
    audit: await prisma.auditEntry.count({ where: { subjectType: 'MatchSuggestion', subjectId: suggestionId } })
  };
}

function auditFor(suggestionId: string) {
  return prisma.auditEntry.findMany({
    where: { subjectType: 'MatchSuggestion', subjectId: suggestionId },
    orderBy: [{ at: 'asc' }, { id: 'asc' }]
  });
}

function assertNoContact(json: string) {
  for (const s of [
    OWNER_PHONE, OWNER_EMAIL, OWNER_NAME, FINDER_PHONE, FINDER_EMAIL, FINDER_NAME,
    'contactId', '"contact"', 'phone', 'email'
  ]) {
    assert.ok(!json.includes(s), `response must not contain ${s}: ${json}`);
  }
}

function issueMessages(body: string) {
  return (JSON.parse(body).issues as { path: string; message: string }[]);
}

before(async () => {
  const d = await prisma.disaster.create({
    data: { name: `Test Storm Decisions ${Date.now()}`, region: 'Test region (invented)', startedAt: new Date() }
  });
  disasterId = d.id;
  createdDisasterIds.push(d.id);
});

after(async () => {
  const inMine = { disasterId: { in: createdDisasterIds } };
  const mine = await prisma.matchSuggestion.findMany({
    where: { OR: [{ lostReport: inMine }, { foundReport: inMine }] },
    select: { id: true }
  });
  const suggestionIds = [...new Set([...createdSuggestionIds, ...mine.map((s) => s.id)])];
  // Foreign keys: introductions point at decisions and suggestions, decisions at suggestions,
  // suggestions at reports, reports at contact details and disasters.
  await prisma.auditEntry.deleteMany({
    where: { subjectType: 'MatchSuggestion', subjectId: { in: suggestionIds } }
  });
  await prisma.introduction.deleteMany({ where: { suggestionId: { in: suggestionIds } } });
  await prisma.infoRequest.deleteMany({ where: { suggestionId: { in: suggestionIds } } });
  await prisma.decision.deleteMany({ where: { suggestionId: { in: suggestionIds } } });
  await prisma.matchSuggestion.deleteMany({ where: { id: { in: suggestionIds } } });
  const lost = await prisma.lostReport.findMany({ where: inMine, select: { contactId: true } });
  const found = await prisma.foundReport.findMany({ where: inMine, select: { contactId: true } });
  await prisma.lostReport.deleteMany({ where: inMine });
  await prisma.foundReport.deleteMany({ where: inMine });
  await prisma.contactDetails.deleteMany({
    where: { id: { in: [...lost, ...found].map((r) => r.contactId) } }
  });
  await prisma.disaster.deleteMany({ where: { id: { in: createdDisasterIds } } });
  await app.close();
  await prisma.$disconnect();
});

// Shared by the decision tests and the read tests below.
let approvedId = '';
let rejectedId = '';
let needsInfoThenApprovedId = '';
let pendingId = '';

describe('POST /match-suggestions/:id/decisions', () => {
  test('approving records the decision, one introduction and two audit entries', async () => {
    approvedId = await makeSuggestion();
    const res = await postDecision(approvedId, {
      outcome: 'APPROVED',
      coordinator: `  ${COORDINATOR}  `,
      note: 'Same white socks and same street.'
    });
    assert.equal(res.statusCode, 201, res.body);
    assertNoContact(res.body);

    const json = res.json();
    assert.deepEqual(Object.keys(json).sort(), ['decision', 'infoRequest', 'introduction', 'suggestion']);
    assert.equal(json.infoRequest, null);
    assert.deepEqual(Object.keys(json.decision).sort(), ['coordinator', 'createdAt', 'id', 'note', 'outcome']);
    assert.equal(json.decision.outcome, 'APPROVED');
    assert.equal(json.decision.coordinator, COORDINATOR);
    assert.equal(json.decision.note, 'Same white socks and same street.');
    assert.deepEqual(json.suggestion, { id: approvedId, status: 'APPROVED' });
    assert.deepEqual(Object.keys(json.introduction).sort(), ['createdAt', 'id']);

    const s = await prisma.matchSuggestion.findUniqueOrThrow({ where: { id: approvedId } });
    assert.equal(s.status, 'APPROVED');

    const decisions = await prisma.decision.findMany({ where: { suggestionId: approvedId } });
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0].id, json.decision.id);
    assert.equal(decisions[0].coordinator, COORDINATOR);

    const intros = await prisma.introduction.findMany({ where: { suggestionId: approvedId } });
    assert.equal(intros.length, 1);
    assert.equal(intros[0].id, json.introduction.id);
    assert.equal(intros[0].decisionId, decisions[0].id);
    assert.equal(intros[0].ownerNotifiedAt, null);
    assert.equal(intros[0].holderNotifiedAt, null);

    const audit = await auditFor(approvedId);
    assert.deepEqual(audit.map((a) => a.action), ['decision.recorded', 'introduction.created']);
    for (const a of audit) {
      assert.equal(a.actor, COORDINATOR);
      assert.equal(a.subjectType, 'MatchSuggestion');
      assert.equal(a.subjectId, approvedId);
    }
    assert.deepEqual(audit[0].detail, { decisionId: decisions[0].id, outcome: 'APPROVED' });
    assert.deepEqual(audit[1].detail, { introductionId: intros[0].id, decisionId: decisions[0].id });
  });

  test('rejecting needs a note', async () => {
    rejectedId = await makeSuggestion();
    const before = await rowCounts(rejectedId);
    const res = await postDecision(rejectedId, { outcome: 'REJECTED', coordinator: COORDINATOR, note: '   ' });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error, 'invalid_decision');
    assert.ok(
      issueMessages(res.body).some((i) => i.path === 'note' && i.message === 'Say why you are rejecting this match.'),
      res.body
    );
    assert.deepEqual(await rowCounts(rejectedId), before);
  });

  test('rejecting moves the suggestion to REJECTED with no introduction', async () => {
    const res = await postDecision(rejectedId, {
      outcome: 'REJECTED',
      coordinator: COORDINATOR,
      note: 'The owner says Pebble has a notched left ear; this cat does not.'
    });
    assert.equal(res.statusCode, 201, res.body);
    const json = res.json();
    assert.equal(json.introduction, null);
    assert.equal(json.infoRequest, null);
    assert.deepEqual(json.suggestion, { id: rejectedId, status: 'REJECTED' });

    const s = await prisma.matchSuggestion.findUniqueOrThrow({ where: { id: rejectedId } });
    assert.equal(s.status, 'REJECTED');
    assert.equal(await prisma.introduction.count({ where: { suggestionId: rejectedId } }), 0);
    const audit = await auditFor(rejectedId);
    assert.equal(audit.length, 1);
    assert.equal(audit[0].action, 'decision.recorded');
    assert.equal(audit[0].actor, COORDINATOR);
    assert.deepEqual(audit[0].detail, { decisionId: json.decision.id, outcome: 'REJECTED' });
  });

  test('needs-info leaves the suggestion open, and a later approval creates the introduction', async () => {
    needsInfoThenApprovedId = await makeSuggestion();

    // Day 9 changed day 5's rule: an ask needs a side and a question; its note is optional.
    const noSide = await postDecision(needsInfoThenApprovedId, { outcome: 'NEEDS_INFO', coordinator: COORDINATOR });
    assert.equal(noSide.statusCode, 400);
    assert.deepEqual(issueMessages(noSide.body).map((i) => i.path).sort(), ['askSide', 'question'], noSide.body);
    assert.deepEqual(await rowCounts(needsInfoThenApprovedId), { decisions: 0, introductions: 0, audit: 0 });

    const ask = await postDecision(needsInfoThenApprovedId, {
      outcome: 'NEEDS_INFO',
      coordinator: COORDINATOR,
      askSide: 'OWNER',
      question: 'MARKINGS'
    });
    assert.equal(ask.statusCode, 201, ask.body);
    assert.equal(ask.json().decision.note, null);
    assert.equal(ask.json().introduction, null);
    assert.equal(ask.json().suggestion.status, 'NEEDS_INFO');
    assert.equal(await prisma.introduction.count({ where: { suggestionId: needsInfoThenApprovedId } }), 0);

    const approve = await postDecision(needsInfoThenApprovedId, { outcome: 'APPROVED', coordinator: 'Jordan' });
    assert.equal(approve.statusCode, 201, approve.body);
    assert.equal(approve.json().decision.note, null);
    assert.equal(approve.json().suggestion.status, 'APPROVED');

    const decisions = await prisma.decision.findMany({
      where: { suggestionId: needsInfoThenApprovedId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
    });
    assert.deepEqual(decisions.map((d) => d.outcome), ['NEEDS_INFO', 'APPROVED']);
    assert.deepEqual(decisions.map((d) => d.coordinator), [COORDINATOR, 'Jordan']);
    const intro = await prisma.introduction.findUniqueOrThrow({ where: { suggestionId: needsInfoThenApprovedId } });
    assert.equal(intro.decisionId, decisions[1].id);

    const audit = await auditFor(needsInfoThenApprovedId);
    assert.deepEqual(audit.map((a) => a.action), [
      'decision.recorded', 'info_request.created', 'decision.recorded', 'introduction.created'
    ]);
    assert.deepEqual(audit.map((a) => a.actor), [COORDINATOR, COORDINATOR, 'Jordan', 'Jordan']);
  });

  test('deciding again after APPROVED or REJECTED is 409 and writes nothing', async () => {
    for (const [id, status] of [[approvedId, 'APPROVED'], [rejectedId, 'REJECTED']] as const) {
      for (const outcome of ['APPROVED', 'REJECTED', 'NEEDS_INFO']) {
        const before = await rowCounts(id);
        const ask = outcome === 'NEEDS_INFO' ? { askSide: 'HOLDER', question: 'COLLAR' } : {};
        const res = await postDecision(id, { outcome, coordinator: 'Jordan', note: 'Second opinion.', ...ask });
        assert.equal(res.statusCode, 409, res.body);
        assert.deepEqual(res.json(), { error: 'already_decided', status });
        assert.deepEqual(await rowCounts(id), before);
        const s = await prisma.matchSuggestion.findUniqueOrThrow({ where: { id } });
        assert.equal(s.status, status);
      }
    }
  });

  test('a WITHDRAWN suggestion cannot be decided', async () => {
    const id = await makeSuggestion();
    await prisma.matchSuggestion.update({ where: { id }, data: { status: 'WITHDRAWN' } });
    const res = await postDecision(id, { outcome: 'APPROVED', coordinator: COORDINATOR });
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json(), { error: 'already_decided', status: 'WITHDRAWN' });
    assert.deepEqual(await rowCounts(id), { decisions: 0, introductions: 0, audit: 0 });
  });

  test('two approvals at the same moment: one wins, one gets 409, one introduction', async () => {
    const id = await makeSuggestion();
    const [a, b] = await Promise.all([
      postDecision(id, { outcome: 'APPROVED', coordinator: COORDINATOR }),
      postDecision(id, { outcome: 'APPROVED', coordinator: 'Jordan' })
    ]);
    assert.deepEqual([a.statusCode, b.statusCode].sort(), [201, 409], `${a.body} ${b.body}`);
    const loser = a.statusCode === 409 ? a : b;
    assert.deepEqual(loser.json(), { error: 'already_decided', status: 'APPROVED' });
    assert.deepEqual(await rowCounts(id), { decisions: 1, introductions: 1, audit: 2 });
  });

  test('an approval and a rejection at the same moment: exactly one decision is recorded', async () => {
    const id = await makeSuggestion();
    const results = await Promise.all([
      decide(prisma, { suggestionId: id, outcome: 'APPROVED', coordinator: COORDINATOR }),
      decide(prisma, { suggestionId: id, outcome: 'REJECTED', coordinator: 'Jordan', note: 'Wrong cat.' })
    ]);
    assert.deepEqual(results.map((r) => r.kind).sort(), ['already_decided', 'decided']);
    const counts = await rowCounts(id);
    assert.equal(counts.decisions, 1);
    const winner = results.find((r) => r.kind === 'decided');
    assert.ok(winner && winner.kind === 'decided');
    assert.equal(counts.introductions, winner.decision.outcome === 'APPROVED' ? 1 : 0);
  });

  test('a missing coordinator name is 400 with a readable message', async () => {
    pendingId = await makeSuggestion();
    for (const coordinator of [undefined, '', '   ']) {
      const res = await postDecision(pendingId, { outcome: 'APPROVED', coordinator });
      assert.equal(res.statusCode, 400);
      assert.equal(res.json().error, 'invalid_decision');
      assert.deepEqual(issueMessages(res.body), [{ path: 'coordinator', message: 'Put your name on the decision.' }]);
    }
  });

  test('a missing name and a missing note are reported together', async () => {
    const res = await postDecision(pendingId, { outcome: 'REJECTED', coordinator: ' ', note: ' ' });
    assert.equal(res.statusCode, 400);
    const paths = issueMessages(res.body).map((i) => i.path).sort();
    assert.deepEqual(paths, ['coordinator', 'note'], res.body);
  });

  test('an unknown outcome is 400', async () => {
    const res = await postDecision(pendingId, { outcome: 'MAYBE', coordinator: COORDINATOR, note: 'Hmm.' });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error, 'invalid_decision');
    assert.ok(issueMessages(res.body).some((i) => i.path === 'outcome'), res.body);
  });

  test('a note over 1000 characters is 400', async () => {
    const res = await postDecision(pendingId, { outcome: 'APPROVED', coordinator: COORDINATOR, note: 'x'.repeat(1001) });
    assert.equal(res.statusCode, 400);
    assert.ok(issueMessages(res.body).some((i) => i.path === 'note'), res.body);
    assert.deepEqual(await rowCounts(pendingId), { decisions: 0, introductions: 0, audit: 0 });
  });

  test('an unknown suggestion is 404 and writes nothing', async () => {
    const res = await postDecision('no-such-suggestion', { outcome: 'APPROVED', coordinator: COORDINATOR });
    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.json(), { error: 'unknown_suggestion' });
    assert.deepEqual(await rowCounts('no-such-suggestion'), { decisions: 0, introductions: 0, audit: 0 });
  });
});

describe('the rules the decisions keep', () => {
  test('every introduction belongs to an APPROVED decision', async () => {
    const intros = await prisma.introduction.findMany({
      where: { suggestionId: { in: createdSuggestionIds } },
      include: { decision: true }
    });
    assert.ok(intros.length >= 3, `expected the approvals above to have made introductions, got ${intros.length}`);
    for (const intro of intros) {
      assert.equal(intro.decision.outcome, 'APPROVED');
      assert.equal(intro.decision.suggestionId, intro.suggestionId);
    }
  });

  test('audit details carry no note text and no report text', async () => {
    const audit = await prisma.auditEntry.findMany({
      where: { subjectType: 'MatchSuggestion', subjectId: { in: createdSuggestionIds } }
    });
    assert.ok(audit.length > 0);
    const notes = (await prisma.decision.findMany({
      where: { suggestionId: { in: createdSuggestionIds }, note: { not: null } },
      select: { note: true }
    })).map((d) => d.note as string);
    assert.ok(notes.length > 0);
    for (const a of audit) {
      const detail = JSON.stringify(a.detail);
      for (const text of [...notes, LOST_DESCRIPTION, LOST_PLACE, FOUND_DESCRIPTION, FOUND_PLACE, 'Pebble']) {
        assert.ok(!detail.includes(text), `audit detail must not contain "${text}": ${detail}`);
      }
      assertNoContact(detail);
    }
  });
});

describe('reading decided suggestions', () => {
  test('the default queue shows only PENDING suggestions', async () => {
    const res = await app.inject({ method: 'GET', url: `/match-suggestions?disasterId=${disasterId}` });
    assert.equal(res.statusCode, 200);
    assertNoContact(res.body);
    const { suggestions } = res.json();
    assert.ok(suggestions.length > 0);
    for (const s of suggestions) {
      assert.equal(s.status, 'PENDING');
      assert.equal(s.latestDecision, null);
      assert.equal(s.introduction, null);
    }
    const ids = suggestions.map((s: { id: string }) => s.id);
    assert.ok(ids.includes(pendingId));
    for (const decided of [approvedId, rejectedId, needsInfoThenApprovedId]) assert.ok(!ids.includes(decided));
  });

  test('?status=APPROVED shows the approved ones with their decision and introduction', async () => {
    const res = await app.inject({ method: 'GET', url: `/match-suggestions?disasterId=${disasterId}&status=APPROVED` });
    assert.equal(res.statusCode, 200);
    assertNoContact(res.body);
    const { suggestions } = res.json();
    assert.ok(suggestions.every((s: { status: string }) => s.status === 'APPROVED'));
    const s = suggestions.find((x: { id: string }) => x.id === approvedId);
    assert.ok(s, res.body);
    assert.deepEqual(Object.keys(s.latestDecision).sort(), ['coordinator', 'createdAt', 'id', 'note', 'outcome']);
    assert.equal(s.latestDecision.outcome, 'APPROVED');
    assert.equal(s.latestDecision.coordinator, COORDINATOR);
    assert.deepEqual(Object.keys(s.introduction).sort(), ['createdAt', 'holderNotifiedAt', 'id', 'ownerNotifiedAt']);
    assert.equal(s.introduction.ownerNotifiedAt, null);
    assert.equal(s.introduction.holderNotifiedAt, null);

    // The one approved after asking for more shows its newest decision.
    const later = suggestions.find((x: { id: string }) => x.id === needsInfoThenApprovedId);
    assert.equal(later.latestDecision.outcome, 'APPROVED');
    assert.equal(later.latestDecision.coordinator, 'Jordan');
  });

  test('?status=all includes every status; a bad status is 400', async () => {
    const all = await app.inject({ method: 'GET', url: `/match-suggestions?disasterId=${disasterId}&status=all` });
    assert.equal(all.statusCode, 200);
    assertNoContact(all.body);
    const statuses = new Set(all.json().suggestions.map((s: { status: string }) => s.status));
    for (const st of ['PENDING', 'APPROVED', 'REJECTED', 'WITHDRAWN']) assert.ok(statuses.has(st), all.body);

    const bad = await app.inject({ method: 'GET', url: `/match-suggestions?disasterId=${disasterId}&status=MAYBE` });
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.json().error, 'invalid_query');
  });

  test('GET /match-suggestions/:id shows decisions and audit entries in order', async () => {
    const res = await app.inject({ method: 'GET', url: `/match-suggestions/${needsInfoThenApprovedId}` });
    assert.equal(res.statusCode, 200);
    assertNoContact(res.body);
    const { suggestion: s } = res.json();
    assert.equal(s.id, needsInfoThenApprovedId);
    assert.equal(s.status, 'APPROVED');
    assert.equal(s.lostReport.description, LOST_DESCRIPTION);
    assert.deepEqual(s.decisions.map((d: { outcome: string }) => d.outcome), ['NEEDS_INFO', 'APPROVED']);
    assert.equal(s.latestDecision.id, s.decisions[1].id);
    assert.equal(s.introduction.ownerNotifiedAt, null);
    assert.deepEqual(
      s.audit.map((a: { action: string }) => a.action),
      ['decision.recorded', 'info_request.created', 'decision.recorded', 'introduction.created']
    );
    assert.deepEqual(Object.keys(s.audit[0]).sort(), ['action', 'actor', 'at', 'detail', 'id']);
    assert.deepEqual(s.audit[3].detail, { introductionId: s.introduction.id, decisionId: s.decisions[1].id });
  });

  test('GET /match-suggestions/:id for an unknown id is 404', async () => {
    const res = await app.inject({ method: 'GET', url: '/match-suggestions/no-such-suggestion' });
    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.json(), { error: 'unknown_suggestion' });
  });
});

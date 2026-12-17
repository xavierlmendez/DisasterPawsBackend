// Day 9: a coordinator asks one side for more. The ask is a NEEDS_INFO decision that names a side
// and a set question; the question shows on that side's return-link page only, the answer comes
// back to the queue, and the page never shows it back.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { PrismaClient } from '@prisma/client';
import { buildApp } from '../src/app.js';
import { checkAfterEveryTest } from './helpers/invariant.js';
import { decide } from '../src/decisions/decide.js';
import { SET_QUESTIONS } from '../src/info-requests/questions.js';
import { newReturnToken } from '../src/reports/return-token.js';

// These tests write to a real database. Refuse to run against anything but a test one.
if (!process.env.DATABASE_URL?.match(/_test(\?|$)/)) {
  throw new Error('DATABASE_URL must point at a *_test database. Run the tests with: npm test');
}

const prisma = new PrismaClient();
const app = await buildApp({ prisma, logger: false });

// A second client that counts every query, for "refused before the database is asked".
const countingPrisma = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
let queriesSent = 0;
countingPrisma.$on('query', () => {
  queriesSent += 1;
});
const countingApp = await buildApp({ prisma: countingPrisma, logger: false });

// Invented people and text only.
const OWNER_PHONE = '555-0163';
const OWNER_NAME = 'Maya';
const FINDER_PHONE = '555-0157';
const FINDER_NAME = 'Derik';
const COORDINATOR = 'Abby';
const NOTE = 'The finder mentioned a torn left ear on the phone; check with the owner (invented).';
const ANSWER = 'Red nylon collar with a small brass bell, no tag. Call me on 555-0163.';
const LOST_DESCRIPTION = 'Beagle, three years old, brown and white, red collar with no tag. Answers to Biscuit.';
const FOUND_DESCRIPTION = 'Beagle, brown and white, red collar, no tag. Was hiding under my truck.';

const HOUR_MS = 60 * 60 * 1000;
const NOT_FOUND_BODY = '{"error":"not_found"}';

let disasterId = '';
const createdDisasterIds: string[] = [];
// Day 10's rule, checked after every test in this file: see test/helpers/invariant.ts.
checkAfterEveryTest(prisma, createdDisasterIds);

type Pair = {
  suggestionId: string;
  lostId: string;
  foundId: string;
  lostToken: string;
  foundToken: string;
};

// One lost report, one found report and a PENDING suggestion between them, written straight to the
// database (the matcher has its own tests). Tokens come from the one generator, at run time.
async function makePair(): Promise<Pair> {
  const lostToken = newReturnToken();
  const foundToken = newReturnToken();
  const lost = await prisma.lostReport.create({
    data: {
      disaster: { connect: { id: disasterId } },
      kind: 'DOG',
      description: LOST_DESCRIPTION,
      lastSeenAt: new Date(Date.now() - 6 * HOUR_MS),
      lastSeenPlace: 'Front porch on Alder Street, near the canal (invented)',
      returnToken: lostToken,
      contact: { create: { name: OWNER_NAME, phone: OWNER_PHONE } }
    }
  });
  const found = await prisma.foundReport.create({
    data: {
      disaster: { connect: { id: disasterId } },
      kind: 'DOG',
      description: FOUND_DESCRIPTION,
      foundAt: new Date(Date.now() - 2 * HOUR_MS),
      foundPlace: 'Alder Street by the canal bridge (invented)',
      holderKind: 'FINDER',
      returnToken: foundToken,
      contact: { create: { name: FINDER_NAME, phone: FINDER_PHONE } }
    }
  });
  const s = await prisma.matchSuggestion.create({
    data: { lostReportId: lost.id, foundReportId: found.id, score: 0.8, reasons: ['Both reports are about a dog.'] }
  });
  return { suggestionId: s.id, lostId: lost.id, foundId: found.id, lostToken, foundToken };
}

function postDecision(suggestionId: string, body: object) {
  return app.inject({ method: 'POST', url: `/match-suggestions/${suggestionId}/decisions`, payload: body });
}

function ask(suggestionId: string, askSide: 'OWNER' | 'HOLDER', question = 'COLLAR', extra: object = {}) {
  return postDecision(suggestionId, { outcome: 'NEEDS_INFO', coordinator: COORDINATOR, askSide, question, ...extra });
}

type Side = 'lost' | 'found';
const page = (side: Side, token: string, on = app) =>
  on.inject({ method: 'GET', url: `/${side}-reports/by-token/${token}` });
const answer = (side: Side, token: string, requestId: string, payload: unknown = { answer: ANSWER }, on = app) =>
  on.inject({
    method: 'POST',
    url: `/${side}-reports/by-token/${token}/info-requests/${requestId}/answer`,
    payload: payload as object
  });

async function rowCounts(suggestionId: string) {
  return {
    decisions: await prisma.decision.count({ where: { suggestionId } }),
    infoRequests: await prisma.infoRequest.count({ where: { suggestionId } }),
    audit: await prisma.auditEntry.count({ where: { subjectType: 'MatchSuggestion', subjectId: suggestionId } })
  };
}

function issuePaths(body: string) {
  return (JSON.parse(body).issues as { path: string }[]).map((i) => i.path).sort();
}

function assertOpensNothing(res: { statusCode: number; body: string; headers: Record<string, unknown> }, label: string) {
  assert.equal(res.statusCode, 404, `${label}: ${res.body}`);
  assert.equal(res.body, NOT_FOUND_BODY, label);
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8', label);
  assert.equal(res.headers['cache-control'], 'no-store', label);
}

/** What a person's page must never hold once a question has been asked of either side. */
function assertPageKeepsItsSide(body: string, pair: Pair, extra: string[] = []) {
  const decisionIds = extra;
  for (const s of [
    ANSWER, '555-0163', NOTE, COORDINATOR, pair.suggestionId, pair.lostToken, pair.foundToken, ...decisionIds,
    'suggestion', 'decision', 'coordinator', 'note', '"answer"', 'MARKINGS', 'COLLAR', 'DESCRIPTION', 'WHEN_WHERE',
    'OWNER', 'HOLDER', 'side'
  ]) {
    assert.ok(!body.includes(s), `page must not contain ${s}: ${body}`);
  }
}

before(async () => {
  const d = await prisma.disaster.create({
    data: { name: `Test Storm Info Requests ${Date.now()}`, region: 'Test region (invented)', startedAt: new Date() }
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
  // Foreign keys: info requests and introductions point at decisions and suggestions.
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
  await countingApp.close();
  await prisma.$disconnect();
  await countingPrisma.$disconnect();
});

describe('GET /info-request-questions', () => {
  test('lists the four set questions with label and both sentences', async () => {
    const res = await app.inject({ method: 'GET', url: '/info-request-questions' });
    assert.equal(res.statusCode, 200);
    const { questions } = res.json();
    assert.deepEqual(questions.map((q: { key: string }) => q.key), ['MARKINGS', 'COLLAR', 'DESCRIPTION', 'WHEN_WHERE']);
    for (const q of questions) assert.deepEqual(Object.keys(q).sort(), ['holderReads', 'key', 'label', 'ownerReads']);
    const collar = questions.find((q: { key: string }) => q.key === 'COLLAR');
    assert.equal(collar.label, 'Collar or tag');
    assert.equal(collar.ownerReads, 'Was your pet wearing a collar, a tag or a harness? Describe it.');
    assert.equal(collar.holderReads, 'Is the animal wearing a collar, a tag or a harness? Describe it.');
  });
});

describe('asking for more', () => {
  test('an ask without a side or a question is refused and writes nothing', async () => {
    const pair = await makePair();
    for (const [body, paths] of [
      [{}, ['askSide', 'question']],
      [{ askSide: 'OWNER' }, ['question']],
      [{ question: 'COLLAR' }, ['askSide']],
      [{ askSide: 'BOTH', question: 'COLLAR' }, ['askSide']],
      [{ askSide: 'OWNER', question: 'WHAT_IS_HIS_NAME' }, ['question']]
    ] as const) {
      const res = await postDecision(pair.suggestionId, { outcome: 'NEEDS_INFO', coordinator: COORDINATOR, note: NOTE, ...body });
      assert.equal(res.statusCode, 400, res.body);
      assert.equal(res.json().error, 'invalid_decision');
      assert.deepEqual(issuePaths(res.body), [...paths], res.body);
    }
    assert.deepEqual(await rowCounts(pair.suggestionId), { decisions: 0, infoRequests: 0, audit: 0 });
    assert.equal((await prisma.matchSuggestion.findUniqueOrThrow({ where: { id: pair.suggestionId } })).status, 'PENDING');
  });

  test('an approval or a rejection carrying a side or a question is refused', async () => {
    const pair = await makePair();
    for (const outcome of ['APPROVED', 'REJECTED']) {
      for (const extra of [{ askSide: 'OWNER' }, { question: 'COLLAR' }, { askSide: 'HOLDER', question: 'MARKINGS' }]) {
        const res = await postDecision(pair.suggestionId, { outcome, coordinator: COORDINATOR, note: 'Same dog.', ...extra });
        assert.equal(res.statusCode, 400, res.body);
        assert.ok(issuePaths(res.body).includes('askSide'), res.body);
      }
    }
    assert.deepEqual(await rowCounts(pair.suggestionId), { decisions: 0, infoRequests: 0, audit: 0 });
  });

  test('an ask writes the decision, the request and two audit entries together; the note is optional', async () => {
    const pair = await makePair();
    const res = await ask(pair.suggestionId, 'HOLDER', 'COLLAR');
    assert.equal(res.statusCode, 201, res.body);
    const json = res.json();
    assert.deepEqual(Object.keys(json).sort(), ['decision', 'infoRequest', 'introduction', 'suggestion']);
    assert.equal(json.decision.outcome, 'NEEDS_INFO');
    assert.equal(json.decision.note, null);
    assert.equal(json.introduction, null);
    assert.deepEqual(json.suggestion, { id: pair.suggestionId, status: 'NEEDS_INFO' });
    assert.deepEqual(Object.keys(json.infoRequest).sort(), ['id', 'question', 'side']);
    assert.equal(json.infoRequest.side, 'HOLDER');
    assert.equal(json.infoRequest.question, 'COLLAR');

    const stored = await prisma.infoRequest.findUniqueOrThrow({ where: { id: json.infoRequest.id } });
    assert.equal(stored.decisionId, json.decision.id);
    assert.equal(stored.suggestionId, pair.suggestionId);
    assert.equal(stored.answer, null);
    assert.equal(stored.answeredAt, null);

    const audit = await prisma.auditEntry.findMany({
      where: { subjectType: 'MatchSuggestion', subjectId: pair.suggestionId },
      orderBy: [{ at: 'asc' }, { id: 'asc' }]
    });
    assert.deepEqual(audit.map((a) => a.action), ['decision.recorded', 'info_request.created']);
    assert.deepEqual(audit.map((a) => a.actor), [COORDINATOR, COORDINATOR]);
    assert.deepEqual(audit[1].detail, { infoRequestId: stored.id, decisionId: json.decision.id, side: 'HOLDER' });
  });

  test('the database refuses a request without its decision, or an answer without its time', async () => {
    const pair = await makePair();
    await assert.rejects(
      // @ts-expect-error decisionId is required: a request cannot exist without the decision that made it.
      prisma.infoRequest.create({ data: { suggestionId: pair.suggestionId, side: 'OWNER', question: 'COLLAR' } }),
      /decision/
    );
    const created = (await ask(pair.suggestionId, 'OWNER')).json();
    await assert.rejects(
      prisma.infoRequest.update({ where: { id: created.infoRequest.id }, data: { answer: 'Half an answer.' } }),
      /InfoRequest_answered_check/
    );
  });

  test('a second ask to a side with an open request is refused and writes nothing; the other side can be asked', async () => {
    const pair = await makePair();
    assert.equal((await ask(pair.suggestionId, 'OWNER', 'MARKINGS')).statusCode, 201);
    const before = await rowCounts(pair.suggestionId);

    const again = await ask(pair.suggestionId, 'OWNER', 'COLLAR', { note: NOTE });
    assert.equal(again.statusCode, 409, again.body);
    assert.deepEqual(again.json(), { error: 'request_open' });
    assert.deepEqual(await rowCounts(pair.suggestionId), before);

    const other = await ask(pair.suggestionId, 'HOLDER', 'COLLAR');
    assert.equal(other.statusCode, 201, other.body);

    // Once the owner has answered, she can be asked again.
    const open = await prisma.infoRequest.findFirstOrThrow({ where: { suggestionId: pair.suggestionId, side: 'OWNER' } });
    assert.equal((await answer('lost', pair.lostToken, open.id)).statusCode, 200);
    assert.equal((await ask(pair.suggestionId, 'OWNER', 'WHEN_WHERE')).statusCode, 201);
    assert.equal(await prisma.infoRequest.count({ where: { suggestionId: pair.suggestionId } }), 3);
  });

  test('two asks to the same side at the same moment: one request is written', async () => {
    const pair = await makePair();
    const results = await Promise.all([
      decide(prisma, { suggestionId: pair.suggestionId, outcome: 'NEEDS_INFO', coordinator: COORDINATOR, askSide: 'OWNER', question: 'COLLAR' }),
      decide(prisma, { suggestionId: pair.suggestionId, outcome: 'NEEDS_INFO', coordinator: 'Jordan', askSide: 'OWNER', question: 'MARKINGS' })
    ]);
    assert.deepEqual(results.map((r) => r.kind).sort(), ['decided', 'request_open']);
    assert.deepEqual(await rowCounts(pair.suggestionId), { decisions: 1, infoRequests: 1, audit: 2 });
  });
});

describe('the return-link pages', () => {
  for (const [askSide, asked, other, sentence] of [
    ['OWNER', 'lost', 'found', 'Was your pet wearing a collar, a tag or a harness? Describe it.'],
    ['HOLDER', 'found', 'lost', 'Is the animal wearing a collar, a tag or a harness? Describe it.']
  ] as const) {
    test(`asking the ${askSide.toLowerCase()}: their page shows the question in their wording, the other page shows nothing`, async () => {
      const pair = await makePair();
      const asked0 = await page(asked, asked === 'lost' ? pair.lostToken : pair.foundToken);
      const otherBefore = await page(other, other === 'lost' ? pair.lostToken : pair.foundToken);
      assert.deepEqual(asked0.json().infoRequests, []);

      const res = await ask(pair.suggestionId, askSide, 'COLLAR', { note: NOTE });
      assert.equal(res.statusCode, 201, res.body);
      const { decision, infoRequest } = res.json();

      const askedPage = await page(asked, asked === 'lost' ? pair.lostToken : pair.foundToken);
      assert.equal(askedPage.statusCode, 200);
      assert.equal(askedPage.headers['cache-control'], 'no-store');
      const list = askedPage.json().infoRequests;
      assert.equal(list.length, 1);
      assert.deepEqual(Object.keys(list[0]).sort(), ['answeredAt', 'askedAt', 'id', 'question']);
      assert.equal(list[0].id, infoRequest.id);
      assert.equal(list[0].question, sentence);
      assert.equal(list[0].answeredAt, null);
      assertPageKeepsItsSide(askedPage.body, pair, [decision.id]);

      // The other side's page is exactly what it was before the ask.
      const otherPage = await page(other, other === 'lost' ? pair.lostToken : pair.foundToken);
      assert.equal(otherPage.body, otherBefore.body);
      assert.deepEqual(otherPage.json().infoRequests, []);
    });
  }

  test("after answering, the page says when and never shows the answer, a suggestion, a decision, the coordinator or the note", async () => {
    const pair = await makePair();
    const { decision, infoRequest } = (await ask(pair.suggestionId, 'OWNER', 'MARKINGS', { note: NOTE })).json();
    const res = await answer('lost', pair.lostToken, infoRequest.id);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.deepEqual(Object.keys(res.json()).sort(), ['answeredAt', 'id']);
    assert.equal(res.json().id, infoRequest.id);
    assertPageKeepsItsSide(res.body, pair, [decision.id]);

    const after = await page('lost', pair.lostToken);
    const [listed] = after.json().infoRequests;
    assert.equal(listed.answeredAt, res.json().answeredAt);
    assertPageKeepsItsSide(after.body, pair, [decision.id]);
    // Still nothing on the holder's page.
    assert.deepEqual((await page('found', pair.foundToken)).json().infoRequests, []);
  });

  test('an unanswered question leaves the page once the suggestion is decided; an answered one stays', async () => {
    const pair = await makePair();
    const owner = (await ask(pair.suggestionId, 'OWNER', 'MARKINGS')).json().infoRequest;
    const holder = (await ask(pair.suggestionId, 'HOLDER', 'DESCRIPTION')).json().infoRequest;
    assert.equal((await answer('found', pair.foundToken, holder.id)).statusCode, 200);
    assert.equal((await postDecision(pair.suggestionId, { outcome: 'REJECTED', coordinator: COORDINATOR, note: 'Different dog.' })).statusCode, 201);

    assert.deepEqual((await page('lost', pair.lostToken)).json().infoRequests, []);
    const holderList = (await page('found', pair.foundToken)).json().infoRequests;
    assert.deepEqual(holderList.map((r: { id: string }) => r.id), [holder.id]);
    assert.ok(holderList[0].answeredAt);
    assert.ok(owner.id);
  });
});

describe('POST …/by-token/:token/info-requests/:id/answer', () => {
  test('an answer is stored, shows in the queue, and the status stays NEEDS_INFO', async () => {
    const pair = await makePair();
    const { infoRequest } = (await ask(pair.suggestionId, 'HOLDER', 'COLLAR')).json();
    const res = await answer('found', pair.foundToken, infoRequest.id, { answer: `  ${ANSWER}  ` });
    assert.equal(res.statusCode, 200, res.body);

    const stored = await prisma.infoRequest.findUniqueOrThrow({ where: { id: infoRequest.id } });
    assert.equal(stored.answer, ANSWER);
    assert.equal(stored.answeredAt?.toISOString(), res.json().answeredAt);

    const detail = (await app.inject({ method: 'GET', url: `/match-suggestions/${pair.suggestionId}` })).json().suggestion;
    assert.equal(detail.status, 'NEEDS_INFO');
    assert.equal(detail.infoRequests.length, 1);
    assert.deepEqual(Object.keys(detail.infoRequests[0]).sort(), ['answer', 'answeredAt', 'createdAt', 'id', 'question', 'side']);
    assert.equal(detail.infoRequests[0].answer, ANSWER);
    assert.equal(detail.infoRequests[0].side, 'HOLDER');
    assert.equal(detail.infoRequests[0].question, 'COLLAR');
    assert.deepEqual(detail.audit.map((a: { action: string }) => a.action), [
      'decision.recorded', 'info_request.created', 'info_request.answered'
    ]);
    assert.equal(detail.audit[2].actor, 'holder');
    assert.deepEqual(detail.audit[2].detail, { infoRequestId: infoRequest.id, side: 'HOLDER' });

    const list = await app.inject({ method: 'GET', url: `/match-suggestions?disasterId=${disasterId}&status=NEEDS_INFO` });
    const listed = list.json().suggestions.find((s: { id: string }) => s.id === pair.suggestionId);
    assert.equal(listed.infoRequests[0].answer, ANSWER);
    // The queue never holds contact details: the answer is the person's text, nothing joined.
    for (const s of ['contactId', '"contact"', FINDER_NAME, OWNER_NAME]) assert.ok(!list.body.includes(s), s);
  });

  test('a second answer is refused and the first is kept', async () => {
    const pair = await makePair();
    const { infoRequest } = (await ask(pair.suggestionId, 'OWNER', 'COLLAR')).json();
    const first = await answer('lost', pair.lostToken, infoRequest.id);
    assert.equal(first.statusCode, 200);
    const second = await answer('lost', pair.lostToken, infoRequest.id, { answer: 'A different answer.' });
    assert.equal(second.statusCode, 409, second.body);
    assert.deepEqual(second.json(), { error: 'already_answered' });
    assert.equal(second.headers['cache-control'], 'no-store');
    const stored = await prisma.infoRequest.findUniqueOrThrow({ where: { id: infoRequest.id } });
    assert.equal(stored.answer, ANSWER);
    assert.equal(stored.answeredAt?.toISOString(), first.json().answeredAt);
    assert.equal(
      await prisma.auditEntry.count({ where: { subjectId: pair.suggestionId, action: 'info_request.answered' } }),
      1
    );
  });

  test('two answers at the same moment store one', async () => {
    const pair = await makePair();
    const { infoRequest } = (await ask(pair.suggestionId, 'OWNER', 'COLLAR')).json();
    const [a, b] = await Promise.all([
      answer('lost', pair.lostToken, infoRequest.id, { answer: 'First answer (invented).' }),
      answer('lost', pair.lostToken, infoRequest.id, { answer: 'Second answer (invented).' })
    ]);
    assert.deepEqual([a.statusCode, b.statusCode].sort(), [200, 409], `${a.body} ${b.body}`);
    const winner = a.statusCode === 200 ? a : b;
    const loser = a.statusCode === 200 ? b : a;
    assert.deepEqual(loser.json(), { error: 'already_answered' });
    const stored = await prisma.infoRequest.findUniqueOrThrow({ where: { id: infoRequest.id } });
    assert.equal(stored.answeredAt?.toISOString(), winner.json().answeredAt);
    assert.equal(
      await prisma.auditEntry.count({ where: { subjectId: pair.suggestionId, action: 'info_request.answered' } }),
      1
    );
  });

  test("the other side's link, another report's link, a malformed link or an unknown request get the identical 404", async () => {
    const pair = await makePair();
    const elsewhere = await makePair();
    const { infoRequest } = (await ask(pair.suggestionId, 'OWNER', 'COLLAR')).json();
    const cases: [string, Side, string, string][] = [
      ['the holder of the same suggestion', 'found', pair.foundToken, infoRequest.id],
      ['a lost token on the found route', 'found', pair.lostToken, infoRequest.id],
      ['a found token on the lost route', 'lost', pair.foundToken, infoRequest.id],
      ["another owner's link", 'lost', elsewhere.lostToken, infoRequest.id],
      ['an unknown token', 'lost', newReturnToken(), infoRequest.id],
      ['a malformed token', 'lost', 'abc', infoRequest.id],
      ['a token one character short', 'lost', pair.lostToken.slice(1), infoRequest.id],
      ['an unknown request', 'lost', pair.lostToken, 'no-such-request'],
      ['a suggestion id instead', 'lost', pair.lostToken, pair.suggestionId]
    ];
    for (const [label, side, token, id] of cases) assertOpensNothing(await answer(side, token, id), label);
    // Paths the router cannot match get it from the not-found handler.
    for (const url of [
      `/lost-reports/by-token/${pair.lostToken}/info-requests/answer`,
      `/lost-reports/by-token/${pair.lostToken}/info-requests/${infoRequest.id}/answer/again`,
      `/found-reports/by-token/${pair.foundToken}/info-requests/${'x'.repeat(300)}/answer`
    ]) {
      assertOpensNothing(await app.inject({ method: 'POST', url, payload: { answer: ANSWER } }), url);
    }
    const stored = await prisma.infoRequest.findUniqueOrThrow({ where: { id: infoRequest.id } });
    assert.equal(stored.answeredAt, null);
  });

  test('the order of checks: token shape, then body, then database', async () => {
    const pair = await makePair();
    const { infoRequest } = (await ask(pair.suggestionId, 'OWNER', 'COLLAR')).json();

    // A malformed token is refused before the body is read, and before the database is asked.
    assertOpensNothing(
      await app.inject({
        method: 'POST',
        url: `/lost-reports/by-token/abc/info-requests/${infoRequest.id}/answer`,
        headers: { 'content-type': 'application/json' },
        payload: '{ not json'
      }),
      'malformed token, broken body'
    );
    queriesSent = 0;
    assertOpensNothing(await answer('lost', 'abc', infoRequest.id, { answer: ANSWER }, countingApp), 'counted');
    assert.equal(queriesSent, 0);

    // A bad body on a well-formed link is 400, whether or not the link opens anything.
    for (const token of [pair.lostToken, newReturnToken()]) {
      for (const body of [{}, { answer: '' }, { answer: '    ' }, { answer: 'x'.repeat(1001) }, { answer: 42 }]) {
        const res = await answer('lost', token, infoRequest.id, body);
        assert.equal(res.statusCode, 400, res.body);
        assert.equal(res.json().error, 'invalid_answer');
        assert.deepEqual(issuePaths(res.body), ['answer']);
        assert.equal(res.headers['cache-control'], 'no-store');
      }
    }
    assert.equal((await answer('lost', pair.lostToken, infoRequest.id, { answer: 'x'.repeat(1000) })).statusCode, 200);
  });

  test('an answer after the suggestion was decided is refused', async () => {
    const pair = await makePair();
    const { infoRequest } = (await ask(pair.suggestionId, 'HOLDER', 'COLLAR')).json();
    assert.equal((await postDecision(pair.suggestionId, { outcome: 'APPROVED', coordinator: COORDINATOR })).statusCode, 201);
    const res = await answer('found', pair.foundToken, infoRequest.id);
    assert.equal(res.statusCode, 409, res.body);
    assert.deepEqual(res.json(), { error: 'no_longer_needed' });
    assert.equal((await prisma.infoRequest.findUniqueOrThrow({ where: { id: infoRequest.id } })).answeredAt, null);
  });

  test('an answer after the owner closed her report is refused', async () => {
    const pair = await makePair();
    const { infoRequest } = (await ask(pair.suggestionId, 'OWNER', 'COLLAR')).json();
    const closed = await app.inject({
      method: 'POST',
      url: `/lost-reports/by-token/${pair.lostToken}/close`,
      payload: { outcome: 'STOPPED_LOOKING' }
    });
    assert.equal(closed.statusCode, 200, closed.body);
    const res = await answer('lost', pair.lostToken, infoRequest.id);
    assert.equal(res.statusCode, 409, res.body);
    assert.deepEqual(res.json(), { error: 'no_longer_needed' });
    assert.deepEqual((await page('lost', pair.lostToken)).json().infoRequests, []);
  });
});

describe('what the audit trail and the logs hold', () => {
  test('audit details hold ids and the side, never a question, an answer or a note', async () => {
    const pair = await makePair();
    const { infoRequest } = (await ask(pair.suggestionId, 'OWNER', 'MARKINGS', { note: NOTE })).json();
    await answer('lost', pair.lostToken, infoRequest.id);
    const audit = await prisma.auditEntry.findMany({ where: { subjectType: 'MatchSuggestion', subjectId: pair.suggestionId } });
    assert.equal(audit.length, 3);
    const texts = [ANSWER, NOTE, '555-0163', ...SET_QUESTIONS.flatMap((q) => [q.ownerReads, q.holderReads, q.label])];
    for (const a of audit) {
      const detail = JSON.stringify(a.detail);
      for (const t of texts) assert.ok(!detail.includes(t), `audit detail must not contain "${t}": ${detail}`);
      assert.ok(!detail.includes('MARKINGS'), detail);
    }
  });

  test('no log line of the new routes holds a token, and no body is logged', async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, done) {
        lines.push(chunk.toString());
        done();
      }
    });
    const logged = await buildApp({ prisma, logger: { stream } });
    const pair = await makePair();
    const { infoRequest } = (await ask(pair.suggestionId, 'OWNER', 'COLLAR')).json();
    const post = (url: string, payload: object = { answer: ANSWER }) => logged.inject({ method: 'POST', url, payload });

    await logged.inject({ method: 'GET', url: `/lost-reports/by-token/${pair.lostToken}` });
    await post(`/lost-reports/by-token/${pair.lostToken}/info-requests/${infoRequest.id}/answer`, { answer: '' });
    await post(`/lost-reports/by-token/${pair.lostToken}/info-requests/${infoRequest.id}/answer`);
    await post(`/lost-reports/by-token/${pair.lostToken}/info-requests/${infoRequest.id}/answer`);
    await post(`/found-reports/by-token/${pair.foundToken}/info-requests/${infoRequest.id}/answer`);
    await post(`/found-reports/by-token/${pair.lostToken}/info-requests/no-such-request/answer`);
    await post(`/lost-reports/by-token/${pair.lostToken}/info-requests/${infoRequest.id}/answer/extra`);
    await logged.close();

    const output = lines.join('');
    assert.ok(lines.length >= 12, `expected request and response lines, got ${lines.length}`);
    assert.ok(output.includes('/lost-reports/by-token/[redacted]/info-requests/'), output);
    for (const t of [pair.lostToken, pair.foundToken]) assert.ok(!output.includes(t), 'a token is in the log');
    assert.ok(!output.includes(ANSWER), 'an answer is in the log');
  });
});

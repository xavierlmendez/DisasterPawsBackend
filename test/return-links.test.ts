// Day 8: a return link is the key to a report. A token opens its own report and nothing else; a
// link that opens nothing gets one answer, whatever the cause; tokens never reach the logs.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { Writable } from 'node:stream';
import { PrismaClient } from '@prisma/client';
import { buildApp } from '../src/app.js';
import { checkAfterEveryTest } from './helpers/invariant.js';
import { decide } from '../src/decisions/decide.js';
import { isReturnTokenShape, newReturnToken, RETURN_TOKEN_PATTERN } from '../src/reports/return-token.js';

// These tests write to a real database. Refuse to run against anything but a test one.
if (!process.env.DATABASE_URL?.match(/_test(\?|$)/)) {
  throw new Error('DATABASE_URL must point at a *_test database. Run the tests with: npm test');
}

const prisma = new PrismaClient();
const app = await buildApp({ prisma, logger: false });

// A second client that counts every query it sends, for "refused before the database is asked".
// It is a real client against the real database: nothing is mocked.
const countingPrisma = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
let queriesSent = 0;
countingPrisma.$on('query', () => {
  queriesSent += 1;
});
const countingApp = await buildApp({ prisma: countingPrisma, logger: false });

// Invented contact details only.
const OWNER_PHONE = '555-0163';
const OWNER_EMAIL = 'owner.maya@example.com';
const OWNER_NAME = 'Maya';
const FINDER_PHONE = '555-0157';
const FINDER_EMAIL = 'finder.derik@example.com';
const FINDER_NAME = 'Derik';
const SHELTER_PHONE = '555-0148';
const SHELTER_EMAIL = 'rosa.intake@example.com';
const SHELTER_CONTACT_NAME = 'Rosa';
const SHELTER_NAME = 'Marlow County Animal Shelter (invented)';

const LOST_DESCRIPTION = 'Beagle, three years old, brown and white, red collar with no tag. Answers to Biscuit.';
const LOST_PLACE = 'Front porch on Alder Street, near the canal (invented)';
const FOUND_DESCRIPTION = 'Beagle, brown and white, red collar, no tag. Was hiding under my truck.';
const FOUND_PLACE = 'Alder Street by the canal bridge (invented)';

const HOUR_MS = 60 * 60 * 1000;
const NOT_FOUND_BODY = '{"error":"not_found"}';

let disasterId = '';
const createdDisasterIds: string[] = [];
// Day 10's rule, checked after every test in this file: see test/helpers/invariant.ts.
checkAfterEveryTest(prisma, createdDisasterIds);

function postLost(overrides: Record<string, unknown> = {}) {
  return app.inject({
    method: 'POST',
    url: '/lost-reports',
    payload: {
      disasterId,
      kind: 'DOG',
      description: LOST_DESCRIPTION,
      lastSeenPlace: LOST_PLACE,
      lastSeenAt: new Date(Date.now() - 6 * HOUR_MS).toISOString(),
      contact: { name: OWNER_NAME, phone: OWNER_PHONE, email: OWNER_EMAIL },
      ...overrides
    }
  });
}

function postFound(overrides: Record<string, unknown> = {}) {
  return app.inject({
    method: 'POST',
    url: '/found-reports',
    payload: {
      disasterId,
      kind: 'DOG',
      description: FOUND_DESCRIPTION,
      foundPlace: FOUND_PLACE,
      foundAt: new Date(Date.now() - 2 * HOUR_MS).toISOString(),
      holderKind: 'FINDER',
      contact: { name: FINDER_NAME, phone: FINDER_PHONE, email: FINDER_EMAIL },
      ...overrides
    }
  });
}

function postBatch(rows: number) {
  return app.inject({
    method: 'POST',
    url: '/found-reports/batch',
    payload: {
      disasterId,
      shelterName: SHELTER_NAME,
      contact: { name: SHELTER_CONTACT_NAME, phone: SHELTER_PHONE, email: SHELTER_EMAIL },
      reports: Array.from({ length: rows }, (_, i) => ({
        kind: 'CAT',
        description: `Grey tabby number ${i + 1}, short hair, white paws.`,
        foundPlace: 'Harbor Road car park (invented)',
        foundAt: new Date(Date.now() - 3 * HOUR_MS).toISOString()
      }))
    }
  });
}

const getLost = (token: string, on = app) => on.inject({ method: 'GET', url: `/lost-reports/by-token/${token}` });
const getFound = (token: string, on = app) => on.inject({ method: 'GET', url: `/found-reports/by-token/${token}` });
const closeLost = (token: string, on = app, payload: object = { outcome: 'HOME' }) =>
  on.inject({ method: 'POST', url: `/lost-reports/by-token/${token}/close`, payload });

/** The three by-token routes, by name. Each takes a token exactly as it goes into the path. */
const BY_TOKEN_ROUTES = {
  'GET /lost-reports/by-token/:token': getLost,
  'GET /found-reports/by-token/:token': getFound,
  'POST /lost-reports/by-token/:token/close': closeLost
};

function assertNoContact(json: string) {
  for (const s of [
    OWNER_PHONE, OWNER_EMAIL, OWNER_NAME, FINDER_PHONE, FINDER_EMAIL, FINDER_NAME,
    SHELTER_PHONE, SHELTER_EMAIL, SHELTER_CONTACT_NAME, 'contactId', '"contact"', 'phone', 'email'
  ]) {
    assert.ok(!json.includes(s), `response must not contain ${s}: ${json}`);
  }
}

/** Rule 1 for the holder: nothing about a suggestion, a lost report, an owner or how. */
function assertNothingAboutTheOtherSide(json: string, lostReportIds: string[] = []) {
  for (const s of [
    'how', 'THROUGH_MATCH', 'ANOTHER_WAY', 'lostReport', 'lastSeen', 'owner', 'suggestion', 'match',
    'introduction', 'decision', 'reunion', 'returnToken', LOST_DESCRIPTION, LOST_PLACE, 'Biscuit',
    ...lostReportIds
  ]) {
    assert.ok(!json.includes(s), `holder's answer must not contain ${s}: ${json}`);
  }
}

/** Asserts the one answer for a link that opens nothing. */
function assertOpensNothing(res: { statusCode: number; body: string; headers: Record<string, unknown> }, label: string) {
  assert.equal(res.statusCode, 404, `${label}: ${res.body}`);
  assert.equal(res.body, NOT_FOUND_BODY, label);
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8', label);
  assert.equal(res.headers['cache-control'], 'no-store', label);
}

before(async () => {
  const d = await prisma.disaster.create({
    data: { name: `Test Storm Return Links ${Date.now()}`, region: 'Test region (invented)', startedAt: new Date() }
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
  await countingApp.close();
  await prisma.$disconnect();
  await countingPrisma.$disconnect();
});

describe('newReturnToken', () => {
  test('makes 32 base64url characters, different every time', () => {
    const tokens = Array.from({ length: 2000 }, () => newReturnToken());
    for (const t of tokens) {
      assert.match(t, RETURN_TOKEN_PATTERN);
      assert.ok(isReturnTokenShape(t));
    }
    assert.equal(new Set(tokens).size, tokens.length);
  });

  test('the shape check refuses anything else', () => {
    const good = newReturnToken();
    for (const bad of [
      '', 'abc', good.slice(1), `${good}A`, `${good.slice(1)}+`, `${good.slice(1)}/`, `${good.slice(1)}=`,
      `${good.slice(1)}.`, `${good.slice(1)} `, `${good.slice(2)}%2F`, 'clxcuidlookingvalue00000001',
      'A'.repeat(500), undefined, null, 42
    ]) {
      assert.equal(isReturnTokenShape(bad), false, String(bad));
    }
  });
});

describe('filing gives a return token', () => {
  test('POST /found-reports returns a token of the right shape, stored with the report', async () => {
    const res = await postFound();
    assert.equal(res.statusCode, 201, res.body);
    assertNoContact(res.body);
    const json = res.json();
    assert.deepEqual(Object.keys(json).sort(), ['createdAt', 'id', 'returnToken', 'status']);
    assert.match(json.returnToken, RETURN_TOKEN_PATTERN);
    const row = await prisma.foundReport.findUniqueOrThrow({ where: { id: json.id } });
    assert.equal(row.returnToken, json.returnToken);
  });

  test('POST /lost-reports returns a token of the right shape', async () => {
    const res = await postLost();
    assert.equal(res.statusCode, 201, res.body);
    assert.match(res.json().returnToken, RETURN_TOKEN_PATTERN);
  });

  test('every batch row comes back with its own token, in the order sent, all different', async () => {
    const res = await postBatch(12);
    assert.equal(res.statusCode, 201, res.body);
    assertNoContact(res.body);
    const { reports } = res.json() as { reports: { row: number; id: string; returnToken: string }[] };
    assert.equal(reports.length, 12);
    reports.forEach((r, i) => {
      assert.equal(r.row, i);
      assert.match(r.returnToken, RETURN_TOKEN_PATTERN);
    });
    assert.equal(new Set(reports.map((r) => r.returnToken)).size, 12);

    const stored = await prisma.foundReport.findMany({
      where: { id: { in: reports.map((r) => r.id) } },
      select: { id: true, returnToken: true, description: true }
    });
    for (const r of reports) {
      const row = stored.find((s) => s.id === r.id);
      assert.equal(row?.returnToken, r.returnToken);
      // In the order sent: row i is the animal described i-th.
      assert.equal(row?.description, `Grey tabby number ${r.row + 1}, short hair, white paws.`);
    }
  });
});

describe('GET /found-reports/by-token/:token', () => {
  test('returns the report as the finder filed it and its status, nothing else', async () => {
    // A lost report for the same dog, suggested and approved, so there is something that could leak.
    const lost = (await postLost()).json();
    const filed = (await postFound()).json();
    const suggestion = await prisma.matchSuggestion.upsert({
      where: { lostReportId_foundReportId: { lostReportId: lost.id, foundReportId: filed.id } },
      update: {},
      create: { lostReportId: lost.id, foundReportId: filed.id, score: 0.9, reasons: ['Both reports are about a dog.'] }
    });
    assert.equal((await decide(prisma, { suggestionId: suggestion.id, outcome: 'APPROVED', coordinator: 'Abby' })).kind, 'decided');

    const res = await getFound(filed.returnToken);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.headers['cache-control'], 'no-store');
    assertNoContact(res.body);
    assertNothingAboutTheOtherSide(res.body, [lost.id]);
    assert.ok(!res.body.includes(filed.returnToken), 'the answer does not repeat the token');

    const json = res.json();
    assert.deepEqual(Object.keys(json).sort(), [
      'closedAt', 'closedReason', 'createdAt', 'description', 'disaster', 'foundAt', 'foundPlace', 'holderKind',
      'id', 'infoRequests', 'kind', 'shelterName', 'status'
    ]);
    assert.deepEqual(json.infoRequests, []);
    assert.deepEqual(Object.keys(json.disaster).sort(), ['id', 'name', 'region']);
    assert.equal(json.id, filed.id);
    assert.equal(json.kind, 'DOG');
    assert.equal(json.description, FOUND_DESCRIPTION);
    assert.equal(json.foundPlace, FOUND_PLACE);
    assert.equal(json.holderKind, 'FINDER');
    assert.equal(json.shelterName, null);
    assert.equal(json.status, 'OPEN');
    assert.equal(json.closedReason, null);
    assert.equal(json.closedAt, null);
  });

  test("a shelter's report shows the shelter name and no contact details", async () => {
    const { reports } = (await postBatch(2)).json();
    const res = await getFound(reports[1].returnToken);
    assert.equal(res.statusCode, 200, res.body);
    assertNoContact(res.body);
    const json = res.json();
    assert.equal(json.id, reports[1].id);
    assert.equal(json.holderKind, 'SHELTER');
    assert.equal(json.shelterName, SHELTER_NAME);
  });

  test("a found report closed through day 7's reunion shows its reason, and still nothing about the owner", async () => {
    const lost = (await postLost({ kind: 'RABBIT', description: 'White rabbit, lop ears. Answers to Biscuit.' })).json();
    const filed = (await postFound({ kind: 'RABBIT', description: 'White lop-eared rabbit in a cardboard box.' })).json();
    const suggestion = await prisma.matchSuggestion.upsert({
      where: { lostReportId_foundReportId: { lostReportId: lost.id, foundReportId: filed.id } },
      update: {},
      create: { lostReportId: lost.id, foundReportId: filed.id, score: 0.9, reasons: ['Both reports are about a rabbit.'] }
    });
    assert.equal((await decide(prisma, { suggestionId: suggestion.id, outcome: 'APPROVED', coordinator: 'Abby' })).kind, 'decided');
    const closed = await closeLost(lost.returnToken);
    assert.equal(closed.statusCode, 200, closed.body);

    const res = await getFound(filed.returnToken);
    assert.equal(res.statusCode, 200, res.body);
    assertNoContact(res.body);
    assertNothingAboutTheOtherSide(res.body, [lost.id]);
    const json = res.json();
    assert.equal(json.status, 'CLOSED');
    assert.equal(json.closedReason, 'REUNITED');
    assert.equal(json.closedAt, closed.json().closedAt);
  });
});

describe('a link that opens nothing', () => {
  // Built once: a real token of each kind, and malformed ones of every sort.
  let lostToken = '';
  let foundToken = '';
  const malformed: [string, string][] = [];

  before(async () => {
    lostToken = (await postLost()).json().returnToken;
    foundToken = (await postFound()).json().returnToken;
    const t = newReturnToken();
    malformed.push(
      ['too short', 'abc'],
      ['one character short', t.slice(1)],
      ['one character long', `${t}A`],
      ['a character outside base64url', encodeURIComponent(`${t.slice(1)}+`)],
      ['padding', encodeURIComponent(`${t.slice(1)}=`)],
      ['a dot', `${t.slice(1)}.`],
      ['an encoded slash', `${t.slice(3)}%2F`],
      ['a cuid, like the old fallback', 'clxcuidlookingvalue00000001'],
      ['too long for the router', 'A'.repeat(500)],
      ['a real token with a space', encodeURIComponent(`${lostToken.slice(1)} `)]
    );
  });

  test('unknown, malformed and other-kind tokens give byte for byte the same 404 on all three routes', async () => {
    const bodies = new Set<string>();
    for (const [route, call] of Object.entries(BY_TOKEN_ROUTES)) {
      const cases: [string, string][] = [['unknown', newReturnToken()], ...malformed];
      cases.push(route.includes('found') ? ['a lost token', lostToken] : ['a found token', foundToken]);
      for (const [label, token] of cases) {
        const res = await call(token);
        assertOpensNothing(res, `${route}, ${label}`);
        bodies.add(res.body);
      }
    }
    assert.deepEqual([...bodies], [NOT_FOUND_BODY]);
  });

  test('a by-token path with no token, or with more after it, gets the same 404', async () => {
    for (const url of [
      '/lost-reports/by-token/', '/found-reports/by-token/', '/lost-reports/by-token', '/found-reports/by-token',
      `/found-reports/by-token/${foundToken}/close`, `/lost-reports/by-token/${lostToken}/close/again`
    ]) {
      for (const method of ['GET', 'POST'] as const) {
        const res = await app.inject({ method, url, ...(method === 'POST' ? { payload: { outcome: 'HOME' } } : {}) });
        assertOpensNothing(res, `${method} ${url}`);
      }
    }
  });

  test('a malformed token on the close route is refused before its body is read', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/lost-reports/by-token/abc/close',
      headers: { 'content-type': 'application/json' },
      payload: '{ not json'
    });
    assertOpensNothing(res, 'malformed token, broken body');
  });

  test('another kind of token changes nothing: a found token cannot close anything', async () => {
    const before = await prisma.foundReport.findUniqueOrThrow({ where: { returnToken: foundToken } });
    assertOpensNothing(await closeLost(foundToken), 'found token on close');
    const after = await prisma.foundReport.findUniqueOrThrow({ where: { returnToken: foundToken } });
    assert.deepEqual(after, before);
  });

  test('a malformed token never reaches the database', async () => {
    // The control: a well-formed unknown token is looked up, so the counter does see queries.
    queriesSent = 0;
    assertOpensNothing(await getFound(newReturnToken(), countingApp), 'control');
    assert.ok(queriesSent > 0, 'the counting client must see the lookup of a well-formed token');

    for (const [route, call] of Object.entries(BY_TOKEN_ROUTES)) {
      for (const [label, token] of malformed) {
        queriesSent = 0;
        assertOpensNothing(await call(token, countingApp), `${route}, ${label}`);
        assert.equal(queriesSent, 0, `${route}, ${label}: no query may be sent`);
      }
    }
  });
});

describe('Cache-Control on by-token answers', () => {
  test('every answer of a by-token route says no-store: 200, 400, 404 and 409', async () => {
    const lost = (await postLost()).json();
    const found = (await postFound()).json();
    const answers = [
      await getLost(lost.returnToken),
      await getFound(found.returnToken),
      await closeLost(lost.returnToken, app, { outcome: 'MAYBE' }),
      await closeLost(lost.returnToken, app, { outcome: 'STOPPED_LOOKING' }),
      await closeLost(lost.returnToken, app, { outcome: 'HOME' }),
      await getLost(newReturnToken())
    ];
    assert.deepEqual(answers.map((a) => a.statusCode), [200, 200, 400, 200, 409, 404]);
    for (const a of answers) assert.equal(a.headers['cache-control'], 'no-store', a.body);
  });

  test('other routes are not changed', async () => {
    const res = await app.inject({ method: 'GET', url: '/disasters' });
    assert.equal(res.headers['cache-control'], undefined);
    const unknown = await app.inject({ method: 'GET', url: '/no-such-route' });
    assert.equal(unknown.statusCode, 404);
    assert.equal(unknown.json().error, 'Not Found');
  });
});

describe('logs', () => {
  test('no log line of a by-token request holds the token', async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, done) {
        lines.push(chunk.toString());
        done();
      }
    });
    const logged = await buildApp({ prisma, logger: { stream } });

    const lost = (await postLost()).json();
    const found = (await postFound()).json();
    const tokens = [lost.returnToken, found.returnToken];
    await logged.inject({ method: 'GET', url: `/lost-reports/by-token/${lost.returnToken}` });
    await logged.inject({ method: 'GET', url: `/found-reports/by-token/${found.returnToken}` });
    await logged.inject({ method: 'GET', url: `/found-reports/by-token/${lost.returnToken}` });
    await logged.inject({ method: 'GET', url: `/lost-reports/by-token/${found.returnToken}` });
    await logged.inject({ method: 'POST', url: `/lost-reports/by-token/${found.returnToken}/close`, payload: { outcome: 'HOME' } });
    await logged.inject({ method: 'POST', url: `/lost-reports/by-token/${lost.returnToken}/close`, payload: { outcome: 'HOME' } });
    await logged.inject({ method: 'GET', url: `/lost-reports/by-token/${lost.returnToken}?again=1` });
    // Paths the router cannot match go through the not-found handler.
    await logged.inject({ method: 'GET', url: `/found-reports/by-token/${found.returnToken}/extra` });
    const long = `${found.returnToken}${'A'.repeat(300)}`;
    await logged.inject({ method: 'GET', url: `/found-reports/by-token/${long}` });
    // A mistyped route, and the web page's own path sent to the API: neither is a by-token route,
    // and neither may log the token or send it back.
    const mistyped = await logged.inject({ method: 'GET', url: `/lost-report/by-token/${lost.returnToken}` });
    const webPath = await logged.inject({ method: 'GET', url: `/report/found/${found.returnToken}` });
    for (const res of [mistyped, webPath]) {
      assert.equal(res.statusCode, 404);
      for (const token of tokens) assert.ok(!res.body.includes(token), 'a 404 answer echoed a token');
    }
    await logged.close();

    const output = lines.join('');
    // The log really was written: a request line for each call, with the token cut out.
    assert.ok(lines.length >= 18, `expected request and response lines, got ${lines.length}`);
    assert.ok(output.includes('/lost-reports/by-token/[redacted]'), output);
    assert.ok(output.includes('/found-reports/by-token/[redacted]'), output);
    for (const t of tokens) assert.ok(!output.includes(t), 'a token is in the log');
    assert.ok(!output.includes('A'.repeat(300)), 'the long token is in the log');
  });
});

describe('no report without a token from the generator', () => {
  test('the schema gives returnToken no default on either report', async () => {
    const schema = await readFile(new URL('../prisma/schema.prisma', import.meta.url), 'utf8');
    const lines = schema.split('\n').filter((l) => /^\s*returnToken\s/.test(l));
    assert.equal(lines.length, 2, 'LostReport and FoundReport each have returnToken');
    for (const l of lines) {
      assert.match(l, /String\s+@unique\s*$/);
      assert.ok(!l.includes('@default'), l);
    }
  });

  test('the client refuses a report without a token', async () => {
    const contact = { create: { phone: '555-0199' } };
    await assert.rejects(
      prisma.lostReport.create({
        // @ts-expect-error returnToken is required: there is no default to fall back on.
        data: {
          disaster: { connect: { id: disasterId } },
          kind: 'DOG',
          description: 'No token (invented)',
          lastSeenAt: new Date(),
          lastSeenPlace: 'Nowhere (invented)',
          contact
        }
      }),
      /returnToken/
    );
    await assert.rejects(
      prisma.foundReport.create({
        // @ts-expect-error returnToken is required: there is no default to fall back on.
        data: {
          disaster: { connect: { id: disasterId } },
          kind: 'DOG',
          description: 'No token (invented)',
          foundAt: new Date(),
          foundPlace: 'Nowhere (invented)',
          holderKind: 'FINDER',
          contact
        }
      }),
      /returnToken/
    );
  });

  test('the database refuses a token that is not of the generator shape', async () => {
    for (const bad of ['clxcuidlookingvalue00000001', 'A'.repeat(31), `${'A'.repeat(31)}+`]) {
      await assert.rejects(
        prisma.foundReport.create({
          data: {
            disaster: { connect: { id: disasterId } },
            kind: 'DOG',
            description: 'Hand-made token (invented)',
            foundAt: new Date(),
            foundPlace: 'Nowhere (invented)',
            holderKind: 'FINDER',
            returnToken: bad,
            contact: { create: { phone: '555-0199' } }
          }
        }),
        /FoundReport_returnToken_shape_check/
      );
      await assert.rejects(
        prisma.lostReport.create({
          data: {
            disaster: { connect: { id: disasterId } },
            kind: 'DOG',
            description: 'Hand-made token (invented)',
            lastSeenAt: new Date(),
            lastSeenPlace: 'Nowhere (invented)',
            returnToken: bad,
            contact: { create: { phone: '555-0199' } }
          }
        }),
        /LostReport_returnToken_shape_check/
      );
    }
    // Each refused create was one transaction with its nested contact, so no contact row is left.
    assert.equal(await prisma.contactDetails.count({ where: { phone: '555-0199' } }), 0);
  });

  test('every report the code creates takes its token from newReturnToken()', async () => {
    // Every source file that could create a report: the app, the seed and the demo scripts.
    const roots = ['../src/', '../prisma/'];
    const files: string[] = [];
    for (const root of roots) {
      const dir = new URL(root, import.meta.url);
      for (const entry of await readdir(dir, { recursive: true })) {
        if (entry.endsWith('.ts')) files.push(new URL(entry, dir).pathname);
      }
    }
    assert.ok(files.some((f) => f.endsWith('/src/routes/found-reports.ts')));

    let creates = 0;
    for (const file of files) {
      const source = await readFile(file, 'utf8');
      // Report rows are only ever made by a plain create, never in bulk, by upsert or nested.
      assert.ok(!/(lostReport|foundReport)\.(createMany|createManyAndReturn|upsert)\(/.test(source), file);
      assert.ok(!/(lostReport|foundReport)\s*:\s*\{\s*(create|connectOrCreate)\b/.test(source), file);
      assert.ok(!/INSERT\s+INTO\s+"?(LostReport|FoundReport)/i.test(source), file);
      if (!file.endsWith('/src/reports/return-token.ts')) {
        // Only the token module draws random bytes. (incidents.ts uses randomUUID for its own
        // in-memory ids, which are not report tokens.)
        assert.ok(!/randomBytes|cuid\(/.test(source), `${file} makes its own random bytes`);
      }
      for (const match of source.matchAll(/(lostReport|foundReport)\.create\(/g)) {
        creates += 1;
        const call = balancedCall(source, (match.index ?? 0) + match[0].length - 1);
        assert.ok(call.includes('returnToken: newReturnToken()'), `${file}: ${call.slice(0, 200)}`);
      }
    }
    // The lost route, the found route and the batch.
    assert.ok(creates >= 3, `found ${creates} creates`);
  });
});

/** The text of a call from its opening parenthesis to the matching closing one. */
function balancedCall(source: string, open: number) {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '(') depth += 1;
    if (source[i] === ')') depth -= 1;
    if (depth === 0) return source.slice(open, i + 1);
  }
  return source.slice(open);
}

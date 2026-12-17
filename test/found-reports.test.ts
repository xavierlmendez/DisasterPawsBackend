import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';
import { buildApp } from '../src/app.js';
import { checkAfterEveryTest } from './helpers/invariant.js';
import { suggestForFoundReport, suggestForLostReport } from '../src/matcher/run.js';

// These tests write to a real database. Refuse to run against anything but a test one.
if (!process.env.DATABASE_URL?.match(/_test(\?|$)/)) {
  throw new Error('DATABASE_URL must point at a *_test database. Run the tests with: npm test');
}

const prisma = new PrismaClient();
const app = await buildApp({ prisma, logger: false });

// Invented contact details only.
const FINDER_PHONE = '555-0157';
const FINDER_EMAIL = 'finder.test@example.com';
const FINDER_NAME = 'Derik';
const OWNER_PHONE = '555-0163';
const OWNER_EMAIL = 'owner.maya@example.com';
const OWNER_NAME = 'Maya';

const HOUR_MS = 60 * 60 * 1000;

// Validation tests file reports here; the matching tests use their own disaster so the two
// never see each other's reports.
let formDisasterId = '';
let matchDisasterId = '';
let endedDisasterId = '';
const createdDisasterIds: string[] = [];
// Day 10's rule, checked after every test in this file: see test/helpers/invariant.ts.
checkAfterEveryTest(prisma, createdDisasterIds);

function validFound(overrides: Record<string, unknown> = {}) {
  return {
    disasterId: formDisasterId,
    kind: 'DOG',
    description: '  Beagle, brown and white, red collar, no tag. Was hiding under my truck.  ',
    foundPlace: 'Alder Street by the canal bridge (invented)',
    foundAt: new Date(Date.now() - 1 * HOUR_MS).toISOString(),
    foundLat: 29.95,
    foundLng: -90.07,
    holderKind: 'FINDER',
    contact: { name: FINDER_NAME, phone: FINDER_PHONE, email: FINDER_EMAIL },
    ...overrides
  };
}

function mayaLost(disasterId: string) {
  return {
    disasterId,
    kind: 'DOG',
    description: 'Beagle, three years old, brown and white, red collar with no tag. Answers to Biscuit.',
    lastSeenPlace: 'Front porch on Alder Street, near the canal (invented)',
    lastSeenAt: new Date(Date.now() - 6 * HOUR_MS).toISOString(),
    contact: { name: OWNER_NAME, phone: OWNER_PHONE, email: OWNER_EMAIL }
  };
}

function postFound(body: unknown) {
  return app.inject({ method: 'POST', url: '/found-reports', payload: body as object });
}

function postLost(body: unknown) {
  return app.inject({ method: 'POST', url: '/lost-reports', payload: body as object });
}

function assertNoContact(json: string) {
  for (const s of [
    FINDER_PHONE, FINDER_EMAIL, FINDER_NAME, OWNER_PHONE, OWNER_EMAIL, OWNER_NAME,
    'contactId', '"contact"', 'phone', 'email'
  ]) {
    assert.ok(!json.includes(s), `response must not contain ${s}: ${json}`);
  }
}

function suggestionsIn(disasterId: string) {
  return prisma.matchSuggestion.findMany({ where: { lostReport: { disasterId } } });
}

before(async () => {
  const stamp = Date.now();
  const region = 'Test region (invented)';
  const form = await prisma.disaster.create({
    data: { name: `Test Flood Forms ${stamp}`, region, startedAt: new Date() }
  });
  const match = await prisma.disaster.create({
    data: { name: `Test Flood Matching ${stamp}`, region, startedAt: new Date() }
  });
  const ended = await prisma.disaster.create({
    data: {
      name: `Test Flood Ended ${stamp}`,
      region,
      startedAt: new Date('2026-01-01T00:00:00Z'),
      endedAt: new Date('2026-01-10T00:00:00Z')
    }
  });
  formDisasterId = form.id;
  matchDisasterId = match.id;
  endedDisasterId = ended.id;
  createdDisasterIds.push(form.id, match.id, ended.id);
});

after(async () => {
  const inMine = { disasterId: { in: createdDisasterIds } };
  // Suggestions point at reports, so they go first; contact details go after the reports.
  await prisma.matchSuggestion.deleteMany({
    where: { OR: [{ lostReport: inMine }, { foundReport: inMine }] }
  });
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

describe('POST /found-reports', () => {
  test('a valid report is stored with its contact details apart and returns 201', async () => {
    const body = validFound({ shelterName: 'Ignored for a finder' });
    const res = await postFound(body);
    assert.equal(res.statusCode, 201);
    assertNoContact(res.body);

    const json = res.json();
    assert.deepEqual(Object.keys(json).sort(), ['createdAt', 'id', 'returnToken', 'status']);
    assert.equal(json.status, 'OPEN');

    const row = await prisma.foundReport.findUniqueOrThrow({
      where: { id: json.id },
      include: { contact: true }
    });
    assert.equal(row.disasterId, formDisasterId);
    assert.equal(row.kind, 'DOG');
    assert.equal(row.description, 'Beagle, brown and white, red collar, no tag. Was hiding under my truck.');
    assert.equal(row.foundPlace, body.foundPlace);
    assert.equal(row.foundAt.toISOString(), body.foundAt);
    assert.equal(row.foundLat, 29.95);
    assert.equal(row.foundLng, -90.07);
    assert.equal(row.holderKind, 'FINDER');
    assert.equal(row.shelterName, null);
    assert.equal(row.contact.name, FINDER_NAME);
    assert.equal(row.contact.phone, FINDER_PHONE);
    assert.equal(row.contact.email, FINDER_EMAIL);
  });

  test('a shelter report keeps the shelter name', async () => {
    const res = await postFound(validFound({ holderKind: 'SHELTER', shelterName: ' Riverside Shelter (invented) ' }));
    assert.equal(res.statusCode, 201, res.body);
    const row = await prisma.foundReport.findUniqueOrThrow({ where: { id: res.json().id } });
    assert.equal(row.holderKind, 'SHELTER');
    assert.equal(row.shelterName, 'Riverside Shelter (invented)');
  });

  test('a shelter report without a shelter name is 400 with a readable message', async () => {
    const res = await postFound(validFound({ holderKind: 'SHELTER', shelterName: '   ' }));
    assert.equal(res.statusCode, 400);
    const json = res.json();
    assert.equal(json.error, 'invalid_report');
    assert.ok(
      json.issues.some(
        (i: { path: string; message: string }) =>
          i.path === 'shelterName' && i.message === 'Give the name of the shelter.'
      ),
      res.body
    );
  });

  test('a missing shelter name is reported together with other problems', async () => {
    const res = await postFound(validFound({ holderKind: 'SHELTER', foundPlace: '' }));
    assert.equal(res.statusCode, 400);
    const paths = res.json().issues.map((i: { path: string }) => i.path);
    assert.ok(paths.includes('shelterName') && paths.includes('foundPlace'), res.body);
  });

  test('a missing holder kind is 400 on holderKind', async () => {
    const res = await postFound(validFound({ holderKind: undefined }));
    assert.equal(res.statusCode, 400);
    assert.ok(res.json().issues.some((i: { path: string }) => i.path === 'holderKind'), res.body);
  });

  test('a report with no phone and no email is 400 with an issue on contact', async () => {
    const res = await postFound(validFound({ contact: { name: FINDER_NAME, phone: ' ', email: '' } }));
    assert.equal(res.statusCode, 400);
    const json = res.json();
    assert.equal(json.error, 'invalid_report');
    assert.ok(json.issues.some((i: { path: string }) => i.path === 'contact'), res.body);
  });

  test('a report with no contact at all is 400 with an issue on contact', async () => {
    const res = await postFound(validFound({ contact: undefined }));
    assert.equal(res.statusCode, 400);
    assert.ok(res.json().issues.some((i: { path: string }) => i.path === 'contact'), res.body);
  });

  test('an unknown disaster is 404', async () => {
    const res = await postFound(validFound({ disasterId: 'no-such-disaster' }));
    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.json(), { error: 'unknown_disaster' });
  });

  test('an ended disaster is 404', async () => {
    const res = await postFound(validFound({ disasterId: endedDisasterId }));
    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.json(), { error: 'unknown_disaster' });
  });
});

describe('matching', () => {
  let lostId = '';
  let foundId = '';

  test('a lost report and then a matching found report make exactly one pending suggestion', async () => {
    const lostRes = await postLost(mayaLost(matchDisasterId));
    assert.equal(lostRes.statusCode, 201, lostRes.body);
    lostId = lostRes.json().id;
    assert.equal((await suggestionsIn(matchDisasterId)).length, 0);

    const foundRes = await postFound(
      validFound({
        disasterId: matchDisasterId,
        foundAt: new Date(Date.now() - 2 * HOUR_MS).toISOString(),
        foundLat: undefined,
        foundLng: undefined
      })
    );
    assert.equal(foundRes.statusCode, 201, foundRes.body);
    foundId = foundRes.json().id;
    // Neither side is told whether a match was found.
    assert.deepEqual(Object.keys(foundRes.json()).sort(), ['createdAt', 'id', 'returnToken', 'status']);

    const suggestions = await suggestionsIn(matchDisasterId);
    assert.equal(suggestions.length, 1);
    const [s] = suggestions;
    assert.equal(s.lostReportId, lostId);
    assert.equal(s.foundReportId, foundId);
    assert.equal(s.status, 'PENDING');
    assert.ok(s.score > 0 && s.score <= 1);
    assert.ok(s.reasons.length > 0);
    assert.ok(s.reasons.includes('Both reports are about a dog.'), s.reasons.join(' | '));
  });

  test('running the matcher again for the same pair does not duplicate', async () => {
    assert.deepEqual(await suggestForFoundReport(prisma, foundId), []);
    assert.deepEqual(await suggestForLostReport(prisma, lostId), []);
    assert.equal((await suggestionsIn(matchDisasterId)).length, 1);
  });

  test('a found report that does not match creates no suggestion', async () => {
    const res = await postFound(
      validFound({
        disasterId: matchDisasterId,
        description: 'Small black one with a blue harness, very shy.',
        foundPlace: 'Pine Hollow trailhead (invented)',
        foundLat: undefined,
        foundLng: undefined
      })
    );
    assert.equal(res.statusCode, 201, res.body);
    const forIt = await prisma.matchSuggestion.count({ where: { foundReportId: res.json().id } });
    assert.equal(forIt, 0);
    assert.equal((await suggestionsIn(matchDisasterId)).length, 1);
  });

  test('GET /match-suggestions shows both reports and no contact details', async () => {
    const res = await app.inject({ method: 'GET', url: `/match-suggestions?disasterId=${matchDisasterId}` });
    assert.equal(res.statusCode, 200);
    assertNoContact(res.body);

    const { suggestions } = res.json();
    assert.equal(suggestions.length, 1);
    const [s] = suggestions;
    assert.deepEqual(Object.keys(s).sort(), [
      'createdAt', 'disaster', 'foundReport', 'id', 'infoRequests', 'introduction', 'latestDecision', 'lostReport',
      'reasons', 'score', 'status', 'withdrawal'
    ]);
    assert.deepEqual(s.infoRequests, []);
    assert.equal(s.withdrawal, null);
    assert.equal(s.status, 'PENDING');
    assert.ok(s.reasons.length > 0);
    assert.deepEqual(Object.keys(s.disaster).sort(), ['id', 'name', 'region']);
    assert.equal(s.disaster.id, matchDisasterId);
    assert.deepEqual(Object.keys(s.lostReport).sort(), [
      'createdAt', 'description', 'id', 'kind', 'lastSeenAt', 'lastSeenPlace'
    ]);
    assert.deepEqual(Object.keys(s.foundReport).sort(), [
      'createdAt', 'description', 'foundAt', 'foundPlace', 'holderKind', 'id', 'kind', 'shelterName'
    ]);
    assert.equal(s.lostReport.id, lostId);
    assert.equal(s.foundReport.id, foundId);
    assert.ok(s.lostReport.description.includes('Answers to Biscuit'));
    assert.ok(s.foundReport.description.includes('hiding under my truck'));
  });

  test('GET /match-suggestions leaves out suggestions without reasons', async () => {
    await prisma.matchSuggestion.updateMany({
      where: { lostReportId: lostId, foundReportId: foundId },
      data: { reasons: [] }
    });
    const res = await app.inject({ method: 'GET', url: `/match-suggestions?disasterId=${matchDisasterId}` });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { suggestions: [] });
  });
});

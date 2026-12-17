import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';
import { buildApp } from '../src/app.js';
import { checkAfterEveryTest } from './helpers/invariant.js';

// These tests write to a real database. Refuse to run against anything but a test one.
if (!process.env.DATABASE_URL?.match(/_test(\?|$)/)) {
  throw new Error('DATABASE_URL must point at a *_test database. Run the tests with: npm test');
}

const prisma = new PrismaClient();
const app = await buildApp({ prisma, logger: false });

// Invented contact details only.
const PHONE = '555-0142';
const EMAIL = 'owner.test@example.com';
const NAME = 'Test Owner';

let openDisasterId = '';
let endedDisasterId = '';
const createdDisasterIds: string[] = [];
// Day 10's rule, checked after every test in this file: see test/helpers/invariant.ts.
checkAfterEveryTest(prisma, createdDisasterIds);

function validReport(overrides: Record<string, unknown> = {}) {
  return {
    disasterId: openDisasterId,
    kind: 'DOG',
    description: '  Brown terrier, red collar, limps on the left back leg.  ',
    lastSeenPlace: 'Corner of Elm and 3rd (invented)',
    lastSeenAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    lastSeenLat: 29.95,
    lastSeenLng: -90.07,
    contact: { name: NAME, phone: PHONE, email: EMAIL },
    ...overrides
  };
}

function post(body: unknown) {
  return app.inject({ method: 'POST', url: '/lost-reports', payload: body as object });
}

function assertNoContact(json: string) {
  for (const s of [PHONE, EMAIL, NAME, 'contactId', '"contact"', 'phone', 'email']) {
    assert.ok(!json.includes(s), `response must not contain ${s}: ${json}`);
  }
}

before(async () => {
  const stamp = Date.now();
  const open = await prisma.disaster.create({
    data: { name: `Test Storm Open ${stamp}`, region: 'Test region (invented)', startedAt: new Date() }
  });
  const ended = await prisma.disaster.create({
    data: {
      name: `Test Storm Ended ${stamp}`,
      region: 'Test region (invented)',
      startedAt: new Date('2026-01-01T00:00:00Z'),
      endedAt: new Date('2026-01-10T00:00:00Z')
    }
  });
  openDisasterId = open.id;
  endedDisasterId = ended.id;
  createdDisasterIds.push(open.id, ended.id);
});

after(async () => {
  const reports = await prisma.lostReport.findMany({
    where: { disasterId: { in: createdDisasterIds } },
    select: { contactId: true }
  });
  await prisma.lostReport.deleteMany({ where: { disasterId: { in: createdDisasterIds } } });
  await prisma.contactDetails.deleteMany({ where: { id: { in: reports.map((r) => r.contactId) } } });
  await prisma.disaster.deleteMany({ where: { id: { in: createdDisasterIds } } });
  await app.close();
  await prisma.$disconnect();
});

describe('POST /lost-reports', () => {
  test('a valid report is stored with its contact details and returns 201', async () => {
    const body = validReport();
    const res = await post(body);
    assert.equal(res.statusCode, 201);
    assertNoContact(res.body);

    const json = res.json();
    assert.deepEqual(Object.keys(json).sort(), ['createdAt', 'id', 'returnToken', 'status']);
    assert.equal(json.status, 'OPEN');
    assert.ok(json.returnToken.length >= 32);

    const row = await prisma.lostReport.findUniqueOrThrow({
      where: { id: json.id },
      include: { contact: true }
    });
    assert.equal(row.returnToken, json.returnToken);
    assert.equal(row.disasterId, openDisasterId);
    assert.equal(row.kind, 'DOG');
    assert.equal(row.description, 'Brown terrier, red collar, limps on the left back leg.');
    assert.equal(row.lastSeenPlace, body.lastSeenPlace);
    assert.equal(row.lastSeenAt.toISOString(), body.lastSeenAt);
    assert.equal(row.lastSeenLat, 29.95);
    assert.equal(row.lastSeenLng, -90.07);
    assert.equal(row.status, 'OPEN');
    assert.equal(row.contact.name, NAME);
    assert.equal(row.contact.phone, PHONE);
    assert.equal(row.contact.email, EMAIL);
  });

  test('a report with no phone and no email is 400 with an issue on contact', async () => {
    const res = await post(validReport({ contact: { name: NAME, phone: '  ', email: '' } }));
    assert.equal(res.statusCode, 400);
    const json = res.json();
    assert.equal(json.error, 'invalid_report');
    assert.ok(json.issues.some((i: { path: string }) => i.path === 'contact'), res.body);
  });

  test('a last-seen time in the future is 400', async () => {
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const res = await post(validReport({ lastSeenAt: future }));
    assert.equal(res.statusCode, 400);
    assert.ok(res.json().issues.some((i: { path: string }) => i.path === 'lastSeenAt'), res.body);
  });

  test('an unknown kind of animal is 400', async () => {
    const res = await post(validReport({ kind: 'HORSE' }));
    assert.equal(res.statusCode, 400);
    assert.ok(res.json().issues.some((i: { path: string }) => i.path === 'kind'), res.body);
  });

  test('an unknown disaster is 404', async () => {
    const res = await post(validReport({ disasterId: 'no-such-disaster' }));
    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.json(), { error: 'unknown_disaster' });
  });

  test('an ended disaster is 404', async () => {
    const res = await post(validReport({ disasterId: endedDisasterId }));
    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.json(), { error: 'unknown_disaster' });
  });
});

describe('GET /lost-reports/by-token/:token', () => {
  test('returns the report without contact details', async () => {
    const created = (await post(validReport())).json();
    const res = await app.inject({ method: 'GET', url: `/lost-reports/by-token/${created.returnToken}` });
    assert.equal(res.statusCode, 200);
    assertNoContact(res.body);

    const json = res.json();
    assert.deepEqual(Object.keys(json).sort(), [
      'closedAt', 'closedReason', 'createdAt', 'description', 'disaster', 'id', 'infoRequests', 'kind',
      'lastSeenAt', 'lastSeenPlace', 'status'
    ]);
    assert.deepEqual(json.infoRequests, []);
    assert.equal(json.closedReason, null);
    assert.equal(json.closedAt, null);
    assert.equal(json.id, created.id);
    assert.equal(json.disaster.id, openDisasterId);
    assert.deepEqual(Object.keys(json.disaster).sort(), ['id', 'name', 'region']);
  });

  test('an unknown token is 404', async () => {
    const res = await app.inject({ method: 'GET', url: '/lost-reports/by-token/not-a-real-token' });
    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.json(), { error: 'not_found' });
  });
});

describe('GET /disasters', () => {
  test('lists open disasters and leaves out ended ones', async () => {
    const res = await app.inject({ method: 'GET', url: '/disasters' });
    assert.equal(res.statusCode, 200);
    const ids = res.json().disasters.map((d: { id: string }) => d.id);
    assert.ok(ids.includes(openDisasterId));
    assert.ok(!ids.includes(endedDisasterId));
  });
});

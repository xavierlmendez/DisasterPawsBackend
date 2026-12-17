import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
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
const SHELTER_NAME = 'Marlow County Animal Shelter (invented)';
const SHELTER_PHONE = '555-0148';
const SHELTER_EMAIL = 'rosa.intake@example.com';
const SHELTER_CONTACT_NAME = 'Rosa';
const OWNER_PHONE = '555-0163';
const OWNER_EMAIL = 'owner.maya@example.com';

const HOUR_MS = 60 * 60 * 1000;

const createdDisasterIds: string[] = [];
// Day 10's rule, checked after every test in this file: see test/helpers/invariant.ts.
checkAfterEveryTest(prisma, createdDisasterIds);

// Each test uses its own disaster, so counting the reports in it counts only what that test made.
async function newDisaster(label: string) {
  const d = await prisma.disaster.create({
    data: { name: `Test Flood Batch ${label} ${Date.now()}`, region: 'Test region (invented)', startedAt: new Date() }
  });
  createdDisasterIds.push(d.id);
  return d.id;
}

function row(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'CAT',
    description: 'Grey tabby, short hair, white paws.',
    foundPlace: 'Harbor Road car park (invented)',
    foundAt: new Date(Date.now() - 3 * HOUR_MS).toISOString(),
    ...overrides
  };
}

function batch(disasterId: string, reports: unknown[], overrides: Record<string, unknown> = {}) {
  return {
    disasterId,
    shelterName: SHELTER_NAME,
    contact: { name: SHELTER_CONTACT_NAME, phone: SHELTER_PHONE, email: SHELTER_EMAIL },
    reports,
    ...overrides
  };
}

function postBatch(body: unknown) {
  return app.inject({ method: 'POST', url: '/found-reports/batch', payload: body as object });
}

function assertNoContact(json: string) {
  for (const s of [
    SHELTER_PHONE, SHELTER_EMAIL, SHELTER_CONTACT_NAME, OWNER_PHONE, OWNER_EMAIL,
    'contactId', '"contact"', 'phone', 'email'
  ]) {
    assert.ok(!json.includes(s), `response must not contain ${s}: ${json}`);
  }
}

function foundCount(disasterId: string) {
  return prisma.foundReport.count({ where: { disasterId } });
}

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

describe('POST /found-reports/batch', () => {
  test('a batch of N creates N shelter found reports, each with its own contact row, and suggests matches', async () => {
    const disasterId = await newDisaster('Rows');
    const lostRes = await app.inject({
      method: 'POST',
      url: '/lost-reports',
      payload: {
        disasterId,
        kind: 'DOG',
        description: 'Beagle, three years old, brown and white, red collar with no tag. Answers to Biscuit.',
        lastSeenPlace: 'Front porch on Alder Street, near the canal (invented)',
        lastSeenAt: new Date(Date.now() - 6 * HOUR_MS).toISOString(),
        contact: { name: 'Maya', phone: OWNER_PHONE, email: OWNER_EMAIL }
      }
    });
    assert.equal(lostRes.statusCode, 201, lostRes.body);
    const lostId = lostRes.json().id;

    const rows = [
      row(),
      row({
        kind: 'DOG',
        description: '  Beagle, brown and white, red collar, no tag.  ',
        foundPlace: 'Alder Street by the canal bridge (invented)',
        foundAt: new Date(Date.now() - 2 * HOUR_MS).toISOString()
      }),
      row({ kind: 'RABBIT', description: 'White rabbit with brown ears.', foundPlace: 'Pine Hollow trailhead (invented)' }),
      row({ kind: 'BIRD', description: 'Green budgie in a shoebox.', foundLat: 29.95, foundLng: -90.07 })
    ];
    const res = await postBatch(batch(disasterId, rows, { shelterName: `  ${SHELTER_NAME} ` }));
    assert.equal(res.statusCode, 201, res.body);

    const { reports } = res.json();
    assert.equal(reports.length, rows.length);
    assert.deepEqual(reports.map((r: { row: number }) => r.row), [0, 1, 2, 3]);
    assert.equal(await foundCount(disasterId), rows.length);

    const stored = await prisma.foundReport.findMany({
      where: { id: { in: reports.map((r: { id: string }) => r.id) } },
      include: { contact: true }
    });
    const byId = new Map(stored.map((s) => [s.id, s]));
    for (const [i, r] of reports.entries()) {
      const s = byId.get(r.id);
      assert.ok(s, `report for row ${i} was stored`);
      assert.equal(s.status, 'OPEN');
      assert.equal(s.holderKind, 'SHELTER');
      assert.equal(s.shelterName, SHELTER_NAME);
      assert.equal(s.kind, rows[i].kind);
      assert.equal(s.foundAt.toISOString(), rows[i].foundAt);
      assert.equal(s.contact.name, SHELTER_CONTACT_NAME);
      assert.equal(s.contact.phone, SHELTER_PHONE);
      assert.equal(s.contact.email, SHELTER_EMAIL);
    }
    assert.equal(byId.get(reports[1].id)?.description, 'Beagle, brown and white, red collar, no tag.');
    assert.equal(byId.get(reports[3].id)?.foundLat, 29.95);
    // contactId is unique: one contact row per report.
    assert.equal(new Set(stored.map((s) => s.contactId)).size, rows.length);

    // Only the beagle row matches Maya's lost report.
    const suggestions = await prisma.matchSuggestion.findMany({ where: { lostReportId: lostId } });
    assert.equal(suggestions.length, 1);
    assert.equal(suggestions[0].foundReportId, reports[1].id);
    assert.equal(suggestions[0].status, 'PENDING');
    assert.ok(suggestions[0].reasons.length > 0);
  });

  test('a batch with one bad row creates nothing and names the row', async () => {
    const disasterId = await newDisaster('Bad row');
    const rows = [row(), row(), row({ foundPlace: '   ' }), row()];
    const res = await postBatch(batch(disasterId, rows));
    assert.equal(res.statusCode, 400);
    const json = res.json();
    assert.equal(json.error, 'invalid_batch');
    assert.deepEqual(json.issues, [
      { path: 'reports.2.foundPlace', row: 2, message: 'Say where you found the animal.' }
    ]);
    assert.equal(await foundCount(disasterId), 0);
  });

  test('every bad row is named, and a row in the future is refused', async () => {
    const disasterId = await newDisaster('Bad rows');
    const rows = [row({ kind: 'HORSE' }), row(), row({ foundAt: new Date(Date.now() + 2 * HOUR_MS).toISOString() })];
    const res = await postBatch(batch(disasterId, rows));
    assert.equal(res.statusCode, 400);
    const issues = res.json().issues as { path: string; row?: number }[];
    assert.deepEqual(issues.map((i) => [i.path, i.row]), [['reports.0.kind', 0], ['reports.2.foundAt', 2]]);
    assert.equal(await foundCount(disasterId), 0);
  });

  test('a batch without a shelter name or contact is 400 and creates nothing', async () => {
    const disasterId = await newDisaster('No shelter');
    const res = await postBatch(batch(disasterId, [row()], { shelterName: '  ', contact: { name: 'Rosa' } }));
    assert.equal(res.statusCode, 400);
    const issues = res.json().issues as { path: string; message: string; row?: number }[];
    assert.ok(issues.some((i) => i.path === 'shelterName' && i.message === 'Give the name of the shelter.'), res.body);
    assert.ok(issues.some((i) => i.path === 'contact'), res.body);
    assert.ok(issues.every((i) => i.row === undefined), res.body);
    assert.equal(await foundCount(disasterId), 0);
  });

  test('over the cap of 100 rows is 400 with a clear message, and so is an empty batch', async () => {
    const disasterId = await newDisaster('Cap');
    const over = await postBatch(batch(disasterId, Array.from({ length: 101 }, () => row())));
    assert.equal(over.statusCode, 400, over.body);
    assert.deepEqual(over.json(), {
      error: 'invalid_batch',
      issues: [{ path: 'reports', message: 'Send at most 100 animals at a time. Split the list and send the rest after.' }]
    });

    const empty = await postBatch(batch(disasterId, []));
    assert.equal(empty.statusCode, 400);
    assert.deepEqual(empty.json().issues, [{ path: 'reports', message: 'Add at least one animal.' }]);
    assert.equal(await foundCount(disasterId), 0);

    const atCap = await postBatch(batch(disasterId, Array.from({ length: 100 }, () => row())));
    assert.equal(atCap.statusCode, 201, atCap.body);
    assert.equal(await foundCount(disasterId), 100);
  });

  test('an unknown disaster is 404 and creates nothing', async () => {
    // Other test files run at the same time, so look for this batch's own shelter name.
    const shelterName = `Nowhere Shelter ${Date.now()} (invented)`;
    const res = await postBatch(batch('no-such-disaster', [row(), row()], { shelterName }));
    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.json(), { error: 'unknown_disaster' });
    assert.equal(await prisma.foundReport.count({ where: { shelterName } }), 0);
  });

  test('the response carries no contact details', async () => {
    const disasterId = await newDisaster('Private');
    const res = await postBatch(batch(disasterId, [row(), row({ kind: 'DOG' })]));
    assert.equal(res.statusCode, 201, res.body);
    assertNoContact(res.body);
    const json = res.json();
    assert.deepEqual(Object.keys(json), ['reports']);
    for (const r of json.reports) {
      assert.deepEqual(Object.keys(r).sort(), ['createdAt', 'id', 'returnToken', 'row', 'status']);
    }
  });

  test('the sixty-animal demo file loads in one request and creates sixty reports', async () => {
    const disasterId = await newDisaster('Demo');
    const demo = JSON.parse(await readFile(new URL('../prisma/demo/shelter-intake-sixty.json', import.meta.url), 'utf8'));
    assert.equal(demo.reports.length, 60);
    const res = await postBatch({ ...demo, disasterId });
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(res.json().reports.length, 60);
    assert.equal(await foundCount(disasterId), 60);
    const shelters = await prisma.foundReport.groupBy({ by: ['shelterName', 'holderKind'], where: { disasterId } });
    assert.deepEqual(shelters.map((s) => [s.shelterName, s.holderKind]), [[SHELTER_NAME, 'SHELTER']]);
  });
});

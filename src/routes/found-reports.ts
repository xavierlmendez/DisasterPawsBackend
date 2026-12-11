import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { suggestAfterFiling } from '../matcher/run.js';
import { infoRequestsForReport } from '../info-requests/info-requests.js';
import { answerInfoRequestHandler } from './info-request-answer.js';
import { guardByTokenRoute, newReturnToken, sendLinkNotFound } from '../reports/return-token.js';
import { FIVE_MINUTES_MS, contactSchema, coordinate, optionalText, toIssues } from './report-fields.js';

const NO_SHELTER_NAME = 'Give the name of the shelter.';

/** Most found reports one batch may create. Over this the whole batch is refused. */
export const MAX_BATCH_ROWS = 100;

// The batch body is up to MAX_BATCH_ROWS rows. At the longest allowed text, in plain ASCII, 100
// rows come to about 140 KB; 256 KB leaves room. Every other route keeps the app's 16 KB limit.
const BATCH_BODY_LIMIT_BYTES = 256 * 1024;

const disasterIdField = z
  .string({ error: 'Choose the disaster you are in.' })
  .min(1, { error: 'Choose the disaster you are in.' });

// What a found report says about the animal itself. Shared by a single found report and by each
// row of a shelter's batch.
const foundAnimalFields = {
  kind: z.enum(['DOG', 'CAT', 'BIRD', 'RABBIT', 'OTHER'], {
    error: 'Choose what kind of animal it is: dog, cat, bird, rabbit or other.'
  }),
  description: z
    .string({ error: 'Describe the animal in a few words.' })
    .trim()
    .min(1, { error: 'Describe the animal in a few words.' })
    .max(1000, { error: 'Keep the description under 1000 characters.' }),
  foundPlace: z
    .string({ error: 'Say where you found the animal.' })
    .trim()
    .min(1, { error: 'Say where you found the animal.' })
    .max(200, { error: 'Keep the place under 200 characters.' }),
  foundAt: z
    .iso.datetime({ offset: true, error: 'Give the date and time you found the animal.' })
    .refine((s) => new Date(s).getTime() <= Date.now() + FIVE_MINUTES_MS, {
      error: 'The time you found the animal cannot be in the future.'
    }),
  foundLat: coordinate(90),
  foundLng: coordinate(180)
};

const foundReportBody = z
  .object({
    disasterId: disasterIdField,
    ...foundAnimalFields,
    holderKind: z.enum(['FINDER', 'SHELTER'], {
      error: 'Choose who has the animal now: you, or a shelter.'
    }),
    shelterName: optionalText(120, 'Keep the shelter name under 120 characters.'),
    contact: contactSchema
  }, { error: 'The report could not be read. Try sending it again.' })
  // A shelter must give its name. `when` makes this run even if other fields have problems,
  // so the finder sees every problem at once.
  .refine((r) => r.holderKind !== 'SHELTER' || r.shelterName !== undefined, {
    path: ['shelterName'],
    error: NO_SHELTER_NAME,
    when: (payload) => {
      const v = payload.value as { holderKind?: unknown } | null | undefined;
      return typeof v === 'object' && v !== null && v.holderKind === 'SHELTER';
    }
  });

// A shelter lists several animals at once: one disaster, one shelter name and one contact for the
// whole batch, then one row per animal. Every row becomes an ordinary SHELTER found report.
const shelterBatchBody = z.object({
  disasterId: disasterIdField,
  shelterName: z.preprocess(
    (v) => (typeof v === 'string' ? v.trim() || undefined : v),
    z.string({ error: NO_SHELTER_NAME }).max(120, { error: 'Keep the shelter name under 120 characters.' })
  ),
  contact: contactSchema,
  reports: z
    .array(z.object(foundAnimalFields, { error: 'This animal could not be read. Check its row.' }), {
      error: 'Send the animals as a list.'
    })
    .min(1, { error: 'Add at least one animal.' })
    .max(MAX_BATCH_ROWS, {
      error: `Send at most ${MAX_BATCH_ROWS} animals at a time. Split the list and send the rest after.`
    })
}, { error: 'The list could not be read. Try sending it again.' });

// Issues for one row (`reports.3.foundPlace`) also carry the row's index, counted from 0.
function toBatchIssues(error: z.ZodError) {
  return toIssues(error).map((issue) => {
    const row = /^reports\.(\d+)(\.|$)/.exec(issue.path);
    return row ? { ...issue, row: Number(row[1]) } : issue;
  });
}

export async function foundReportRoutes(app: FastifyInstance, { prisma }: { prisma: PrismaClient }) {
  app.post('/found-reports', async (req, reply) => {
    const parsed = foundReportBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_report', issues: toIssues(parsed.error) });
    }
    const { disasterId, contact, foundAt, holderKind, shelterName, ...report } = parsed.data;

    const disaster = await prisma.disaster.findFirst({
      where: { id: disasterId, endedAt: null },
      select: { id: true }
    });
    if (!disaster) return reply.code(404).send({ error: 'unknown_disaster' });

    // A nested create writes the contact details and the report in one transaction.
    // Only report fields are selected back, so contact details never reach the response.
    const created = await prisma.foundReport.create({
      data: {
        ...report,
        disaster: { connect: { id: disasterId } },
        foundAt: new Date(foundAt),
        holderKind,
        // A shelter name only means something when a shelter has the animal.
        shelterName: holderKind === 'SHELTER' ? shelterName : null,
        returnToken: newReturnToken(),
        contact: { create: contact }
      },
      select: { id: true, returnToken: true, status: true, createdAt: true }
    });
    // The response is the same whether or not a match was suggested.
    await suggestAfterFiling(prisma, req.log, 'found', created.id);
    return reply.code(201).send(created);
  });

  // All or nothing: every row is checked before anything is written, and the rows are written in
  // one transaction. A bad row is named by its index and nothing is saved.
  app.post('/found-reports/batch', { bodyLimit: BATCH_BODY_LIMIT_BYTES }, async (req, reply) => {
    const parsed = shelterBatchBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_batch', issues: toBatchIssues(parsed.error) });
    }
    const { disasterId, shelterName, contact, reports } = parsed.data;

    const disaster = await prisma.disaster.findFirst({
      where: { id: disasterId, endedAt: null },
      select: { id: true }
    });
    if (!disaster) return reply.code(404).send({ error: 'unknown_disaster' });

    // contactId is unique, so each report gets its own copy of the shelter's contact details.
    // Only report fields are selected back, so contact details never reach the response.
    const created = await prisma.$transaction(
      reports.map(({ foundAt, ...report }) =>
        prisma.foundReport.create({
          data: {
            ...report,
            disaster: { connect: { id: disasterId } },
            foundAt: new Date(foundAt),
            holderKind: 'SHELTER',
            shelterName,
            returnToken: newReturnToken(),
            contact: { create: contact }
          },
          select: { id: true, returnToken: true, status: true, createdAt: true }
        })
      )
    );

    // The matcher runs only after the batch has committed, once per report. A failure is caught
    // and logged inside suggestAfterFiling, so it never undoes the batch or fails the request.
    for (const report of created) {
      await suggestAfterFiling(prisma, req.log, 'found', report.id);
    }
    return reply.code(201).send({ reports: created.map((report, row) => ({ row, ...report })) });
  });

  // The holder comes back to the report by its link. The report as the holder filed it and its
  // status only: never contact details (not even the holder's own), a suggestion, a lost report,
  // an owner or how a reunion came about (architecture rules 1 and 2).
  app.get<{ Params: { token: string } }>('/found-reports/by-token/:token', { onRequest: guardByTokenRoute }, async (req, reply) => {
    const report = await prisma.foundReport.findUnique({
      where: { returnToken: req.params.token },
      select: {
        id: true,
        createdAt: true,
        status: true,
        kind: true,
        description: true,
        foundAt: true,
        foundPlace: true,
        holderKind: true,
        shelterName: true,
        closedReason: true,
        closedAt: true,
        disaster: { select: { id: true, name: true, region: true } }
      }
    });
    if (!report) return sendLinkNotFound(reply);
    // Only this side's questions on this report, in this side's wording. Never an answer.
    return { ...report, infoRequests: await infoRequestsForReport(prisma, 'HOLDER', report.id) };
  });

  // The holder answers a coordinator's question from the report's page. The request must be this
  // report's and asked of this side; anything else gets the one "opens nothing" answer.
  app.post<{ Params: { token: string; id: string } }>(
    '/found-reports/by-token/:token/info-requests/:id/answer',
    { onRequest: guardByTokenRoute },
    answerInfoRequestHandler(prisma, 'HOLDER')
  );
}

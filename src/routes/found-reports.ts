import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { suggestAfterFiling } from '../matcher/run.js';
import { FIVE_MINUTES_MS, contactSchema, coordinate, optionalText, toIssues } from './report-fields.js';

const NO_SHELTER_NAME = 'Give the name of the shelter.';

const foundReportBody = z
  .object({
    disasterId: z
      .string({ error: 'Choose the disaster you are in.' })
      .min(1, { error: 'Choose the disaster you are in.' }),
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
    foundLng: coordinate(180),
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
    // There is no return token for found reports.
    const created = await prisma.foundReport.create({
      data: {
        ...report,
        disaster: { connect: { id: disasterId } },
        foundAt: new Date(foundAt),
        holderKind,
        // A shelter name only means something when a shelter has the animal.
        shelterName: holderKind === 'SHELTER' ? shelterName : null,
        contact: { create: contact }
      },
      select: { id: true, status: true, createdAt: true }
    });
    // The response is the same whether or not a match was suggested.
    await suggestAfterFiling(prisma, req.log, 'found', created.id);
    return reply.code(201).send(created);
  });
}

import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';

// The disasters an owner can pick from (those still going on, newest first), and the count of
// pets home per disaster.
export async function disasterRoutes(app: FastifyInstance, { prisma }: { prisma: PrismaClient }) {
  app.get('/disasters', async () => {
    const disasters = await prisma.disaster.findMany({
      where: { endedAt: null },
      orderBy: { startedAt: 'desc' },
      select: { id: true, name: true, region: true, startedAt: true }
    });
    return { disasters };
  });

  // How many pets got home in a disaster. Counted from Reunion.disasterId, so the count holds
  // whatever later happens to the reports. Any disaster, ended or not.
  //
  // Only the total. How each pet got home (Reunion.how) is not given here: this endpoint has no
  // sign-in, and an owner who read a split before and after closing her own report could tell
  // whether a match had been approved (architecture rule 1). The total moves by one either way.
  app.get<{ Params: { id: string } }>('/disasters/:id/reunions/count', async (req, reply) => {
    const disaster = await prisma.disaster.findUnique({ where: { id: req.params.id }, select: { id: true } });
    if (!disaster) return reply.code(404).send({ error: 'unknown_disaster' });
    const count = await prisma.reunion.count({ where: { disasterId: disaster.id } });
    return { count };
  });
}

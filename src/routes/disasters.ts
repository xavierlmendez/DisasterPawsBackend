import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';

// The disasters an owner can pick from: those still going on, newest first.
export async function disasterRoutes(app: FastifyInstance, { prisma }: { prisma: PrismaClient }) {
  app.get('/disasters', async () => {
    const disasters = await prisma.disaster.findMany({
      where: { endedAt: null },
      orderBy: { startedAt: 'desc' },
      select: { id: true, name: true, region: true, startedAt: true }
    });
    return { disasters };
  });
}

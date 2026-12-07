// Development seed. Everything here is invented (architecture rule 5).
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

const disaster = {
  name: 'Hurricane Marlow',
  region: 'Gulf Coast (invented)',
  startedAt: new Date('2026-11-28T06:00:00Z')
};

try {
  const row = await prisma.disaster.upsert({
    where: { id: 'seed-hurricane-marlow' },
    update: { ...disaster, endedAt: null },
    create: { id: 'seed-hurricane-marlow', ...disaster }
  });
  console.log(`Seeded disaster: ${row.name} (${row.id})`);
} finally {
  await prisma.$disconnect();
}

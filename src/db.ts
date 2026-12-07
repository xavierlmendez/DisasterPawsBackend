import { PrismaClient } from '@prisma/client';

// One client for the whole process. It reads DATABASE_URL when it first connects.
export const prisma = new PrismaClient();

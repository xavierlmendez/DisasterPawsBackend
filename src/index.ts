import 'dotenv/config';
import { buildApp } from './app.js';
import { prisma } from './db.js';

const app = await buildApp({ prisma });

const port = Number(process.env.PORT || 4000);
await app.listen({ port, host: '0.0.0.0' });

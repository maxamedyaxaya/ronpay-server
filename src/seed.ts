import { isProd } from './lib/env.ts';
import { prisma } from './lib/prisma.ts';
import { seedBasics } from './seed-data.ts';

/** npm run db:seed — starting settings, packages and deposit accounts. No members, no real data. */
await seedBasics();
console.log(`Seeded settings, packages and deposit accounts${isProd ? '' : ' (development)'}.`);
await prisma.$disconnect();

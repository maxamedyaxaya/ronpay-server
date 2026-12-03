import { hashSecret } from './lib/hash.ts';
import { prisma } from './lib/prisma.ts';

/**
 * npm run admin:create — makes (or resets) the owner's admin account from ADMIN_EMAIL,
 * ADMIN_NAME and ADMIN_PASSWORD in api/.env. The password is never printed. After the first
 * login (which sets up the authenticator app), remove ADMIN_PASSWORD from .env.
 * Resetting also clears the authenticator, so the owner scans a new QR code on next login.
 */
const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
const name = process.env.ADMIN_NAME?.trim() || 'Owner';
const password = process.env.ADMIN_PASSWORD ?? '';
if (!email || password.length < 12) {
  console.error('Set ADMIN_EMAIL and ADMIN_PASSWORD (at least 12 characters) in api/.env first.');
  process.exit(1);
}
const passwordHash = await hashSecret(password);
await prisma.admin.upsert({
  where: { email },
  update: { passwordHash, name, totpSecret: null, active: true, role: 'OWNER' },
  create: { email, passwordHash, name, role: 'OWNER' },
});
console.log(`Admin account ready for ${email}. Log in to the admin panel and scan the QR code with an authenticator app.`);
await prisma.$disconnect();

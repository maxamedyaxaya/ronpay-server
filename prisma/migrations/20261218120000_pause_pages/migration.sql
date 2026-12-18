-- Admin switches to pause new deposits / withdrawal requests (Dec 2026).
ALTER TABLE "settings" ADD COLUMN "depositsOpen" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "withdrawalsOpen" BOOLEAN NOT NULL DEFAULT true;

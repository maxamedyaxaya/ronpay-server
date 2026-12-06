-- Per-tier package link reward % and slots (owner's request, Dec 2026). Each package keeps the
-- values it was bought with, so existing links never change.
ALTER TABLE "package_tiers" ADD COLUMN "rewardBp" INTEGER NOT NULL DEFAULT 9000;
ALTER TABLE "package_tiers" ADD COLUMN "slots" INTEGER NOT NULL DEFAULT 5;
ALTER TABLE "packages" ADD COLUMN "rewardBp" INTEGER NOT NULL DEFAULT 9000;
ALTER TABLE "packages" ADD COLUMN "slots" INTEGER NOT NULL DEFAULT 5;

-- Carry over the old global values.
UPDATE "package_tiers" SET "rewardBp" = s."packageLinkRewardBp", "slots" = s."packageLinkSlots" FROM "settings" s WHERE s."id" = 1;
UPDATE "packages" SET "rewardBp" = s."packageLinkRewardBp", "slots" = s."packageLinkSlots" FROM "settings" s WHERE s."id" = 1;

-- The old global columns stay for now: the server already running still reads them. Remove them
-- in a later migration, once every server runs this version.

-- Minimum deposit ($1.00).
ALTER TABLE "settings" ADD COLUMN "depositMinimum" BIGINT NOT NULL DEFAULT 10000;

-- Withdraw methods, managed by the admin. Starts with today's mobile money methods.
CREATE TABLE "withdraw_methods" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "withdraw_methods_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "withdraw_methods_key_key" ON "withdraw_methods"("key");
INSERT INTO "withdraw_methods" ("id", "key", "name", "active", "sortOrder")
SELECT 'wm_' || "key", "key", "name", true, "sortOrder" FROM "deposit_accounts" WHERE "kind" = 'MOBILE';

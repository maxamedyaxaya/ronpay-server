-- Referral levels (client request, Dec 2026): Level 1 = the direct inviter, Levels 2 and 3 pay
-- the people above. Level 1 keeps today's amount; Levels 2 and 3 start off.
ALTER TABLE "settings" ADD COLUMN "inviteRewardL2" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "settings" ADD COLUMN "inviteRewardL3" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "settings" ADD COLUMN "inviteL1On" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "settings" ADD COLUMN "inviteL2On" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "settings" ADD COLUMN "inviteL3On" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "transactions" ADD COLUMN "level" INTEGER;
ALTER TABLE "held_rewards" ADD COLUMN "level" INTEGER;

-- Every invite reward paid so far was a direct (Level 1) reward.
UPDATE "transactions" SET "level" = 1 WHERE "type" = 'REFERRAL_REWARD';
UPDATE "held_rewards" SET "level" = 1 WHERE "type" = 'REFERRAL_REWARD';

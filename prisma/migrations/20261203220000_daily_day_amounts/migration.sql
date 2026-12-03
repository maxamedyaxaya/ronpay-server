-- Daily reward per day (CLAUDE.md §4.6): the admin can set each of the 7 days (Mon–Sun) on its own.
-- Empty = the old way (weekly total ÷ 7 for every day), so weeks saved before keep paying the same.
ALTER TABLE "weekly_rewards" ADD COLUMN "dayAmounts" BIGINT[] NOT NULL DEFAULT ARRAY[]::BIGINT[];

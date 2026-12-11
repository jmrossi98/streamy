-- An episode of a followed show with no release by the give-up point waits
-- for one instead of being given up on (searchGiveUpRules.ts giveUpAction).
ALTER TABLE "WantedSearch" ADD COLUMN "waitingSince" DATETIME;

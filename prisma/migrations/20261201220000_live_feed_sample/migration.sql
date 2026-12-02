-- What each live channel's provider feed was doing while someone watched:
-- the feed-side half of the Streaming tab's stream reports (streamReportRules.ts).

-- CreateTable
CREATE TABLE "LiveFeedSample" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "channelName" TEXT NOT NULL,
    "provider" TEXT,
    "line" TEXT,
    "lineId" INTEGER,
    "state" TEXT NOT NULL,
    "speed" REAL,
    "kbps" INTEGER,
    "clients" INTEGER NOT NULL,
    "uptimeSeconds" INTEGER
);

-- CreateIndex
CREATE INDEX "LiveFeedSample_at_idx" ON "LiveFeedSample"("at");

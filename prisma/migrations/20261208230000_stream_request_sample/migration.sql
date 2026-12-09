-- Stream requests through Streamy's proxy per minute, viewer and title, and how
-- many the browser abandoned: read by the stream reports (streamRequestStats.ts).

-- CreateTable
CREATE TABLE "StreamRequestSample" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "at" DATETIME NOT NULL,
    "userName" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "ref" TEXT NOT NULL,
    "requests" INTEGER NOT NULL,
    "cancelled" INTEGER NOT NULL
);

-- CreateIndex
CREATE INDEX "StreamRequestSample_at_idx" ON "StreamRequestSample"("at");

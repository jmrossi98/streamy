/**
 * Writes the proxy's stream request counts (streamRequestStats.ts) to
 * StreamRequestSample, at most once a minute, from the presence heartbeat --
 * like the load and feed samples, since Streamy has no scheduler. Prunes
 * after 14 days.
 */
import { prisma } from "./db";
import { takeStreamRequestCounts } from "./streamRequestStats";

const FLUSH_EVERY_MS = 60_000;
const KEEP_DAYS = 14;
const DAY_MS = 24 * 60 * 60_000;

let lastFlush = 0;
let lastPrune = 0;
let flushing = false;

export async function maybeFlushStreamRequests(now = Date.now()): Promise<void> {
  if (flushing || now - lastFlush < FLUSH_EVERY_MS) return;
  flushing = true;
  lastFlush = now;
  try {
    const rows = takeStreamRequestCounts();
    if (rows.length) await prisma.streamRequestSample.createMany({ data: rows.map((r) => ({ ...r, at: new Date(r.at) })) });
    if (now - lastPrune > DAY_MS) {
      lastPrune = now;
      await prisma.streamRequestSample.deleteMany({ where: { at: { lt: new Date(now - KEEP_DAYS * DAY_MS) } } });
    }
  } finally {
    flushing = false;
  }
}

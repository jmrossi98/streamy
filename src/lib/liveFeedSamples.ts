/**
 * Records what each live channel's provider feed is doing, every 30 s while
 * anyone watches live TV: the feed-side half of the Streaming tab's stream
 * reports (streamReportRules.ts). Before this, Dispatcharr's side of a stall
 * was only in its container log, gone after a restart and readable only from
 * mediabox.
 *
 * Driven by the presence heartbeat, like streamLoadHistory.ts: Streamy has no
 * scheduler, and a viewer's tab sends one every 20 s. Only while a heartbeat
 * says live TV is playing, or the last sample found a feed open -- so a
 * channel still closing is caught, and nobody watching costs nothing.
 */
import { prisma } from "./db";
import { isDispatcharrConfigured, listIptvAccountsCached, liveConnections } from "./dispatcharr";
import { cached } from "./ttlCache";

const SAMPLE_EVERY_MS = 30_000;
/** As long as the playback events they are read beside. */
const KEEP_DAYS = 14;
const DAY_MS = 24 * 60 * 60_000;

let lastSampleAt = 0;
let lastFoundFeeds = false;
let lastPruneAt = 0;
let running = false;

export async function maybeSampleLiveFeeds(livePlaying: boolean, now = Date.now()): Promise<void> {
  if (!livePlaying && !lastFoundFeeds) return;
  if (running || now - lastSampleAt < SAMPLE_EVERY_MS || !isDispatcharrConfigured()) return;
  lastSampleAt = now;
  running = true;
  try {
    const [connections, accounts] = await Promise.all([
      // The Viewers panel reads the same thing through the same short cache.
      cached("dispatcharr:connections", 5_000, liveConnections).catch(() => null),
      listIptvAccountsCached().catch(() => null),
    ]);
    lastFoundFeeds = !!connections && connections.length > 0;
    if (!connections || connections.length === 0) return;
    const lineById = new Map<number, { provider: string; line: string }>();
    for (const a of accounts ?? []) for (const l of a.lines) lineById.set(l.id, { provider: a.name, line: l.name });
    await prisma.liveFeedSample.createMany({
      data: connections.map((c) => ({
        at: new Date(now),
        channelName: c.channelName,
        provider: c.lineId != null ? (lineById.get(c.lineId)?.provider ?? null) : null,
        line: c.lineId != null ? (lineById.get(c.lineId)?.line ?? null) : null,
        lineId: c.lineId,
        state: c.state,
        speed: c.speed,
        kbps: c.kbps != null ? Math.round(c.kbps) : null,
        clients: c.clients,
        uptimeSeconds: c.uptimeSeconds != null ? Math.round(c.uptimeSeconds) : null,
      })),
    });
    if (now - lastPruneAt > DAY_MS) {
      lastPruneAt = now;
      await prisma.liveFeedSample.deleteMany({ where: { at: { lt: new Date(now - KEEP_DAYS * DAY_MS) } } }).catch(() => {});
    }
  } finally {
    running = false;
  }
}

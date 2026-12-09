/**
 * The Streaming tab's stream reports: every playback in a window, graded,
 * with the player's events and the feed's samples side by side. Server-only;
 * the reading of it is streamReportRules.ts.
 */
import { prisma } from "./db";
import { deviceLabel, type PlayingNow } from "./viewerActivityRules";
import { LIVE_MEDIA_PREFIX } from "./liveChannelStateRules";
import { isRealPlayback, streamReports, summarizeReports, type PlaybackReport, type ReportSession, type ReportSummary } from "./streamReportRules";

const DAY_MS = 24 * 60 * 60_000;

/** The tab's "playing now" as an event would name it (usePlaybackTelemetry playbackMedia), or null. */
function playingMedia(json: string | null): string | null {
  if (!json) return null;
  try {
    const p = JSON.parse(json) as Partial<PlayingNow>;
    return p.title ? `${p.kind === "live" ? LIVE_MEDIA_PREFIX : ""}${p.title}` : null;
  } catch {
    return null;
  }
}

/** Read this much before the window too, so a playback that began just before it is read whole. */
const LEAD_MS = 6 * 60 * 60_000;
const MAX_EVENTS = 20_000;
const MAX_REPORTS = 300;

export type StreamReportsView = {
  generatedAt: number;
  since: number;
  summary: ReportSummary;
  reports: PlaybackReport[];
  /** False when no feed sample exists yet in the window: the feed side isn't being recorded (or nobody watched live). */
  feedRecorded: boolean;
  /** When provider recording began (the first LiveFeedSample kept), or null before the first. */
  feedSince: number | null;
};

export async function getStreamReports(opts: { days: number; liveOnly: boolean; now?: number }): Promise<StreamReportsView> {
  const now = opts.now ?? Date.now();
  const since = now - Math.max(1, Math.min(14, opts.days)) * DAY_MS;
  const from = new Date(since - LEAD_MS);
  const [rows, samples, firstSample] = await Promise.all([
    prisma.playbackEvent.findMany({
      where: { at: { gte: from } },
      orderBy: { at: "asc" },
      take: MAX_EVENTS,
      select: { sessionId: true, userName: true, at: true, kind: true, media: true, detail: true, ms: true },
    }),
    prisma.liveFeedSample.findMany({ where: { at: { gte: from } }, orderBy: { at: "asc" } }),
    prisma.liveFeedSample.findFirst({ orderBy: { at: "asc" }, select: { at: true } }),
  ]);
  const requestRows = await prisma.streamRequestSample.findMany({
    where: { at: { gte: from } },
    select: { at: true, userName: true, kind: true, requests: true, cancelled: true },
  });
  const sessionIds = [...new Set(rows.map((r) => r.sessionId))];
  const sessionRows = sessionIds.length
    ? await prisma.viewerSession.findMany({
        where: { id: { in: sessionIds } },
        select: { id: true, userName: true, userAgent: true, lastSeenAt: true, playing: true, path: true },
      })
    : [];
  const sessions = new Map<string, ReportSession>(
    sessionRows.map((s) => [
      s.id,
      {
        id: s.id,
        userName: s.userName,
        device: deviceLabel(s.userAgent),
        lastSeenAt: s.lastSeenAt.getTime(),
        playingMedia: playingMedia(s.playing),
        path: s.path,
      },
    ])
  );

  const all = streamReports(
    rows.map((r) => ({ ...r, at: r.at.getTime() })),
    sessions,
    samples.map((s) => ({ ...s, at: s.at.getTime() })),
    now,
    requestRows.map((r) => ({ ...r, at: r.at.getTime() }))
  ).filter((r) => r.endedAt >= since && (!opts.liveOnly || r.live));

  return {
    generatedAt: now,
    since,
    summary: summarizeReports(all, since),
    reports: all.filter(isRealPlayback).slice(0, MAX_REPORTS),
    feedRecorded: samples.some((s) => s.at.getTime() >= since),
    feedSince: firstSample?.at.getTime() ?? null,
  };
}

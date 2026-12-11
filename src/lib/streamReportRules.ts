/**
 * How each playback went, from start to finish. Pure; streamReports.ts reads
 * the rows.
 *
 * Jake, 2026-12-01, after Ana's Sharks game: "a panel in the streaming tab
 * that gives me a summary of how well the stream performed, any stalls or
 * complete stoppages, just as much visibility into how it went as possible.
 * my main concern is that users are able to stream live tv with the best
 * performance possible." That evening took an hour of reading Streamy's
 * events, Dispatcharr's log and Jellyfin's transcode log side by side: two
 * stalls (1.1 s, then 5.8 s when the feed skipped ~8 s), and the tab closed
 * 26 s later. This puts the player's side and the feed's side of every
 * playback on one card.
 *
 * Player side: the events the players report (usePlaybackTelemetry.ts) --
 * start, playing (ms = time to the first picture), stall (ms = how long, sent
 * when it ends), error, retry, stop (ms = since start). One playback runs from
 * a start to its stop, to the next start in the same tab, or -- when the tab
 * closed and the stop never arrived -- to the tab's last heartbeat.
 *
 * Feed side: LiveFeedSample rows, Dispatcharr's view of the channel every
 * 30 s while it played (line, pull speed, bitrate, uptime).
 */
import { channelKey, LIVE_MEDIA_PREFIX, MIN_FAILED_TRY_MS } from "./liveChannelStateRules";
import { NOTICEABLE_STALL_MS, PLAYING_FRESH_MS, SWITCHED_BEFORE_PICTURE } from "./viewerActivityRules";
import { FEED_SLOW_SPEED, LONG_TUNE_MS } from "./onNowRules";
import { MAX_STALLS, STALL_WINDOW_MS } from "./liveStreamAlertRules";

export type ReportEvent = {
  sessionId: string;
  userName: string;
  at: number;
  kind: string;
  media: string;
  detail: string | null;
  ms: number | null;
};

export type ReportSession = {
  id: string;
  userName: string;
  device: string;
  lastSeenAt: number;
  /**
   * What the tab says it is playing now, as an event names it ("Live: ESPN"),
   * or null. A fresh tab playing something else ended the playback even when
   * its stop never arrived (2026-12-01: a channel left for another page read
   * "still playing, 22 m").
   */
  playingMedia?: string | null;
  /** The page the tab was last on: a live playback's tab that ended up off /live had left it. */
  path?: string | null;
};

export type FeedSample = {
  at: number;
  channelName: string;
  provider: string | null;
  line: string | null;
  state: string;
  speed: number | null;
  kbps: number | null;
  clients: number;
  uptimeSeconds: number | null;
};

/** How a playback ended. */
export type Ending =
  | "viewer" // the player stopped it: back, another page, the stop button
  | "switched" // another channel or title started in the same tab
  | "closed" // the tab went away without saying so (closed, slept, lost network)
  | "error" // it ended on an error the player didn't get past
  | "never-started" // no picture before it ended
  | "playing"; // still going

export type Grade = "smooth" | "minor" | "rough" | "failed";

export type PlaybackMark = {
  /** When it began (a stall's start, not when it was reported). */
  at: number;
  kind: "stall" | "error" | "retry" | "feed-slow" | "feed-reconnect";
  ms: number | null;
  detail: string | null;
};

export type FeedSummary = {
  /** "trex · Line 3", each line the feed used, in order. */
  lines: string[];
  samples: number;
  minSpeed: number | null;
  /** Samples where the feed pulled slower than live (speed under FEED_SLOW_SPEED). */
  slowSamples: number;
  /** The connection's uptime went backwards: Dispatcharr reconnected to the provider. */
  reconnects: number;
  /** Samples not "active": connecting, buffering, an error. */
  notActive: number;
  avgKbps: number | null;
  minKbps: number | null;
};

export type PlaybackReport = {
  key: string;
  sessionId: string;
  userName: string;
  device: string;
  media: string;
  live: boolean;
  /** The channel, for live playback. */
  channel: string | null;
  startedAt: number;
  /** False when the start fell before the window read: startedAt is then the first event seen. */
  startKnown: boolean;
  pictureAt: number | null;
  firstPictureMs: number | null;
  endedAt: number;
  ending: Ending;
  /** From the first picture to the end, stalls included. */
  watchedMs: number;
  /** Noticeable stalls only (NOTICEABLE_STALL_MS and up). */
  stalls: PlaybackMark[];
  /**
   * Freezes from 0.1 s up to a second: too short for `stalls`, but Ale's Drag
   * Race season 8 pauses (2026-12-07/08) were exactly these, four to seven
   * every ten minutes, and nothing counted them.
   */
  blips: number;
  /** Video frames the browser decoded and dropped while this played ("frames" events); null before it reported any. */
  frames: { dropped: number; total: number } | null;
  stallMs: number;
  longestStallMs: number;
  /** Share of the watched time spent stalled, 0-100. */
  rebufferPct: number;
  errors: PlaybackMark[];
  retries: PlaybackMark[];
  /** Ended this soon after a stall finished (or during one) -- likely gave up. */
  endedAfterStallMs: number | null;
  feed: FeedSummary | null;
  /** Feed-side moments worth a mark on the timeline. */
  feedMarks: PlaybackMark[];
  /**
   * Stream requests Streamy's proxy served this viewer for this kind of
   * title while it played, and how many the browser abandoned; null before
   * counting began (StreamRequestSample).
   */
  requests: { total: number; cancelled: number } | null;
  grade: Grade;
  /** Plain sentences, worst first; empty for a smooth playback. */
  problems: string[];
};

/** A playback that ended this soon after a stall reads as the viewer giving up on it. */
export const GAVE_UP_AFTER_STALL_MS = 60_000;
/** One stall this long is a stoppage in all but name. */
export const LONG_STALL_MS = 10_000;
/** Stalled for this share of the time is rough even when every stall was short. */
export const ROUGH_REBUFFER_PCT = 2;
/** Feed samples this close to a playback's ends still count as its own. */
const FEED_SLACK_MS = 30_000;

type Open = {
  sessionId: string;
  userName: string;
  media: string;
  startedAt: number;
  startKnown: boolean;
  pictureAt: number | null;
  firstPictureMs: number | null;
  stalls: PlaybackMark[];
  blips: number;
  framesDropped: number;
  framesTotal: number;
  errors: PlaybackMark[];
  retries: PlaybackMark[];
  lastErrorAt: number | null;
};

function open(e: ReportEvent, startKnown: boolean): Open {
  const startedAt = e.kind === "stop" && e.ms != null ? e.at - e.ms : e.at;
  return {
    sessionId: e.sessionId,
    userName: e.userName,
    media: e.media,
    startedAt,
    startKnown,
    pictureAt: null,
    firstPictureMs: null,
    stalls: [],
    blips: 0,
    framesDropped: 0,
    framesTotal: 0,
    errors: [],
    retries: [],
    lastErrorAt: null,
  };
}

function apply(p: Open, e: ReportEvent): void {
  if (e.kind === "playing") {
    if (p.pictureAt == null) {
      p.pictureAt = e.at;
      p.firstPictureMs = e.ms ?? (p.startKnown ? e.at - p.startedAt : null);
    }
    p.lastErrorAt = null; // got past it
  } else if (e.kind === "stall") {
    const ms = e.ms ?? 0;
    if (ms >= NOTICEABLE_STALL_MS) p.stalls.push({ at: e.at - ms, kind: "stall", ms, detail: e.detail });
    else if (ms >= MIN_BLIP_MS) p.blips++;
    if (p.pictureAt == null) p.pictureAt = Math.max(p.startedAt, e.at - ms); // it had played to be able to stall
  } else if (e.kind === "error") {
    p.errors.push({ at: e.at, kind: "error", ms: null, detail: e.detail });
    p.lastErrorAt = e.at;
  } else if (e.kind === "frames") {
    const m = /^(\d+)\/(\d+)$/.exec(e.detail ?? "");
    if (m) {
      p.framesDropped += Number(m[1]);
      p.framesTotal += Number(m[2]);
    }
  } else if (e.kind === "retry") {
    p.retries.push({ at: e.at, kind: "retry", ms: null, detail: e.detail });
  } else if (e.kind === "stop" && e.detail == null && p.pictureAt == null) {
    // A stop with no detail is one that had played (usePlaybackTelemetry);
    // its "playing" fell before the window read.
    p.pictureAt = p.startedAt;
  }
}

/**
 * Splits each tab's events into playbacks. `now` decides whether one with no
 * end yet is still playing (its tab heard from within PLAYING_FRESH_MS) or
 * ended when the tab went quiet.
 */
export function buildPlaybacks(
  events: ReportEvent[],
  sessions: Map<string, ReportSession>,
  now: number
): { p: Open; endedAt: number; ending: Ending }[] {
  const bySession = new Map<string, ReportEvent[]>();
  for (const e of events) {
    const list = bySession.get(e.sessionId) ?? [];
    list.push(e);
    bySession.set(e.sessionId, list);
  }
  const out: { p: Open; endedAt: number; ending: Ending }[] = [];
  for (const [sessionId, list] of bySession) {
    list.sort((a, b) => a.at - b.at);
    let cur: Open | null = null;
    const close = (at: number, how: "stop" | "switched", stopDetail: string | null = null) => {
      if (!cur) return;
      let ending: Ending;
      if (cur.lastErrorAt != null) ending = "error";
      else if (cur.pictureAt == null) {
        const quickFlip = stopDetail === SWITCHED_BEFORE_PICTURE || how === "switched";
        ending = quickFlip && at - cur.startedAt < MIN_FAILED_TRY_MS ? "switched" : "never-started";
      } else ending = how === "stop" ? "viewer" : "switched";
      out.push({ p: cur, endedAt: at, ending });
      cur = null;
    };
    for (const e of list) {
      if (e.kind === "start") {
        close(e.at, "switched");
        cur = open(e, true);
        continue;
      }
      if (!cur || cur.media !== e.media) {
        // A playback begun before the window read, or one whose start was lost.
        close(e.at, "switched");
        cur = open(e, false);
        if (e.kind === "stop") {
          apply(cur, e);
          close(e.at, "stop", e.detail);
          continue;
        }
      }
      apply(cur, e);
      if (e.kind === "stop") close(e.at, "stop", e.detail);
    }
    if (cur) {
      const open_: Open = cur;
      const session = sessions.get(sessionId);
      const lastSeen = session?.lastSeenAt ?? list[list.length - 1].at;
      const lastEvent = list[list.length - 1].at;
      const fresh = now - lastSeen < PLAYING_FRESH_MS;
      // The tab is on something else now -- another title, or (for live TV)
      // a page that isn't a channel or game: it ended, its stop lost. When is
      // unknown; its last event is the latest it is known to have run.
      // 2026-12-01: a 37 s Sharks tune read "23 m, tab closed" because that
      // tab sat on an admin page until it went quiet.
      const otherTitle = session?.playingMedia != null && session.playingMedia !== open_.media;
      const leftLive = open_.media.startsWith(LIVE_MEDIA_PREFIX) && session?.path != null && !session.path.startsWith("/live");
      const movedOn =
        (fresh && session?.playingMedia !== undefined && session.playingMedia !== open_.media) || (!fresh && (otherTitle || leftLive));
      const endedAt = movedOn ? lastEvent : fresh ? now : Math.max(lastSeen, lastEvent);
      let ending: Ending = movedOn ? "viewer" : fresh ? "playing" : "closed";
      if (!fresh || movedOn) {
        if (open_.lastErrorAt != null) ending = "error";
        else if (open_.pictureAt == null) ending = "never-started";
      }
      out.push({ p: open_, endedAt, ending });
    }
  }
  return out;
}

/** The feed samples for one live playback: the same channel, within its run. */
export function feedFor(channel: string, startedAt: number, endedAt: number, samples: FeedSample[]): FeedSample[] {
  const key = channelKey(channel);
  return samples
    .filter((s) => s.at >= startedAt - FEED_SLACK_MS && s.at <= endedAt + FEED_SLACK_MS && channelKey(s.channelName) === key)
    .sort((a, b) => a.at - b.at);
}

export function summarizeFeed(samples: FeedSample[]): { summary: FeedSummary | null; marks: PlaybackMark[] } {
  if (samples.length === 0) return { summary: null, marks: [] };
  const lines: string[] = [];
  const marks: PlaybackMark[] = [];
  let reconnects = 0;
  let slow = 0;
  let notActive = 0;
  let minSpeed: number | null = null;
  const kbps: number[] = [];
  samples.forEach((s, i) => {
    const label = [s.provider, s.line].filter(Boolean).join(" · ");
    if (label && lines[lines.length - 1] !== label) lines.push(label);
    if (s.state !== "active") notActive++;
    if (s.speed != null) {
      minSpeed = minSpeed == null ? s.speed : Math.min(minSpeed, s.speed);
      if (s.speed < FEED_SLOW_SPEED && s.state === "active") {
        slow++;
        marks.push({ at: s.at, kind: "feed-slow", ms: null, detail: `feed at ${s.speed.toFixed(2)}x` });
      }
    }
    if (s.kbps != null && s.kbps > 0) kbps.push(s.kbps);
    const prev = samples[i - 1];
    if (prev && prev.uptimeSeconds != null && s.uptimeSeconds != null && s.uptimeSeconds + 5 < prev.uptimeSeconds) {
      reconnects++;
      marks.push({ at: s.at, kind: "feed-reconnect", ms: null, detail: "feed reconnected" });
    }
  });
  return {
    summary: {
      lines,
      samples: samples.length,
      minSpeed,
      slowSamples: slow,
      reconnects,
      notActive,
      avgKbps: kbps.length ? Math.round(kbps.reduce((a, b) => a + b, 0) / kbps.length) : null,
      minKbps: kbps.length ? Math.min(...kbps) : null,
    },
    marks,
  };
}

/** The most stalls inside any STALL_WINDOW_MS. */
function worstStallBurst(stalls: PlaybackMark[]): number {
  let worst = 0;
  for (let i = 0; i < stalls.length; i++) {
    let n = 0;
    for (let j = i; j < stalls.length && stalls[j].at - stalls[i].at <= STALL_WINDOW_MS; j++) n++;
    worst = Math.max(worst, n);
  }
  return worst;
}

const secs = (ms: number) => (ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`);

/** One minute of proxy request counts (StreamRequestSample). */
export type RequestSample = { at: number; userName: string; kind: string; requests: number; cancelled: number };

/** Dropped frames: graded once this many have been counted, minor at this share, rough at that. */
export const MIN_FRAMES_GRADED = 1000;
export const NOTABLE_DROPPED_PCT = 2;
export const ROUGH_DROPPED_PCT = 5;
/** A freeze shorter than this is noise (the player's own 0-30 ms waits). */
export const MIN_BLIP_MS = 100;
/** Short freezes per ten minutes watched worth a mention, and that make a playback rough. Ale's Drag Race S8 ran 3.6-7.3. */
export const NOTABLE_BLIPS_PER_10_MIN = 1;
export const ROUGH_BLIPS_PER_10_MIN = 3;

/** The proxy kind a playback's requests are counted under. */
function requestKindMatches(media: string, kind: string): boolean {
  if (media.startsWith(LIVE_MEDIA_PREFIX)) return kind === "live";
  if (/ S\d+E\d+$/.test(media)) return kind === "episode";
  return kind === "movie" || kind === "recording";
}

/** The request counts that fall within one playback: same viewer, same kind, minutes it overlapped. */
export function requestsFor(
  userName: string,
  media: string,
  startedAt: number,
  endedAt: number,
  samples: RequestSample[]
): { total: number; cancelled: number } | null {
  const from = Math.floor(startedAt / 60_000) * 60_000;
  let total = 0;
  let cancelled = 0;
  let seen = false;
  for (const s of samples) {
    if (s.userName !== userName || s.at < from || s.at > endedAt || !requestKindMatches(media, s.kind)) continue;
    seen = true;
    total += s.requests;
    cancelled += s.cancelled;
  }
  return seen ? { total, cancelled } : null;
}

export function gradePlayback(r: Omit<PlaybackReport, "grade" | "problems">): { grade: Grade; problems: string[] } {
  const problems: string[] = [];
  let grade: Grade = "smooth";
  const worse = (g: Grade) => {
    const order: Grade[] = ["smooth", "minor", "rough", "failed"];
    if (order.indexOf(g) > order.indexOf(grade)) grade = g;
  };

  if (r.ending === "never-started") {
    worse("failed");
    problems.push(`Never showed a picture (gave up after ${secs(r.endedAt - r.startedAt)})`);
  }
  if (r.ending === "error") {
    worse("failed");
    const last = r.errors[r.errors.length - 1];
    problems.push(`Stopped on an error${last?.detail ? `: ${last.detail}` : ""}`);
  }
  if (r.endedAfterStallMs != null) {
    worse("rough");
    problems.push(
      r.endedAfterStallMs === 0
        ? "Ended while stalled"
        : `${r.ending === "closed" ? "Tab closed" : "Stopped"} ${secs(r.endedAfterStallMs)} after a stall`
    );
  }
  if (r.stalls.length > 0) {
    worse("minor");
    if (r.longestStallMs >= LONG_STALL_MS || r.rebufferPct >= ROUGH_REBUFFER_PCT || worstStallBurst(r.stalls) >= MAX_STALLS) worse("rough");
    problems.push(
      `${r.stalls.length} stall${r.stalls.length === 1 ? "" : "s"}, ${secs(r.stallMs)} in all` +
        (r.stalls.length > 1 ? ` (longest ${secs(r.longestStallMs)})` : "") +
        (r.rebufferPct >= 0.1 ? ` · ${r.rebufferPct.toFixed(1)}% of the time` : "")
    );
  }
  if (r.retries.length > 0) {
    worse("rough");
    problems.push(`Player re-tuned ${r.retries.length}×${r.retries[0].detail ? ` (${r.retries[0].detail})` : ""}`);
  }
  if (r.errors.length > 0 && r.ending !== "error") {
    worse("minor");
    problems.push(`${r.errors.length} error${r.errors.length === 1 ? "" : "s"} it recovered from`);
  }
  if (r.firstPictureMs != null && r.firstPictureMs >= LONG_TUNE_MS) {
    worse("minor");
    problems.push(`Slow start: ${secs(r.firstPictureMs)} to the first picture`);
  }
  if (r.frames && r.frames.total >= MIN_FRAMES_GRADED) {
    const share = (r.frames.dropped / r.frames.total) * 100;
    if (share >= NOTABLE_DROPPED_PCT) {
      worse(share >= ROUGH_DROPPED_PCT ? "rough" : "minor");
      problems.push(`Dropped ${share.toFixed(1)}% of video frames (a stuttering picture, not a stall)`);
    }
  }
  // Abandoned requests are shown, not graded: Safari cancels dozens a minute
  // even on a file that plays fine (2026-12-08, after the Drag Race fix).
  const tenMinutes = r.watchedMs / 600_000;
  if (r.blips > 0 && tenMinutes > 0) {
    const rate = r.blips / tenMinutes;
    if (rate >= NOTABLE_BLIPS_PER_10_MIN) {
      worse(rate >= ROUGH_BLIPS_PER_10_MIN ? "rough" : "minor");
      problems.push(`${r.blips} short freeze${r.blips === 1 ? "" : "s"} under a second (${rate.toFixed(1)} every 10 min)`);
    }
  }
  if (r.feed) {
    if (r.feed.reconnects > 0) {
      worse("minor");
      problems.push(`Feed reconnected to the provider ${r.feed.reconnects}×`);
    }
    if (r.feed.slowSamples > 0) {
      worse("minor");
      problems.push(`Feed fell behind live (down to ${r.feed.minSpeed?.toFixed(2)}x)`);
    }
  }
  return { grade, problems };
}

/** Every playback in the events, newest first, graded. */
export function streamReports(
  events: ReportEvent[],
  sessions: Map<string, ReportSession>,
  samples: FeedSample[],
  now: number,
  requestSamples: RequestSample[] = []
): PlaybackReport[] {
  return buildPlaybacks(events, sessions, now)
    .map(({ p, endedAt, ending }) => {
      const live = p.media.startsWith(LIVE_MEDIA_PREFIX);
      const channel = live ? p.media.slice(LIVE_MEDIA_PREFIX.length).trim() : null;
      const watchedMs = p.pictureAt != null ? Math.max(0, endedAt - p.pictureAt) : 0;
      const stallMs = p.stalls.reduce((n, s) => n + (s.ms ?? 0), 0);
      const lastStall = p.stalls[p.stalls.length - 1];
      const lastStallEnd = lastStall ? lastStall.at + (lastStall.ms ?? 0) : null;
      const endedAfterStallMs =
        (ending === "closed" || ending === "viewer") && lastStallEnd != null && endedAt - lastStallEnd <= GAVE_UP_AFTER_STALL_MS
          ? Math.max(0, endedAt - lastStallEnd)
          : null;
      const { summary: feed, marks: feedMarks } = channel ? summarizeFeed(feedFor(channel, p.startedAt, endedAt, samples)) : { summary: null, marks: [] };
      const base = {
        key: `${p.sessionId}:${p.startedAt}`,
        sessionId: p.sessionId,
        userName: sessions.get(p.sessionId)?.userName ?? p.userName,
        device: sessions.get(p.sessionId)?.device ?? "",
        media: p.media,
        live,
        channel,
        startedAt: p.startedAt,
        startKnown: p.startKnown,
        pictureAt: p.pictureAt,
        firstPictureMs: p.firstPictureMs,
        endedAt,
        ending,
        watchedMs,
        stalls: p.stalls,
        blips: p.blips,
        frames: p.framesTotal > 0 ? { dropped: p.framesDropped, total: p.framesTotal } : null,
        stallMs,
        longestStallMs: p.stalls.reduce((n, s) => Math.max(n, s.ms ?? 0), 0),
        rebufferPct: watchedMs > 0 ? Math.min(100, (stallMs / watchedMs) * 100) : 0,
        errors: p.errors,
        retries: p.retries,
        endedAfterStallMs,
        feed,
        feedMarks,
        requests: requestsFor(sessions.get(p.sessionId)?.userName ?? p.userName, p.media, p.startedAt, endedAt, requestSamples),
      };
      return { ...base, ...gradePlayback(base) };
    })
    .sort((a, b) => b.startedAt - a.startedAt);
}

export type ReportSummary = {
  playbacks: number;
  watchedMs: number;
  stallCount: number;
  stallMs: number;
  rebufferPct: number;
  medianFirstPictureMs: number | null;
  /** Ended without a picture, or on an error. */
  failed: number;
  /** Ended right after (or during) a stall. */
  gaveUp: number;
  byGrade: Record<Grade, number>;
};

/** Quick channel flips (ended "switched" without a picture) are left out: they are surfing, not playback. */
export function isRealPlayback(r: PlaybackReport): boolean {
  return !(r.ending === "switched" && r.pictureAt == null);
}

/**
 * Totals over the real playbacks. With `since`, watched time is counted from
 * then on: a tab left playing all night started before the window, and its
 * whole run is not this window's.
 */
export function summarizeReports(reports: PlaybackReport[], since?: number): ReportSummary {
  const real = reports.filter(isRealPlayback);
  const inWindow = (r: PlaybackReport) =>
    since == null || r.pictureAt == null ? r.watchedMs : Math.max(0, r.endedAt - Math.max(r.pictureAt, since));
  const firsts = real
    .map((r) => r.firstPictureMs)
    .filter((ms): ms is number => ms != null)
    .sort((a, b) => a - b);
  const watchedMs = real.reduce((n, r) => n + inWindow(r), 0);
  const stallMs = real.reduce((n, r) => n + r.stallMs, 0);
  const byGrade: Record<Grade, number> = { smooth: 0, minor: 0, rough: 0, failed: 0 };
  for (const r of real) byGrade[r.grade]++;
  return {
    playbacks: real.length,
    watchedMs,
    stallCount: real.reduce((n, r) => n + r.stalls.length, 0),
    stallMs,
    rebufferPct: watchedMs > 0 ? (stallMs / watchedMs) * 100 : 0,
    medianFirstPictureMs: firsts.length ? firsts[Math.floor((firsts.length - 1) / 2)] : null,
    failed: real.filter((r) => r.ending === "never-started" || r.ending === "error").length,
    gaveUp: real.filter((r) => r.endedAfterStallMs != null).length,
    byGrade,
  };
}

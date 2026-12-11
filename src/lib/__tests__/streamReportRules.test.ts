import { describe, expect, it } from "vitest";
import {
  buildPlaybacks,
  isRealPlayback,
  streamReports,
  summarizeFeed,
  summarizeReports,
  type FeedSample,
  type ReportEvent,
  type ReportSession,
} from "../streamReportRules";

const T = (hms: string) => Date.parse(`2026-12-02T${hms}Z`);
const ev = (hms: string, kind: string, media: string, ms: number | null = null, detail: string | null = null, sessionId = "ana"): ReportEvent => ({
  sessionId,
  userName: sessionId === "ana" ? "Ana" : "jaker",
  at: T(hms),
  kind,
  media,
  detail,
  ms,
});

// Ana, 2026-12-01 evening (UTC next day): Monumental for 14 s, then the
// Sharks game -- two stalls, then the tab closed without a stop.
const ANA: ReportEvent[] = [
  ev("00:45:34", "start", "Live: MONUMENTAL SPORTS NETWORK HD"),
  ev("00:45:39", "playing", "Live: MONUMENTAL SPORTS NETWORK HD", 5200),
  ev("00:45:48", "stop", "Live: MONUMENTAL SPORTS NETWORK HD", 14686),
  ev("00:46:39", "start", "Live: NHL SAN JOSE SHARKS"),
  ev("00:46:44", "playing", "Live: NHL SAN JOSE SHARKS", 4713),
  ev("00:49:04", "stall", "Live: NHL SAN JOSE SHARKS", 1102),
  ev("00:52:29", "stall", "Live: NHL SAN JOSE SHARKS", 5795),
];
const sessions = new Map<string, ReportSession>([
  ["ana", { id: "ana", userName: "Ana", device: "Chrome on Mac", lastSeenAt: T("00:52:55") }],
  ["jake", { id: "jake", userName: "jaker", device: "Chrome on Windows", lastSeenAt: T("01:43:00") }],
]);
const NOW = T("01:43:25");

const feed = (hms: string, over: Partial<FeedSample> = {}): FeedSample => ({
  at: T(hms),
  channelName: "NHL SAN JOSE SHARKS",
  provider: "trex",
  line: "trex Default",
  state: "active",
  speed: 1.0,
  kbps: 6200,
  clients: 1,
  uptimeSeconds: Math.round((T(hms) - T("00:46:40")) / 1000),
  ...over,
});

describe("streamReports", () => {
  it("reads Ana's game: two stalls, then the tab closed 26 s after the second", () => {
    const [sharks, monumental] = streamReports(ANA, sessions, [], NOW);
    expect(monumental.channel).toBe("MONUMENTAL SPORTS NETWORK HD");
    expect(monumental.ending).toBe("viewer");
    expect(monumental.grade).toBe("smooth");

    expect(sharks.channel).toBe("NHL SAN JOSE SHARKS");
    expect(sharks.ending).toBe("closed");
    expect(sharks.endedAt).toBe(T("00:52:55"));
    expect(sharks.firstPictureMs).toBe(4713);
    expect(sharks.stalls.map((s) => s.ms)).toEqual([1102, 5795]);
    expect(sharks.stalls[1].at).toBe(T("00:52:29") - 5795); // when it began, not when it was reported
    expect(sharks.stallMs).toBe(6897);
    expect(sharks.endedAfterStallMs).toBe(26_000);
    expect(sharks.grade).toBe("rough");
    expect(sharks.problems[0]).toBe("Tab closed 26 s after a stall");
    expect(sharks.problems[1]).toMatch(/^2 stalls, 6.9 s in all \(longest 5.8 s\) · 1.9% of the time$/);
  });

  it("says a playback is still going while its tab is fresh", () => {
    const r = streamReports([ev("01:39:03", "start", "Live: NHL SAN JOSE SHARKS", null, null, "jake"), ev("01:39:08", "playing", "Live: NHL SAN JOSE SHARKS", 4609, null, "jake")], sessions, [], NOW);
    expect(r[0].ending).toBe("playing");
    expect(r[0].endedAt).toBe(NOW);
    expect(r[0].grade).toBe("smooth");
  });

  it("ends a playback whose stop was lost once the fresh tab is on something else", () => {
    const moved = new Map(sessions);
    moved.set("jake", { ...sessions.get("jake")!, playingMedia: "How To with John Wilson S2E1" });
    const events = [ev("01:39:03", "start", "Live: NHL SAN JOSE SHARKS", null, null, "jake"), ev("01:39:08", "playing", "Live: NHL SAN JOSE SHARKS", 4609, null, "jake")];
    const [r] = streamReports(events, moved, [], NOW);
    expect(r.ending).toBe("viewer");
    expect(r.endedAt).toBe(T("01:39:08"));
    moved.set("jake", { ...sessions.get("jake")!, playingMedia: "Live: NHL SAN JOSE SHARKS" });
    expect(streamReports(events, moved, [], NOW)[0].ending).toBe("playing");
  });

  it("ends a live playback at its last event once its quiet tab had left /live", () => {
    const later = new Map(sessions);
    // 8:39 Sharks for 37 s, then the tab sat on an admin page until 9:02.
    later.set("jake", { ...sessions.get("jake")!, lastSeenAt: T("02:02:00"), playingMedia: null, path: "/admin/security" });
    const events = [ev("01:39:03", "start", "Live: NHL SAN JOSE SHARKS", null, null, "jake"), ev("01:39:08", "playing", "Live: NHL SAN JOSE SHARKS", 4609, null, "jake")];
    const [r] = streamReports(events, later, [], T("02:30:00"));
    expect(r.ending).toBe("viewer");
    expect(r.endedAt).toBe(T("01:39:08"));
    // Ana's tab was still on the channel when it closed: that one ran to its last heartbeat.
    const ana = new Map(sessions);
    ana.set("ana", { ...sessions.get("ana")!, playingMedia: null, path: "/live/4cd66608cce25f5b0776250517fd1d3e" });
    expect(streamReports(ANA, ana, [], NOW)[0].endedAt).toBe(T("00:52:55"));
  });

  it("fails a tune that never showed a picture, and keeps a quick flip out of the totals", () => {
    const events = [
      ev("01:00:00", "start", "Live: CW 36", null, null, "jake"),
      ev("01:00:03", "stop", "Live: CW 36", 3000, "switched before the picture started", "jake"),
      ev("01:00:04", "start", "Live: FOX 29", null, null, "jake"),
      ev("01:00:20", "error", "Live: FOX 29", null, "manifest load error", "jake"),
      ev("01:00:35", "stop", "Live: FOX 29", 31_000, "stopped before the picture started", "jake"),
    ];
    const r = streamReports(events, sessions, [], NOW);
    const fox = r.find((x) => x.channel === "FOX 29")!;
    const cw = r.find((x) => x.channel === "CW 36")!;
    expect(fox.ending).toBe("error");
    expect(fox.grade).toBe("failed");
    expect(fox.problems[0]).toBe("Stopped on an error: manifest load error");
    expect(cw.ending).toBe("switched");
    expect(isRealPlayback(cw)).toBe(false);
    expect(summarizeReports(r)).toMatchObject({ playbacks: 1, failed: 1 });
  });

  it("counts a playback begun before the window from its stop's duration", () => {
    const [r] = buildPlaybacks([ev("00:44:44", "stop", "East of Eden S1E1", 27_610_926)], sessions, NOW);
    expect(r.p.startKnown).toBe(false);
    expect(r.p.startedAt).toBe(T("00:44:44") - 27_610_926);
    expect(r.ending).toBe("viewer"); // a stop with no detail had played
    expect(r.p.pictureAt).toBe(r.p.startedAt);
  });

  it("counts only the window's share of a playback that began before it", () => {
    const r = streamReports([ev("00:44:44", "stop", "East of Eden S1E1", 27_610_926)], sessions, [], NOW);
    expect(summarizeReports(r, T("00:00:00")).watchedMs).toBe(T("00:44:44") - T("00:00:00"));
  });

  it("ignores sub-second blips", () => {
    const [r] = streamReports(
      [ev("01:00:00", "start", "Frieren S1E29", null, null, "jake"), ev("01:00:02", "playing", "Frieren S1E29", 2000, null, "jake"), ev("01:05:00", "stall", "Frieren S1E29", 400, null, "jake"), ev("01:20:00", "stop", "Frieren S1E29", 1_200_000, null, "jake")],
      sessions,
      [],
      NOW
    );
    expect(r.stalls).toEqual([]);
    expect(r.grade).toBe("smooth");
  });
});

describe("the feed side", () => {
  it("puts the line, speed and bitrate on the playback and marks a reconnect", () => {
    const samples = [
      feed("00:47:00"),
      feed("00:47:30", { speed: 0.82 }),
      feed("00:48:00", { uptimeSeconds: 3, line: "Line 3" }),
      feed("00:48:30", { channelName: "CW 36" }), // another channel
      feed("01:30:00"), // long after
    ];
    const [sharks] = streamReports(ANA, sessions, samples, NOW);
    expect(sharks.feed).toMatchObject({ lines: ["trex · trex Default", "trex · Line 3"], samples: 3, slowSamples: 1, reconnects: 1, minSpeed: 0.82, avgKbps: 6200 });
    expect(sharks.feedMarks.map((m) => m.kind)).toEqual(["feed-slow", "feed-reconnect"]);
    expect(sharks.problems).toContain("Feed reconnected to the provider 1×");
    expect(sharks.problems).toContain("Feed fell behind live (down to 0.82x)");
  });

  it("is empty without samples", () => {
    expect(summarizeFeed([])).toEqual({ summary: null, marks: [] });
  });
});

describe("summarizeReports", () => {
  it("totals the real playbacks", () => {
    const s = summarizeReports(streamReports(ANA, sessions, [], NOW));
    expect(s.playbacks).toBe(2);
    expect(s.stallCount).toBe(2);
    expect(s.gaveUp).toBe(1);
    expect(s.medianFirstPictureMs).toBe(4713);
    expect(s.byGrade).toEqual({ smooth: 1, minor: 0, rough: 1, failed: 0 });
  });
});

describe("short freezes and abandoned requests", () => {
  // Ale, Drag Race S8E8 on 2026-12-08: 44 freezes of ~0.5 s in an hour, no stall of a second.
  const drag = (blips: number[]) => [
    ev("17:55:00", "start", "RuPaul's Drag Race S8E8"),
    ev("17:55:03", "playing", "RuPaul's Drag Race S8E8", 3000),
    ...blips.map((ms, i) => ev(`18:${String(10 + i).padStart(2, "0")}:00`, "stall", "RuPaul's Drag Race S8E8", ms)),
    ev("18:55:03", "stop", "RuPaul's Drag Race S8E8", 3_603_000),
  ];
  const minute = (hms: string, kind: string, requests: number, cancelled: number, userName = "Ana") => ({ at: T(hms), userName, kind, requests, cancelled });

  it("counts freezes under a second and grades them by how often they come", () => {
    const [r] = streamReports(drag(Array(44).fill(520)), sessions, [], NOW);
    expect(r.stalls).toEqual([]);
    expect(r.blips).toBe(44);
    expect(r.grade).toBe("rough");
    expect(r.problems[0]).toBe("44 short freezes under a second (7.3 every 10 min)");
  });

  it("ignores the player's own few-millisecond waits and a rare freeze", () => {
    expect(streamReports(drag([0, 2, 28, 19]), sessions, [], NOW)[0].blips).toBe(0);
    const [rare] = streamReports(drag([500, 480]), sessions, [], NOW);
    expect(rare.blips).toBe(2);
    expect(rare.grade).toBe("smooth");
  });

  it("shows abandoned requests without grading on them -- Safari abandons plenty on a fine file", () => {
    const samples = [minute("17:55:00", "episode", 900, 880), minute("18:30:00", "episode", 2000, 1681), minute("18:31:00", "live", 50, 49), minute("18:32:00", "episode", 99, 99, "jaker")];
    const [r] = streamReports(drag([]), sessions, [], NOW, samples);
    expect(r.requests).toEqual({ total: 2900, cancelled: 2561 });
    expect(r.grade).toBe("smooth");
    expect(streamReports(drag([]), sessions, [], NOW)[0].requests).toBeNull();
  });
});

describe("dropped frames", () => {
  const play = (frames: string[]) => [
    ev("20:00:00", "start", "RuPaul's Drag Race All Stars S2E4"),
    ev("20:00:02", "playing", "RuPaul's Drag Race All Stars S2E4", 2000),
    ...frames.map((f, i) => ev(`20:${String(5 * (i + 1)).padStart(2, "0")}:00`, "frames", "RuPaul's Drag Race All Stars S2E4", Number(f.split("/")[0]), f)),
    ev("20:45:00", "stop", "RuPaul's Drag Race All Stars S2E4", 2_700_000),
  ];

  it("adds up the player's frame reports and flags a stuttering picture with no stall", () => {
    const [r] = streamReports(play(["400/9000", "500/9000", "50/9000"]), sessions, [], NOW);
    expect(r.frames).toEqual({ dropped: 950, total: 27000 });
    expect(r.stalls).toEqual([]);
    expect(r.grade).toBe("minor");
    expect(r.problems[0]).toBe("Dropped 3.5% of video frames (a stuttering picture, not a stall)");
  });

  it("leaves a clean picture and a short sample alone", () => {
    expect(streamReports(play(["10/9000"]), sessions, [], NOW)[0].grade).toBe("smooth");
    expect(streamReports(play(["100/300"]), sessions, [], NOW)[0].grade).toBe("smooth");
    expect(streamReports(play([]), sessions, [], NOW)[0].frames).toBeNull();
  });
});

import { describe, expect, it } from "vitest";
import {
  countGrabEvents,
  FRESHNESS_LIMITS_MINUTES,
  freshnessVerdict,
  regrabVerdict,
  REGRAB_LOOP_THRESHOLD,
  searchVerdict,
  stuckImportVerdict,
  STUCK_IMPORT_MINUTES,
  summarise,
} from "../healthProbeRules";

/**
 * Each of these encodes a failure that actually happened and that nothing
 * reported at the time. They are thresholds, so the risk is not that they
 * break loudly -- it is that someone widens one to silence a noisy alert and
 * turns the probe into decoration.
 */
describe("freshnessVerdict", () => {
  it("passes a file written within its limit", () => {
    const v = freshnessVerdict("metrics-24h.json", 5);
    expect(v.status).toBe("pass");
  });

  it("fails a file that stopped advancing", () => {
    // The real incident: metrics-sample.sh failed for nine hours while the
    // file kept being served with HTTP 200. Every reachability check passed.
    const v = freshnessVerdict("metrics-24h.json", 9 * 60);
    expect(v.status).toBe("fail");
    expect(v.detail).toContain("9h");
  });

  it("treats an unreadable timestamp as a failure, not a pass", () => {
    // A missing generatedAt is how a truncated or half-written file presents.
    expect(freshnessVerdict("metrics-24h.json", null).status).toBe("fail");
  });

  it("skips an artifact with no limit defined rather than inventing one", () => {
    expect(freshnessVerdict("not-a-real-file.json", 10).status).toBe("skip");
  });

  it("gives hand-published artifacts far longer than cron-published ones", () => {
    // docs-index is rebuilt by hand; metrics every five minutes. One limit
    // for both would either page on the first or never fire on the second.
    expect(FRESHNESS_LIMITS_MINUTES["docs-index.json"]).toBeGreaterThan(
      FRESHNESS_LIMITS_MINUTES["metrics-24h.json"] * 100
    );
  });
});

describe("stuckImportVerdict", () => {
  it("passes when nothing is waiting", () => {
    expect(stuckImportVerdict([]).status).toBe("pass");
  });

  it("ignores an import that is merely recent", () => {
    // A cross-filesystem copy of a large file takes minutes; firing on that
    // would make the probe useless within a week.
    const v = stuckImportVerdict([{ title: "x", ageMinutes: STUCK_IMPORT_MINUTES - 1 }]);
    expect(v.status).toBe("pass");
  });

  it("fails on a download wedged past the limit and names it", () => {
    // Two Gurren Lagann films sat in importPending indefinitely because
    // fansub names carry no SxxExx. Sonarr reported healthy throughout.
    const v = stuckImportVerdict([
      { title: "[Commie] Gurren Lagann The Movie", ageMinutes: 400 },
      { title: "recent", ageMinutes: 2 },
    ]);
    expect(v.status).toBe("fail");
    expect(v.detail).toContain("Gurren Lagann");
    expect(v.detail).toContain("1 stuck");
  });
});

describe("regrabVerdict", () => {
  it("passes when nothing repeats", () => {
    expect(regrabVerdict({ "a release": 1, "another": 2 }).status).toBe("pass");
  });

  it("fails once a release repeats past the threshold", () => {
    // The healer bug produced grabs twenty seconds apart and 542 history
    // records; what reached a human was a download resetting from 44% to 7%.
    const v = regrabVerdict({ "looping release": REGRAB_LOOP_THRESHOLD });
    expect(v.status).toBe("fail");
    expect(v.detail).toContain("looping release");
  });

  it("reports the worst offender first", () => {
    const v = regrabVerdict({ mild: 3, worst: 40 });
    expect(v.detail.indexOf("worst")).toBeLessThan(v.detail.indexOf("mild"));
  });
});

describe("searchVerdict", () => {
  it("fails on zero results for a title every indexer carries", () => {
    // Reachable indexers producing nothing is what a dead API key or a
    // blocked exit IP looks like, and no status row shows it.
    expect(searchVerdict("The Matrix", 0).status).toBe("fail");
  });

  it("fails when the search did not complete", () => {
    expect(searchVerdict("The Matrix", null).status).toBe("fail");
  });

  it("passes on any usable result", () => {
    expect(searchVerdict("The Matrix", 1).status).toBe("pass");
  });
});

describe("summarise", () => {
  const ok = { id: "a", name: "A", status: "pass" as const, detail: "" };
  const bad = { id: "b", name: "B", status: "fail" as const, detail: "" };
  const na = { id: "c", name: "C", status: "skip" as const, detail: "" };

  it("counts only probes that ran", () => {
    // A skipped probe is not a passing one; counting it would report
    // "3/3 passed" on a box with two integrations unconfigured.
    const s = summarise([ok, ok, na]);
    expect(s.success).toBe(true);
    expect(s.summary).toBe("2/2 probes passed");
  });

  it("fails the run and names the failures", () => {
    const s = summarise([ok, bad]);
    expect(s.success).toBe(false);
    expect(s.summary).toContain("B");
  });
});

describe("countGrabEvents", () => {
  it("counts a season pack's per-episode records as one grab", () => {
    const at = "2026-09-28T13:45:12.1234567Z";
    const pack = Array.from({ length: 6 }, () => ({ sourceTitle: "Show.S02.Complete.1080p", date: at }));
    expect(countGrabEvents(pack)).toEqual({ "Show.S02.Complete.1080p": 1 });
  });

  it("still counts the same release grabbed at different times", () => {
    const loop = ["13:00:01", "13:00:21", "13:00:41"].map((t) => ({
      sourceTitle: "Movie.2020.1080p",
      date: `2026-09-28T${t}Z`,
    }));
    expect(countGrabEvents(loop)).toEqual({ "Movie.2020.1080p": 3 });
  });
});

describe("pickAutomaticIndexers", () => {
  it("keeps enabled indexers in automatic-search profiles that are not benched", async () => {
    const { pickAutomaticIndexers } = await import("../healthProbeRules");
    const indexers = [
      { id: 1, enable: true, appProfileId: 1 },
      { id: 2, enable: true, appProfileId: 2 }, // interactive only (deep search)
      { id: 3, enable: false, appProfileId: 1 },
      { id: 4, enable: true, appProfileId: 1 }, // benched by Prowlarr
    ];
    const profiles = [
      { id: 1, enableAutomaticSearch: true },
      { id: 2, enableAutomaticSearch: false },
    ];
    expect(pickAutomaticIndexers(indexers, profiles, [{ indexerId: 4 }])).toEqual([1]);
  });
});

describe("exitNodeVerdict", () => {
  const now = new Date("2026-10-04T14:00:00Z");
  it("passes when both nodes are healthy and the check is current", async () => {
    const { exitNodeVerdict } = await import("../healthProbeRules");
    expect(exitNodeVerdict({ generatedAt: "2026-10-04T13:59:00Z", ok: true, usable: true }, now).status).toBe("pass");
  });
  it("fails with the reason, and says whether the other node still works", async () => {
    const { exitNodeVerdict } = await import("../healthProbeRules");
    const one = exitNodeVerdict({ generatedAt: "2026-10-04T13:59:00Z", ok: false, usable: true, summary: "mediabox-pia: DNS does not resolve inside gluetun" }, now);
    expect(one.status).toBe("fail");
    expect(one.detail).toMatch(/DNS does not resolve.*other node still works/);
    expect(exitNodeVerdict({ generatedAt: "2026-10-04T13:59:00Z", ok: false, usable: false, summary: "x" }, now).detail).toMatch(/no exit node is usable/);
  });
  it("fails when the check itself has stopped, and skips when unreadable", async () => {
    const { exitNodeVerdict } = await import("../healthProbeRules");
    expect(exitNodeVerdict({ generatedAt: "2026-10-04T12:00:00Z", ok: true }, now).status).toBe("fail");
    expect(exitNodeVerdict(null, now).status).toBe("skip");
  });
});

describe("gpuDriverVerdict", () => {
  const now = new Date("2026-12-20T05:00:00Z");
  const at = "2026-12-20T04:59:00Z";
  it("fails with box-vitals' reason when the driver and module disagree", async () => {
    const { gpuDriverVerdict } = await import("../healthProbeRules");
    const r = gpuDriverVerdict(
      { generatedAt: at, gpuDriver: { ok: false, detail: "driver 580.196.07 installed but 580.178.04 still loaded -- reboot mediabox" } },
      now
    );
    expect(r.status).toBe("fail");
    expect(r.detail).toMatch(/still loaded.*reboot/);
  });
  it("passes a matching driver, skips stale, missing or unreadable reports", async () => {
    const { gpuDriverVerdict } = await import("../healthProbeRules");
    expect(gpuDriverVerdict({ generatedAt: at, gpuDriver: { ok: true, detail: "driver 580.196.07" } }, now).status).toBe("pass");
    expect(gpuDriverVerdict({ generatedAt: "2026-12-20T03:00:00Z", gpuDriver: { ok: false } }, now).status).toBe("skip");
    expect(gpuDriverVerdict({ generatedAt: at }, now).status).toBe("skip");
    expect(gpuDriverVerdict(null, now).status).toBe("skip");
  });
});

describe("live TV probes", () => {
  it("fails only when every channel is down, warns when some are, skips a yielded scan", async () => {
    const { liveChannelsVerdict } = await import("../healthProbeRules");
    const mk = (up: number, total: number) => ({
      channels: Array.from({ length: total }, (_, i) => ({ name: `c${i}`, playable: i < up })),
    });
    expect(liveChannelsVerdict(mk(0, 27))).toMatchObject({ status: "fail", detail: "none of 27 channels responding" });
    // Most of them down is still not an alert: it is shown, with names.
    const patchy = liveChannelsVerdict(mk(7, 27));
    expect(patchy.status).toBe("warn");
    expect(patchy.detail).toBe("7 of 27 channels responding; down: c7, c8, c9, c10, c11, c12 +14 more");
    expect(liveChannelsVerdict(mk(26, 27))).toMatchObject({ status: "warn", detail: "26 of 27 channels responding; down: c26" });
    expect(liveChannelsVerdict(mk(27, 27))).toMatchObject({ status: "pass", detail: "all 27 channels responding" });
    expect(liveChannelsVerdict({ ...mk(2, 27), skippedReason: "a viewer started watching mid-scan" }).status).toBe("skip");
    expect(liveChannelsVerdict(null).status).toBe("skip");
  });

  it("names the provider and tells an exit block from a provider outage", async () => {
    const { providerReachabilityVerdict } = await import("../healthProbeRules");
    const now = new Date("2026-10-04T17:00:00Z");
    const base = { checked_at: "2026-10-04T16:59:00Z" };
    const blocked = providerReachabilityVerdict(
      { ...base, pending: "rotation waiting for 1 viewer(s) to finish", providers: [{ provider: "a.example", primaryReachable: true, standbyReachable: true }, { provider: "line.example", primaryReachable: false, standbyReachable: true }] },
      now
    );
    expect(blocked.status).toBe("fail");
    expect(blocked.detail).toMatch(/line\.example is unreachable from the current VPN exit.*rotation waiting/);
    expect(providerReachabilityVerdict({ ...base, providers: [{ provider: "x", primaryReachable: false, standbyReachable: false }] }, now).detail).toMatch(/provider itself looks down/);
    expect(providerReachabilityVerdict({ ...base, providers: [{ provider: "x", primaryReachable: true, standbyReachable: true }] }, now).status).toBe("pass");
    expect(providerReachabilityVerdict({ checked_at: "2026-10-04T15:00:00Z", providers: [] }, now).status).toBe("fail");
    expect(providerReachabilityVerdict({}, now).status).toBe("skip");
  });
});

describe("downloadClientsVerdicts", () => {
  const now = new Date("2026-10-04T21:00:00Z");
  const fresh = { generatedAt: "2026-10-04T20:55:00Z" };

  it("passes both when the port matches and every provider logs in", async () => {
    const { downloadClientsVerdicts } = await import("../healthProbeRules");
    const r = downloadClientsVerdicts(
      {
        ...fresh,
        torrentPort: { ok: true, detail: "qBittorrent listens on the forwarded port 53765" },
        usenet: [{ name: "Newshosting", ok: true }, { name: "news.usenet.farm", ok: true }],
      },
      now
    );
    expect(r.map((x) => x.status)).toEqual(["pass", "pass"]);
  });

  it("fails each on its own, with the reason", async () => {
    const { downloadClientsVerdicts } = await import("../healthProbeRules");
    const [port, usenet] = downloadClientsVerdicts(
      {
        ...fresh,
        torrentPort: { ok: false, detail: "qBittorrent listens on 55305 but PIA forwards 53765" },
        usenet: [
          { name: "Newshosting", ok: false, error: "Failed login [502 Authentication Failed]" },
          { name: "news.usenet.farm", ok: true },
        ],
      },
      now
    );
    expect(port).toMatchObject({ id: "downloads.torrent_port", status: "fail" });
    expect(port.detail).toMatch(/55305/);
    expect(usenet).toMatchObject({ id: "downloads.usenet_logins", status: "fail" });
    expect(usenet.detail).toMatch(/Newshosting: .*502/);
  });

  it("fails when the check itself has stopped, and skips when unreadable", async () => {
    const { downloadClientsVerdicts } = await import("../healthProbeRules");
    const stale = downloadClientsVerdicts(
      { generatedAt: "2026-10-04T19:00:00Z", torrentPort: { ok: true }, usenet: [{ name: "x", ok: true }] },
      now
    );
    expect(stale.map((x) => x.status)).toEqual(["fail", "fail"]);
    expect(downloadClientsVerdicts(null, now).map((x) => x.status)).toEqual(["skip", "skip"]);
  });
});

describe("summarise with warnings", () => {
  const r = (status: "pass" | "warn" | "fail" | "skip", name = "x") => ({ id: name, name, status, detail: "" });

  it("counts a warning without failing the run", async () => {
    const { summarise } = await import("../healthProbeRules");
    expect(summarise([r("pass"), r("pass"), r("warn"), r("skip")])).toEqual({
      success: true,
      summary: "2/3 probes passed, 1 warning",
    });
  });

  it("still fails on a real failure, and names only the failures", async () => {
    const { summarise } = await import("../healthProbeRules");
    const out = summarise([r("pass"), r("warn", "Live channels respond"), r("fail", "Search returns usable releases")]);
    expect(out.success).toBe(false);
    expect(out.summary).toBe("1 of 3 probes failed: Search returns usable releases");
  });
});

import { describe, expect, it } from "vitest";
import { visitPageUrl } from "../visitPageUrl";

describe("visitPageUrl", () => {
  it("links a portfolio page on the portfolio site", () => {
    expect(visitPageUrl({ kind: "visit", site: "portfolio", path: "/blog/hello" })).toBe("https://jakobrossi.com/blog/hello");
  });

  it("links a Streamy page on this site", () => {
    expect(visitPageUrl({ kind: "visit", site: "streamy", path: "/show/110381/episode/7/9" })).toBe("/show/110381/episode/7/9");
  });

  it("does not link rows that are not pages", () => {
    expect(visitPageUrl({ kind: "login", site: "login", path: "jaker: success" })).toBeNull();
    expect(visitPageUrl({ kind: "jellyfin-play", site: "jellyfin", path: "/x" })).toBeNull();
    expect(visitPageUrl({ kind: "visit", site: "other", path: "/x" })).toBeNull();
  });

  it("does not link a path the beacon was fed that is not a site path", () => {
    for (const path of ["//evil.example/x", "/\\evil.example", "javascript:alert(1)", "https://evil.example/", ""]) {
      expect(visitPageUrl({ kind: "visit", site: "portfolio", path })).toBeNull();
    }
  });
});

import { visitPageLabel, visitPageTarget } from "../visitPageUrl";

describe("visitPageTarget", () => {
  const t = (path: string, site = "streamy") => visitPageTarget({ kind: "visit", site, path });

  it("reads the title pages people open", () => {
    expect(t("/show/65300")).toEqual({ kind: "show", id: "65300" });
    expect(t("/show/110381/episode/7/9")).toEqual({ kind: "episode", id: "110381", season: 7, episode: 9 });
    expect(t("/watch/550")).toEqual({ kind: "movie", id: "550" });
    expect(t("/watch/550/play")).toEqual({ kind: "movie", id: "550" });
    expect(t("/person/287?tab=tv")).toEqual({ kind: "person", id: "287" });
    expect(t("/live/3cd0cce1f2b4f7d8d1e")).toEqual({ kind: "channel", id: "3cd0cce1f2b4f7d8d1e" });
  });

  it("leaves other pages, other sites and non-visits as paths", () => {
    for (const path of ["/", "/tv", "/live", "/live/game/NFL%201", "/live/recordings/4", "/show/abc", "/games/find"]) {
      expect(t(path)).toBeNull();
    }
    expect(t("/show/65300", "portfolio")).toBeNull();
    expect(visitPageTarget({ kind: "login", site: "streamy", path: "/show/1" })).toBeNull();
  });

  it("names an episode and a channel by their show and channel", () => {
    expect(visitPageLabel({ kind: "episode", id: "1", season: 2, episode: 9 }, "Invader ZIM")).toBe("Invader ZIM S2E9");
    expect(visitPageLabel({ kind: "channel", id: "x" }, "ESPN")).toBe("Live: ESPN");
    expect(visitPageLabel({ kind: "movie", id: "1" }, null)).toBeNull();
  });
});

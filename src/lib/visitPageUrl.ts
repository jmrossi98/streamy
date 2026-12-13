/**
 * Where a visitor-log row's page lives, for the Page column's link, or null
 * when the row is not a page (a sign-in, a play) or its path is not one.
 *
 * The path is whatever the visitor's browser reported to the beacon, so only
 * a plain site path is linked: it must start with a single "/". "//evil.com"
 * (a protocol-relative URL) and "javascript:..." are left as text.
 */
const SITE_ORIGINS: Record<string, string> = {
  portfolio: "https://jakobrossi.com",
  // Same origin as the admin page, so the path alone.
  streamy: "",
};

export function visitPageUrl(row: { kind: string; site: string; path: string }): string | null {
  if (row.kind !== "visit") return null;
  const origin = SITE_ORIGINS[row.site];
  if (origin === undefined) return null;
  if (!row.path.startsWith("/") || row.path.startsWith("//") || row.path.startsWith("/\\")) return null;
  return origin + row.path;
}

/** Which title a Streamy page is about, so the log can name it instead of showing an id. */
export type VisitPageTarget =
  | { kind: "show"; id: string }
  | { kind: "episode"; id: string; season: number; episode: number }
  | { kind: "movie"; id: string }
  | { kind: "person"; id: string }
  | { kind: "channel"; id: string };

const LIVE_SECTIONS = new Set(["game", "recordings"]);

export function visitPageTarget(row: { kind: string; site: string; path: string }): VisitPageTarget | null {
  if (row.kind !== "visit" || row.site !== "streamy") return null;
  const parts = row.path.split(/[?#]/)[0].split("/").filter(Boolean);
  const [section, id, sub, s, e] = parts;
  if (section === "show" && /^\d+$/.test(id ?? "")) {
    if (sub === "episode" && /^\d+$/.test(s ?? "") && /^\d+$/.test(e ?? "") && parts.length === 5) {
      return { kind: "episode", id, season: Number(s), episode: Number(e) };
    }
    return parts.length === 2 ? { kind: "show", id } : null;
  }
  if (section === "watch" && /^\d+$/.test(id ?? "") && (parts.length === 2 || (parts.length === 3 && sub === "play"))) {
    return { kind: "movie", id };
  }
  if (section === "person" && /^\d+$/.test(id ?? "") && parts.length === 2) return { kind: "person", id };
  if (section === "live" && id && !LIVE_SECTIONS.has(id) && parts.length === 2) return { kind: "channel", id };
  return null;
}

/** The text a target reads as, given the looked-up name; null when the name isn't known. */
export function visitPageLabel(target: VisitPageTarget, name: string | null | undefined): string | null {
  if (!name) return null;
  switch (target.kind) {
    case "episode":
      return `${name} S${target.season}E${target.episode}`;
    case "channel":
      return `Live: ${name}`;
    default:
      return name;
  }
}

import { getMovieById, getPersonById, getShowById } from "@/lib/tmdb";
import { getLiveChannels } from "@/lib/liveTv";
import { visitPageLabel, visitPageTarget, type VisitPageTarget } from "@/lib/visitPageUrl";

/**
 * Names for the visitor log's Streamy pages: "/show/110381/episode/7/9" reads
 * as the show and episode. Every lookup is TMDB's or Jellyfin's own cached
 * read, the ones the pages themselves use. The log waits at most
 * TITLE_WAIT_MS: a name not ready by then shows the path this once, and the
 * lookup carries on into the cache for the next load.
 */
export const TITLE_WAIT_MS = 3000;

type Row = { kind: string; site: string; path: string };

function keyOf(t: VisitPageTarget): string {
  return t.kind === "channel" ? `channel:${t.id}` : `${t.kind === "episode" ? "show" : t.kind}:${t.id}`;
}

export async function visitPageTitles(rows: Row[], waitMs = TITLE_WAIT_MS): Promise<Map<string, string>> {
  const targets = new Map<string, VisitPageTarget>();
  for (const r of rows) {
    const t = visitPageTarget(r);
    if (t) targets.set(r.path, t);
  }
  if (targets.size === 0) return new Map();

  const names = new Map<string, string>();
  const wanted = new Map<string, VisitPageTarget>();
  for (const t of targets.values()) wanted.set(keyOf(t), t);

  let channels: Promise<void> | null = null;
  const lookups = [...wanted.entries()].map(async ([key, t]) => {
    try {
      if (t.kind === "channel") {
        channels ??= getLiveChannels().then((list) => {
          for (const c of list) names.set(`channel:${c.id}`, c.name);
        });
        await channels;
        return;
      }
      const name =
        t.kind === "movie"
          ? (await getMovieById(t.id))?.title
          : t.kind === "person"
            ? (await getPersonById(t.id))?.name
            : (await getShowById(t.id))?.name;
      if (name) names.set(key, name);
    } catch {
      // Unnamed: the row shows its path.
    }
  });
  await Promise.race([Promise.allSettled(lookups), new Promise((r) => setTimeout(r, waitMs))]);

  const out = new Map<string, string>();
  for (const [path, t] of targets) {
    const label = visitPageLabel(t, names.get(keyOf(t)));
    if (label) out.set(path, label);
  }
  return out;
}

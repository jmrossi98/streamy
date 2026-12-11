/**
 * The Jellyfin item behind a stream URL, remembered between requests.
 *
 * One playback is many requests to the same route: a Range request per seek
 * for direct play, and for a transcode the master playlist, the variant and
 * then a segment every three seconds. Each of them looked the item up from
 * scratch -- the whole series list plus the season for an episode, the whole
 * movie library for a movie -- before a byte was proxied. Measured at about
 * 200 ms a request on a quiet Jellyfin, and it was added to every one.
 *
 * A remembered id can go stale when a file is replaced by an upgrade, so a
 * stream Jellyfin refuses forgets it and the next request looks again.
 */
import { findJellyfinEpisodeItemId, findJellyfinMovieItemId } from "./jellyfin";
import { cachedItemId, forgetItemId } from "./jellyfinItemIdCache";
import { findJellyfinRecordingItemId, getSportarrEvent } from "./sportarr";

/**
 * How long a stream request waits for an item Jellyfin doesn't list yet.
 * Sonarr marks an episode downloaded the moment it imports, and the show page
 * offers Play then; Jellyfin's scan of the new file follows seconds later.
 * 2026-12-10: Ale pressed Play on All Stars S2E1 within a minute of its
 * import, twice, and got "media error 4" both times from an instant 404.
 */
export const WAIT_FOR_ITEM_MS = 15_000;
const WAIT_STEP_MS = 2_500;

/** The lookup, retried until it finds something or the wait runs out. */
export async function untilFound(
  lookup: () => Promise<string | null>,
  waitMs: number = WAIT_FOR_ITEM_MS,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))
): Promise<string | null> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const id = await lookup();
    if (id || Date.now() + WAIT_STEP_MS > deadline) return id;
    await sleep(WAIT_STEP_MS);
  }
}

const episodeKey = (showId: string, season: number, episode: number) => `ep:${showId}:${season}:${episode}`;
const movieKey = (tmdbId: string) => `movie:${tmdbId}`;
const recordingKey = (eventId: number) => `recording:${eventId}`;

/** A game recording's item, by Sportarr event id (see sportarr.ts for the lookup). */
export function streamRecordingItemId(eventId: number): Promise<string | null> {
  return cachedItemId(recordingKey(eventId), async () => {
    const event = await getSportarrEvent(eventId);
    return event ? findJellyfinRecordingItemId(event) : null;
  });
}

export function checkedRecordingStream(res: Response, eventId: number): Response {
  if (res.status === 502) forgetItemId(recordingKey(eventId));
  return res;
}

export function streamEpisodeItemId(showId: string, season: number, episode: number): Promise<string | null> {
  return untilFound(() => cachedItemId(episodeKey(showId, season, episode), () => findJellyfinEpisodeItemId(showId, season, episode)));
}

export function streamMovieItemId(tmdbId: string): Promise<string | null> {
  return untilFound(() => cachedItemId(movieKey(tmdbId), () => findJellyfinMovieItemId(tmdbId)));
}

/** Passes the response through, forgetting the item if Jellyfin would not serve it. */
export function checkedEpisodeStream(res: Response, showId: string, season: number, episode: number): Response {
  if (res.status === 502) forgetItemId(episodeKey(showId, season, episode));
  return res;
}

export function checkedMovieStream(res: Response, tmdbId: string): Response {
  if (res.status === 502) forgetItemId(movieKey(tmdbId));
  return res;
}

/**
 * Jellyfin API client (server-side only). Set JELLYFIN_URL/JELLYFIN_API_KEY
 * in env to enable. Streamy streams from Jellyfin (which already scans
 * Radarr/Sonarr's output folders) rather than staging a copy in S3 --
 * titles become playable as soon as Jellyfin scans them in, no upload step.
 *
 * Playback is proxied through Streamy's own origin (/api/stream/*) rather
 * than pointing the browser straight at JELLYFIN_URL, because that URL is a
 * Tailscale-only address on plain HTTP: a viewer's browser can't route to it,
 * and an HTTPS page can't load HTTP media anyway (mixed content). Proxying
 * also keeps JELLYFIN_API_KEY server-side instead of embedding it in a URL
 * handed to the client.
 */
import { cached } from "./ttlCache";
import { airKey, sameTitle, toOtherNumbering } from "./episodeNumbering";
import { isAllowedSubtitleLanguage, type AudioTrack } from "./audioLanguageRules";
import { targetCovers, type HistoryTarget } from "./watchHistoryRules";
import { containerBlocksDirectPlay } from "./directPlayRules";
import { pickTrickplay, type TrickplayManifest } from "./trickplayRules";
import {
  NO_SEGMENTS,
  parseSegments,
  type EpisodeSegments,
  type JellyfinChapter,
  type JellyfinSegment,
} from "./episodeSegmentRules";

const JELLYFIN_URL = process.env.JELLYFIN_URL?.replace(/\/$/, "");
const JELLYFIN_API_KEY = process.env.JELLYFIN_API_KEY;
// Streamy talks to Jellyfin as one shared service account (JELLYFIN_API_KEY),
// not per-viewer -- there's no Jellyfin login tied to any individual Streamy
// profile. Progress sync (below) needs a concrete Jellyfin user to read/write
// UserData against, so it's addressed explicitly rather than guessed at (the
// account the household's Roku app(s) actually sign into -- confirmed live,
// this box only has one Jellyfin user at all). Unset means sync is simply
// skipped, same fail-closed posture as every other optional integration here.
const JELLYFIN_USER_ID = process.env.JELLYFIN_USER_ID;

/**
 * Every call here has to be able to give up.
 *
 * JELLYFIN_URL is a Tailscale address on the home box, reached across a link
 * that this app cannot assume anything about: the far end has had its disk
 * saturated, its VPN namespace recreated underneath it and its exit node
 * rebuilt, all while still accepting TCP connections. A fetch with no timeout
 * does not fail in that situation -- it waits, holding a Node request open,
 * and Node serves every visitor from one event loop on a two-vCPU box. Enough
 * of them and the container is still running, still passing its healthcheck's
 * own /api/health call, and answering nobody. That exact shape took the site
 * down on 2026-09-13 and reached a visitor as a bare 502 from Caddy.
 *
 * Ten seconds is well past a healthy answer on a LAN-speed tailnet link and
 * well short of a viewer deciding the page is broken. liveTv.ts and sonarr.ts
 * already do this; this file was the gap.
 */
const JELLYFIN_TIMEOUT_MS = 10_000;

export function isJellyfinConfigured(): boolean {
  return !!(JELLYFIN_URL && JELLYFIN_API_KEY);
}

async function jellyfinFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${JELLYFIN_URL}${path}`, {
    ...init,
    headers: { "X-Emby-Token": JELLYFIN_API_KEY!, ...(init?.headers ?? {}) },
    // Caller's own signal wins when there is one -- a request that is already
    // being cancelled should not be resurrected by this default.
    signal: init?.signal ?? AbortSignal.timeout(JELLYFIN_TIMEOUT_MS),
    // Library contents change as downloads land; never serve a stale "not
    // available yet" answer from Next's fetch cache.
    cache: "no-store",
  });
  if (!res.ok) {
    throw new Error(`Jellyfin API error: ${res.status}`);
  }
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/** A plain read of a Jellyfin endpoint, for modules that only ever look. */
export function jellyfinGet<T>(path: string): Promise<T> {
  return jellyfinFetch<T>(path);
}

export type JellyfinItem = {
  Id: string;
  ProviderIds?: Record<string, string>;
  LocationType?: string;
  IndexNumber?: number;
  ParentIndexNumber?: number;
  /** ISO datetime of the air date, when asked for (fields=PremiereDate). */
  PremiereDate?: string | null;
  Name?: string;
};

/**
 * Jellyfin's `AnyProviderIdEquals` filter is silently ignored on this server
 * version -- it returns the whole library regardless of the id passed, which
 * made every title resolve to whichever movie happened to be present. So we
 * pull ProviderIds and match here instead. Personal-library sized, so listing
 * is cheap.
 */
export function matchesTmdbId(item: JellyfinItem, tmdbId: string): boolean {
  const ids = item.ProviderIds ?? {};
  const value = ids.Tmdb ?? ids.tmdb ?? ids.TMDB;
  return value === tmdbId;
}

/** A real file on disk -- not a metadata-only stub Jellyfin created for a folder with no media yet. */
export function isPlayable(item: JellyfinItem): boolean {
  return item.LocationType === "FileSystem";
}

// Radarr/Sonarr are supposed to poke Jellyfin to rescan on import, but that
// notification doesn't always land -- a finished movie then sits on disk,
// invisible to Jellyfin, and the title shows "Downloaded" with no way to
// play it. Asking Jellyfin to rescan when we come up empty closes that gap
// on its own. Rate-limited because scans are not free and every viewer polls.
//
// A full scan is expensive here: it walks every file and starts trickplay
// thumbnails for anything new, reading whole files off the disk streams play
// from. On 2026-10-17 lookups for titles that simply were not downloaded --
// most of a 500-movie My List, each tile prefetching its page -- asked for one
// every minute. So a lookup only asks when the title IS downloaded (see
// scanIfDownloaded), and imports scan just their own folder (requestJellyfinPathScan).
const SCAN_COOLDOWN_MS = 5 * 60 * 1000;
let lastScanRequestedAt = 0;

// Exported so the Radarr/Sonarr webhooks can fall back to it when an import
// carries no path. Jellyfin's realtime monitor normally sees new files on its
// own; this is the backstop.
export function requestJellyfinLibraryScan(): void {
  if (!isJellyfinConfigured()) return;
  if (Date.now() - lastScanRequestedAt < SCAN_COOLDOWN_MS) return;
  lastScanRequestedAt = Date.now();
  fetch(`${JELLYFIN_URL}/Library/Refresh`, {
    method: "POST",
    headers: { "X-Emby-Token": JELLYFIN_API_KEY! },
    signal: AbortSignal.timeout(JELLYFIN_TIMEOUT_MS),
    cache: "no-store",
  }).catch((err) => console.error("[jellyfin] library refresh failed:", err));
}

/**
 * Tells Jellyfin one folder changed (a fresh import), which it scans on its
 * own instead of the whole library. Radarr/Sonarr and Jellyfin see the media
 * at the same paths (/data/movies, /data/tv).
 */
export function requestJellyfinPathScan(path: string): void {
  if (!isJellyfinConfigured() || !path) return;
  fetch(`${JELLYFIN_URL}/Library/Media/Updated`, {
    method: "POST",
    headers: { "X-Emby-Token": JELLYFIN_API_KEY!, "Content-Type": "application/json" },
    body: JSON.stringify({ Updates: [{ Path: path, UpdateType: "Created" }] }),
    signal: AbortSignal.timeout(JELLYFIN_TIMEOUT_MS),
    cache: "no-store",
  }).catch((err) => console.error(`[jellyfin] scan of ${path} failed:`, err));
}

/** Libraries that can hold shows: TV, mixed, and untyped ones. */
const SHOW_LIBRARY_TYPES = new Set(["tvshows", "mixed", ""]);

/** The ids of the libraries series are listed from. */
export function showLibraryIds(folders: { ItemId?: string; CollectionType?: string }[]): string[] {
  return folders
    .filter((f) => f.ItemId && SHOW_LIBRARY_TYPES.has((f.CollectionType ?? "").toLowerCase()))
    .map((f) => f.ItemId!);
}

/** Several listings as one, each item once, in the order first seen. */
export function uniqueItems<T extends { Id: string }>(lists: T[][]): T[] {
  const seen = new Set<string>();
  return lists.flat().filter((i) => !seen.has(i.Id) && (seen.add(i.Id), true));
}

/**
 * Every series Jellyfin holds, asked of each show library in turn.
 *
 * The library-wide listing (no ParentId, no user) can leave a show out. On
 * 2026-12-15 it left out 90 Day: Florida, filed that morning, while a query
 * scoped to its library and a user's own view both listed it, and refreshing
 * the show and the TV folder didn't bring it back. Without the show, Streamy
 * thought the episode wasn't in Jellyfin: its page sat at "100%" with no Play
 * button. The library-wide listing is still the answer when the libraries
 * can't be read.
 */
async function listJellyfinSeries<T extends JellyfinItem>(fields: string): Promise<T[]> {
  const libraries = await cached("jellyfin-show-libraries", 10 * 60_000, async () =>
    showLibraryIds(await jellyfinFetch<{ ItemId?: string; CollectionType?: string }[]>("/Library/VirtualFolders"))
  ).catch((): string[] => []);
  const scopes = libraries.length > 0 ? libraries.map((id) => `ParentId=${id}&`) : [""];
  const lists = await Promise.all(
    scopes.map((scope) =>
      jellyfinFetch<{ Items: T[] }>(`/Items?${scope}IncludeItemTypes=Series&Recursive=true&fields=${fields}`).then(
        (r) => r.Items
      )
    )
  );
  return uniqueItems(lists);
}

/**
 * Has Jellyfin look through one show's folder now -- the "scan for new and
 * updated files" refresh of its own UI, not a metadata refresh.
 *
 * A path scan (above) waits out Jellyfin's 60 s library-monitor delay before
 * it looks. On 2026-11-02 that minute was most of the wait between Potomac
 * S11E4 importing and being playable, and when its file was replaced it was
 * a minute of the old item pointing at a deleted file. This refresh starts at
 * once and takes seconds. False when the show is not in Jellyfin yet (its
 * first episode), where the path scan is what finds it.
 */
export async function refreshJellyfinShowNow(ids: { tmdbId?: string | null; tvdbId?: string | null }): Promise<boolean> {
  if (!isJellyfinConfigured() || (!ids.tmdbId && !ids.tvdbId)) return false;
  try {
    const all = await listJellyfinSeries("ProviderIds");
    const series = all.find(
      (i) => (ids.tmdbId && matchesTmdbId(i, ids.tmdbId)) || (ids.tvdbId && (i.ProviderIds?.Tvdb ?? i.ProviderIds?.tvdb) === ids.tvdbId)
    );
    if (!series) return false;
    const params = new URLSearchParams({
      Recursive: "true",
      MetadataRefreshMode: "Default",
      ImageRefreshMode: "Default",
      ReplaceAllMetadata: "false",
      ReplaceAllImages: "false",
    });
    await jellyfinFetch(`/Items/${series.Id}/Refresh?${params.toString()}`, { method: "POST" });
    return true;
  } catch (err) {
    console.error(`[jellyfin] refresh of show ${ids.tmdbId ?? ids.tvdbId} failed:`, err);
    return false;
  }
}

/** Rescans only when Radarr/Sonarr hold the title: a miss for anything else is just "not downloaded". */
function scanIfDownloaded(kind: "movie" | "show", tmdbId: string): void {
  // Loaded lazily: downloadedLibrary pulls in the TMDB client.
  void import("./downloadedLibrary")
    .then(async ({ getLibraryMovies, getLibraryShows }) => {
      const library = kind === "movie" ? await getLibraryMovies() : await getLibraryShows();
      if (library?.some((t) => String(t.id) === tmdbId)) requestJellyfinLibraryScan();
    })
    .catch(() => {});
}

/** Jellyfin item id for a movie, by TMDB id. Null until it's actually scanned in with a real file. */
export async function findJellyfinMovieItemId(tmdbId: string): Promise<string | null> {
  if (!isJellyfinConfigured()) return null;
  try {
    const result = await jellyfinFetch<{ Items: JellyfinItem[] }>(
      `/Items?IncludeItemTypes=Movie&Recursive=true&fields=ProviderIds`
    );
    const item = result.Items.find((i) => matchesTmdbId(i, tmdbId) && isPlayable(i));
    if (!item) scanIfDownloaded("movie", tmdbId);
    return item?.Id ?? null;
  } catch (err) {
    console.error(`[jellyfin] findJellyfinMovieItemId failed for tmdbId ${tmdbId}:`, err);
    return null;
  }
}

async function findJellyfinSeriesId(showTmdbId: string): Promise<string | null> {
  const all = await listJellyfinSeries("ProviderIds");
  return all.find((i) => matchesTmdbId(i, showTmdbId))?.Id ?? null;
}

/** Exactly this season and episode; an item missing either number is not it. */
export function matchesEpisode(item: JellyfinItem, seasonNumber: number, episodeNumber: number): boolean {
  return item.ParentIndexNumber === seasonNumber && item.IndexNumber === episodeNumber;
}

/** Jellyfin item id for one episode. Null if the show or that specific episode isn't scanned in yet. */
export async function findJellyfinEpisodeItemId(
  showTmdbId: string,
  seasonNumber: number,
  episodeNumber: number
): Promise<string | null> {
  if (!isJellyfinConfigured()) return null;
  try {
    const seriesId = await findJellyfinSeriesId(showTmdbId);
    if (!seriesId) return null;

    // The parameter is `season`. This sent `seasonNumber`, which Jellyfin
    // ignores, so the whole show came back and the first episode with the
    // right number won: asking for Potomac S11 E1 played S1 E1. The season is
    // checked on each item as well, so an ignored filter can never again pick
    // an episode from a different season.
    const episodes = await jellyfinFetch<{ Items: JellyfinItem[] }>(
      `/Shows/${seriesId}/Episodes?season=${seasonNumber}&fields=ProviderIds`
    );
    let episode = episodes.Items.find((e) => matchesEpisode(e, seasonNumber, episodeNumber) && isPlayable(e));
    if (seasonNumber > 0) {
      // Jellyfin numbers by TVDB, which can split TMDB's season differently
      // (Frieren's TMDB S1E29 is Jellyfin's S2E1) or order it differently
      // with the same count (SpongeBob's TMDB S2E22 Shanghaied is TVDB's
      // S2E19). So the episode at the same number is kept only while its
      // name doesn't contradict TMDB's -- see episodeNumbering.ts.
      // Loaded lazily: tmdb.ts pulls in React's cache(), which this module
      // otherwise has no need for.
      const { getTmdbSeasonLayout } = await import("./tmdb");
      const tmdb = await getTmdbSeasonLayout(showTmdbId);
      const contradicted =
        episode != null && sameTitle(episode.Name, tmdb?.titles?.[airKey(seasonNumber, episodeNumber)]) === false;
      if (tmdb && (!episode || contradicted)) {
        const all = await jellyfinFetch<{ Items: JellyfinItem[] }>(
          `/Shows/${seriesId}/Episodes?fields=ProviderIds,PremiereDate`
        );
        const refs = all.Items.filter((i) => i.ParentIndexNumber != null && i.IndexNumber != null).map((i) => ({
          season: i.ParentIndexNumber!,
          episode: i.IndexNumber!,
          airDate: i.PremiereDate ?? null,
          title: i.Name ?? null,
          item: i,
        }));
        const hit = toOtherNumbering(tmdb, refs, { season: seasonNumber, episode: episodeNumber });
        if (hit && isPlayable(hit.item)) episode = hit.item;
      }
    }
    if (!episode) scanIfDownloaded("show", showTmdbId);
    return episode?.Id ?? null;
  } catch (err) {
    console.error(
      `[jellyfin] findJellyfinEpisodeItemId failed for show ${showTmdbId} S${seasonNumber}E${episodeNumber}:`,
      err
    );
    return null;
  }
}

/** The numbers of a season's episodes that have a real file: this season only, no stubs, no unnumbered extras. */
export function seasonEpisodesOnDisk(items: JellyfinItem[], seasonNumber: number): number[] {
  const numbers = items
    .filter((i) => i.ParentIndexNumber === seasonNumber && i.IndexNumber != null && isPlayable(i))
    .map((i) => i.IndexNumber!);
  return [...new Set(numbers)].sort((a, b) => a - b);
}

/**
 * Which episodes of one season Jellyfin can play, by the show's TMDB id, in
 * Jellyfin's own numbering. Only for shows Sonarr can't hold (no TVDB entry),
 * filed by hand under a [tmdbid-N] folder, where that numbering is TMDB's.
 */
export async function getJellyfinSeasonEpisodesOnDisk(showTmdbId: string, seasonNumber: number): Promise<number[]> {
  if (!isJellyfinConfigured()) return [];
  try {
    const seriesId = await findJellyfinSeriesId(showTmdbId);
    if (!seriesId) return [];
    const episodes = await jellyfinFetch<{ Items: JellyfinItem[] }>(
      `/Shows/${seriesId}/Episodes?season=${seasonNumber}&fields=ProviderIds`
    );
    return seasonEpisodesOnDisk(episodes.Items, seasonNumber);
  } catch (err) {
    console.error(`[jellyfin] getJellyfinSeasonEpisodesOnDisk failed for show ${showTmdbId} S${seasonNumber}:`, err);
    return [];
  }
}

/**
 * Shows filed under a [tmdbid-N] folder -- the ones Sonarr can't hold, fetched
 * straight from usenet (unlistedGrabs.ts) -- by TMDB id, with when Jellyfin
 * first saw them. The browse rows otherwise list only what Sonarr has.
 */
export async function getJellyfinUnlistedShows(): Promise<{ tmdbId: string; addedAt: string | null }[]> {
  if (!isJellyfinConfigured()) return [];
  try {
    const all = await listJellyfinSeries<JellyfinItem & { Path?: string; DateCreated?: string }>(
      "ProviderIds,Path,DateCreated"
    );
    return all.flatMap((i) => {
      const m = /\[tmdbid-(\d+)\]/.exec(i.Path ?? "");
      return m ? [{ tmdbId: m[1], addedAt: i.DateCreated ?? null }] : [];
    });
  } catch (err) {
    console.error("[jellyfin] getJellyfinUnlistedShows failed:", err);
    return [];
  }
}

/** Whether a show has at least one real episode file scanned in -- gates Play vs. Download. */
export async function isJellyfinShowAvailable(showTmdbId: string): Promise<boolean> {
  if (!isJellyfinConfigured()) return false;
  try {
    const seriesId = await findJellyfinSeriesId(showTmdbId);
    if (!seriesId) {
      scanIfDownloaded("show", showTmdbId);
      return false;
    }
    const episodes = await jellyfinFetch<{ Items: JellyfinItem[] }>(
      `/Shows/${seriesId}/Episodes?fields=ProviderIds`
    );
    const available = episodes.Items.some(isPlayable);
    if (!available) scanIfDownloaded("show", showTmdbId);
    return available;
  } catch (err) {
    console.error(`[jellyfin] isJellyfinShowAvailable failed for tmdbId ${showTmdbId}:`, err);
    return false;
  }
}

/**
 * Upstream Jellyfin URL for an item's raw file. Server-side only -- this
 * carries the API key, so it must never be handed to the browser; the
 * /api/stream/* proxy routes fetch it and pipe the bytes back instead.
 */
export function jellyfinUpstreamStreamUrl(itemId: string): string {
  return `${JELLYFIN_URL}/Videos/${itemId}/stream?static=true&api_key=${JELLYFIN_API_KEY}`;
}

/**
 * Transcoded, browser-safe stream for content the browser can't direct-play
 * (HEVC/x265, 10-bit, some containers -- most 4K downloads).
 *
 * Asks Jellyfin to transcode to H.264/AAC in an MP4, downscaled to 1080p and
 * bitrate-capped. The downscale is deliberate: full 4K over a home uplink to a
 * remote browser would buffer regardless, and 1080p H.264 is well within the
 * 1050 Ti's NVENC. It stays progressive (not HLS) so it drops straight into the
 * same proxy and a plain <video> element.
 *
 * Bitrate/size are overridable so they can be tuned against the real Jellyfin:
 *   JELLYFIN_TRANSCODE_MAX_WIDTH   default 1920
 *   JELLYFIN_TRANSCODE_BITRATE     default 8000000 (8 Mbps)
 *
 * `startSeconds` restarts the transcode from that position instead of the
 * beginning. This matters because a progressive transcode can only be played
 * from where ffmpeg has already encoded to -- setting the <video> element's
 * currentTime ahead of that does nothing (the bytes for that position don't
 * exist yet), so a real seek has to ask Jellyfin to start a fresh encode at
 * the target instead. This is exactly what Jellyfin's own web client does.
 *
 * `playSessionId` identifies one continuous playback session to Jellyfin (a
 * stable id the player generates once and reuses across every seek within the
 * same viewing). Without it -- or without explicitly killing the old encode
 * before starting a new one, see stopJellyfinTranscode below -- Jellyfin can
 * keep the *previous* ffmpeg job running and just keep serving it, ignoring a
 * later startTimeTicks entirely; that's what "seeking snaps back to wherever
 * I first switched to 1080p" was.
 */
export function jellyfinTranscodeStreamUrl(
  itemId: string,
  startSeconds?: number,
  playSessionId?: string
): string {
  const params = new URLSearchParams({
    static: "false",
    container: "mp4",
    videoCodec: "h264",
    audioCodec: "aac",
    maxWidth: process.env.JELLYFIN_TRANSCODE_MAX_WIDTH || "1920",
    videoBitRate: process.env.JELLYFIN_TRANSCODE_BITRATE || "8000000",
    audioBitRate: "192000",
    api_key: JELLYFIN_API_KEY ?? "",
  });
  // Jellyfin ticks are 100-nanosecond units.
  if (startSeconds && startSeconds > 0) {
    params.set("startTimeTicks", String(Math.round(startSeconds * 10_000_000)));
  }
  if (playSessionId) params.set("PlaySessionId", playSessionId);
  return `${JELLYFIN_URL}/Videos/${itemId}/stream.mp4?${params.toString()}`;
}

/**
 * Same rationale as jellyfinTranscodeStreamUrl, but asks Jellyfin for its HLS
 * output instead of one progressive MP4. Safari (iOS and desktop) won't
 * reliably start playback against a live, growing, non-seekable progressive
 * stream -- it wants either a fully-buffered file or an HLS manifest, and
 * only the transcode itself can supply the latter for content Safari can't
 * direct-play. Chrome/Firefox don't have this problem, so they stay on the
 * simpler mp4 endpoint (see jellyfinTranscodeStreamUrl) -- see hlsSupport.ts
 * for how the player decides which one to request.
 *
 * `container: ts` (not the newer fmp4) deliberately -- it's Jellyfin's own
 * default and the most broadly compatible segment format, including with
 * Safari's native HLS decoder.
 */
/**
 * The video bitrate a live channel is re-encoded at.
 *
 * Live used to share the 8 Mbps VOD cap, which was written for 4K/1080p files.
 * IPTV feeds arrive far below that: CBS 4 Buffalo on 2026-12-19 was 720p at
 * ~3.6 Mbps, so every live viewer sent 2.2x the source's bytes up the home
 * line (the budget all remote viewers share, see streamMeter.ts) for no
 * visible gain. 6 Mbps still leaves a 1080p feed room; override with
 * JELLYFIN_LIVE_TRANSCODE_BITRATE.
 */
export function liveTranscodeBitrate(): string {
  return process.env.JELLYFIN_LIVE_TRANSCODE_BITRATE || "6000000";
}

/**
 * Note there is no start-position parameter. Jellyfin's HLS output is always a
 * complete VOD playlist of the entire title, addressed by segment index --
 * verified directly against the server, where the playlist came back
 * byte-identical (891 segments, 2671s) with and without startTimeTicks. Passing
 * one changed nothing about where playback began, so seeking and resuming are
 * both done client-side by setting currentTime; see usePlayerEngine's videoSrc.
 */
export function jellyfinHlsMasterUrl(
  itemId: string,
  playSessionId?: string,
  mediaSourceId?: string,
  // Which audio track to transcode -- the only way to play a track that is not
  // the file's default (see audioLanguageRules.ts). Jellyfin echoes it into
  // every variant/segment URL it emits, so setting it here covers the session.
  audioStreamIndex?: number | null,
  // Live TV gets its own, lower bitrate cap (liveTranscodeBitrate).
  live = false
): string {
  const params = new URLSearchParams({
    // Required by this server version -- omitting it fails the whole request
    // with HTTP 400 "The mediaSourceId field is required" before ffmpeg ever
    // starts (confirmed directly against Jellyfin). itemId is the right
    // fallback for the common case (a local file with one version) -- same
    // fallback getJellyfinSubtitleTracks already uses for the same field.
    mediaSourceId: mediaSourceId || itemId,
    videoCodec: "h264",
    audioCodec: "aac",
    maxWidth: process.env.JELLYFIN_TRANSCODE_MAX_WIDTH || "1920",
    videoBitRate: live ? liveTranscodeBitrate() : process.env.JELLYFIN_TRANSCODE_BITRATE || "8000000",
    audioBitRate: "192000",
    segmentContainer: "ts",
    api_key: JELLYFIN_API_KEY ?? "",
  });
  if (playSessionId) params.set("PlaySessionId", playSessionId);
  if (audioStreamIndex != null) params.set("AudioStreamIndex", String(audioStreamIndex));
  return `${JELLYFIN_URL}/Videos/${itemId}/master.m3u8?${params.toString()}`;
}

/**
 * An item's audio tracks, for picking the original-language one. Cached
 * briefly: every HLS master request for a title asks, and a file's tracks do
 * not change under it. A failure is not cached, and yields [] -- "play the
 * file's default", which is what happened before any of this existed.
 */
export async function getJellyfinAudioTracks(itemId: string): Promise<AudioTrack[]> {
  if (!isJellyfinConfigured()) return [];
  try {
    return await cached(
      `jellyfin-audio:${itemId}`,
      10 * 60_000,
      async () => {
        const result = await jellyfinFetch<{
          Items: {
            MediaStreams?: { Type: string; Index: number; Language?: string; IsDefault?: boolean; DisplayTitle?: string }[];
          }[];
        }>(`/Items?Ids=${itemId}&Fields=MediaStreams`);
        return (result.Items[0]?.MediaStreams ?? [])
          .filter((s) => s.Type === "Audio")
          .map((s) => ({
            index: s.Index,
            language: s.Language ?? null,
            isDefault: !!s.IsDefault,
            label: s.DisplayTitle || s.Language || `Track ${s.Index}`,
          }));
      },
      { skipCacheIf: (tracks) => tracks.length === 0 }
    );
  } catch (err) {
    console.error(`[jellyfin] getJellyfinAudioTracks failed for item ${itemId}:`, err);
    return [];
  }
}

/**
 * Raw Jellyfin URL for one HLS sub-resource -- a variant playlist or a media
 * segment -- referenced from the master playlist above. Only ever reached
 * through the hls catch-all proxy route, which rewrites the master/variant
 * playlists so the browser's own requests for these come back through us
 * instead of going straight to Jellyfin (see proxyJellyfinHlsResource).
 */
export function jellyfinHlsResourceUrl(itemId: string, path: string, query: URLSearchParams): string {
  query.set("api_key", JELLYFIN_API_KEY ?? "");
  return `${JELLYFIN_URL}/Videos/${itemId}/${path}?${query.toString()}`;
}

export type JellyfinSubtitleTrack = {
  index: number;
  label: string;
  language: string | null;
};

/**
 * Subtitle tracks Jellyfin already knows about for one item (embedded in the
 * file or sitting alongside it as an external .srt/.vtt -- Jellyfin scans
 * both the same way). Returns null if the item has no subtitle streams at
 * all, so the player can skip rendering a subtitle control entirely rather
 * than showing an empty menu.
 */
export async function getJellyfinSubtitleTracks(
  itemId: string
): Promise<{ mediaSourceId: string; tracks: JellyfinSubtitleTrack[] } | null> {
  if (!isJellyfinConfigured()) return null;
  try {
    // Not /Items/{id} -- that single-item route (UserLibraryController.GetItem)
    // throws "Guid can't be empty" on this server version when called without a
    // userId, which we don't have (Streamy authenticates as the service API
    // key, not a specific Jellyfin user). The list route below is the same
    // query shape every other lookup in this file already uses successfully.
    const result = await jellyfinFetch<{
      Items: {
        MediaSources?: { Id: string }[];
        MediaStreams?: {
          Type: string;
          Index: number;
          DisplayTitle?: string;
          Language?: string;
          IsExternal?: boolean;
          Codec?: string;
          IsTextSubtitleStream?: boolean;
        }[];
      }[];
    }>(`/Items?Ids=${itemId}&Fields=MediaStreams,MediaSources`);
    const item = result.Items[0];
    if (!item) return null;
    const mediaSourceId = item.MediaSources?.[0]?.Id ?? itemId;
    const tracks = (item.MediaStreams ?? [])
      // Text subtitles only. Image-based ones (PGS/VobSub, from Blu-ray and
      // DVD rips) cannot become WebVTT -- Jellyfin answers 400 -- so offering
      // them meant a menu item, or a default, that showed nothing: JoJo
      // "had English subtitles" that never appeared. The subtitle-ocr job on
      // mediabox turns those into .srt sidecars, which show up here as text.
      .filter((s) => s.Type === "Subtitle" && s.IsTextSubtitleStream !== false)
      // English and Spanish only (Jake, 2026-09-29). Untagged tracks stay: they
      // are almost always English -- The Wire's only subtitles carry no tag --
      // and dropping them would leave those titles with none at all.
      .filter((s) => isAllowedSubtitleLanguage(s.Language))
      .map((s) => ({
        index: s.Index,
        label: s.DisplayTitle || s.Language || `Track ${s.Index}`,
        language: s.Language ?? null,
      }));
    if (tracks.length === 0) return null;
    return { mediaSourceId, tracks };
  } catch (err) {
    console.error(`[jellyfin] getJellyfinSubtitleTracks failed for item ${itemId}:`, err);
    return null;
  }
}

/**
 * The title's trickplay thumbnails -- see trickplayRules.ts -- or null when
 * Jellyfin has not made them yet. They are generated in the background
 * (library option + the "Generate Trickplay Images" task), so a new download
 * has none for a while.
 */
export async function getJellyfinTrickplay(itemId: string): Promise<(TrickplayManifest & { mediaSourceId: string }) | null> {
  if (!isJellyfinConfigured()) return null;
  try {
    // The list route, for the reason given in getJellyfinSubtitleTracks.
    const result = await jellyfinFetch<{
      Items: { Trickplay?: Record<string, Record<string, Partial<Record<string, number>>>> }[];
    }>(`/Items?Ids=${itemId}&Fields=Trickplay`);
    return pickTrickplay(result.Items[0]?.Trickplay);
  } catch (err) {
    console.error(`[jellyfin] getJellyfinTrickplay failed for item ${itemId}:`, err);
    return null;
  }
}

/** One sheet of trickplay frames. */
export function jellyfinTrickplaySheetUrl(itemId: string, mediaSourceId: string, width: number, sheet: number): string {
  return `${JELLYFIN_URL}/Videos/${itemId}/Trickplay/${width}/${sheet}.jpg?mediaSourceId=${encodeURIComponent(mediaSourceId)}&api_key=${JELLYFIN_API_KEY}`;
}

/** Jellyfin transcodes any subtitle format to WebVTT on request -- a plain <track> element can use this directly. */
export function jellyfinSubtitleStreamUrl(itemId: string, mediaSourceId: string, index: number): string {
  return `${JELLYFIN_URL}/Videos/${itemId}/${mediaSourceId}/Subtitles/${index}/Stream.vtt?api_key=${JELLYFIN_API_KEY}`;
}

// Tracks that direct play silently fails on rather than erroring: the
// browser plays what it can decode and just drops or blanks the rest, so
// there's no error event to react to -- confirmed live, twice, on real
// titles:
//  - The Wire S1E1 (HEVC 8-bit / AC3): picture flickering from a marginal
//    hardware decode path, no audio whatsoever.
//  - The Studio S1E1 (HEVC 10-bit / AAC): audio played completely normally,
//    picture was solid black -- the opposite failure, same root codec.
// None of this is guesswork about what browsers support -- Chrome
// specifically never ships AC3/DTS/TrueHD decode at all (licensing, not a
// bug), and HEVC support is inconsistent enough across browsers/GPUs/OSes
// (frequently no license for it on Windows at all) that "plays, but
// something's silently wrong" is the realistic outcome, not a clean error.
const AUDIO_CODECS_NEEDING_TRANSCODE = new Set(["ac3", "eac3", "dts", "truehd"]);
const VIDEO_CODECS_NEEDING_TRANSCODE = new Set(["hevc", "h265"]);

/**
 * Whether this item's audio or video track uses a codec direct play can't
 * reliably deliver -- see AUDIO_CODECS_NEEDING_TRANSCODE and
 * VIDEO_CODECS_NEEDING_TRANSCODE. Used to skip straight to the transcode
 * instead of attempting (and silently failing at) direct play first.
 */
export async function needsForcedTranscode(itemId: string, userAgent?: string | null): Promise<boolean> {
  if (!isJellyfinConfigured()) return false;
  try {
    const result = await jellyfinFetch<{
      Items: {
        Container?: string;
        MediaStreams?: { Type: string; Codec?: string }[];
        MediaSources?: { Container?: string }[];
      }[];
    }>(`/Items?Ids=${itemId}&Fields=MediaStreams,MediaSources`);
    const item = result.Items[0];
    const streams = item?.MediaStreams ?? [];
    const audioCodec = streams.find((s) => s.Type === "Audio")?.Codec?.toLowerCase();
    const videoCodec = streams.find((s) => s.Type === "Video")?.Codec?.toLowerCase();
    // The container too, for this browser -- see directPlayRules.ts: Safari
    // given an .mkv neither plays it nor errors, so the fallback never fires.
    const container = item?.MediaSources?.[0]?.Container ?? item?.Container;
    return (
      (!!audioCodec && AUDIO_CODECS_NEEDING_TRANSCODE.has(audioCodec)) ||
      (!!videoCodec && VIDEO_CODECS_NEEDING_TRANSCODE.has(videoCodec)) ||
      containerBlocksDirectPlay(container, userAgent)
    );
  } catch (err) {
    console.error(`[jellyfin] needsForcedTranscode failed for item ${itemId}:`, err);
    return false;
  }
}

/**
 * Kills the ffmpeg job behind one transcode session. Call this before asking
 * for a new position in the same playback (see jellyfinTranscodeStreamUrl) --
 * without it, Jellyfin can leave the old encode running and just keep serving
 * that instead of honouring the new startTimeTicks. Best-effort: a seek
 * should still proceed even if this fails (nothing was playing from the old
 * job anymore either way once the browser moves on).
 */
export async function stopJellyfinTranscode(playSessionId: string): Promise<void> {
  if (!isJellyfinConfigured() || !playSessionId) return;
  try {
    await fetch(
      `${JELLYFIN_URL}/Videos/ActiveEncodings?deviceId=streamy&playSessionId=${encodeURIComponent(playSessionId)}`,
      {
        method: "DELETE",
        headers: { "X-Emby-Token": JELLYFIN_API_KEY! },
        signal: AbortSignal.timeout(JELLYFIN_TIMEOUT_MS),
      }
    );
  } catch (err) {
    console.error(`[jellyfin] stopJellyfinTranscode failed for session ${playSessionId}:`, err);
  }
}

/**
 * Tells Jellyfin one transcode session is still being watched, so its
 * one-minute kill timer starts over. Fire-and-forget: a missed ping costs
 * nothing by itself, and the next one is 30 s away (playbackKeepalive.ts).
 */
export function pingJellyfinPlaySession(playSessionId: string): void {
  if (!isJellyfinConfigured() || !playSessionId) return;
  void fetch(`${JELLYFIN_URL}/Sessions/Playing/Ping?playSessionId=${encodeURIComponent(playSessionId)}`, {
    method: "POST",
    headers: { "X-Emby-Token": JELLYFIN_API_KEY! },
    signal: AbortSignal.timeout(JELLYFIN_TIMEOUT_MS),
  }).catch(() => {});
}

// Jellyfin stores position as 100ns "ticks" -- its own long-standing unit,
// shared with .NET's TimeSpan. 10,000,000 ticks per second.
const TICKS_PER_SECOND = 10_000_000;

export type JellyfinUserData = { seconds: number | null; played: boolean; lastPlayedAt: Date | null };

/**
 * The shared account's full state for one item: position, whether it's
 * finished, and when it was last played -- the timestamp is what lets the two
 * sides reconcile by recency (progressSyncRules.ts) instead of by position.
 */
export async function getJellyfinUserData(itemId: string, jellyfinUserId: string | null): Promise<JellyfinUserData | null> {
  if (!isJellyfinConfigured() || !jellyfinUserId) return null;
  try {
    const data = await jellyfinFetch<{ PlaybackPositionTicks?: number; Played?: boolean; LastPlayedDate?: string | null }>(
      `/UserItems/${itemId}/UserData?userId=${encodeURIComponent(jellyfinUserId)}`
    );
    const last = data.LastPlayedDate ? new Date(data.LastPlayedDate) : null;
    return {
      seconds: data.PlaybackPositionTicks ? Math.floor(data.PlaybackPositionTicks / TICKS_PER_SECOND) : null,
      played: Boolean(data.Played),
      lastPlayedAt: last && !Number.isNaN(last.getTime()) ? last : null,
    };
  } catch (err) {
    console.error(`[jellyfin] getJellyfinUserData failed for item ${itemId}:`, err);
    return null;
  }
}

/**
 * Forgets that a person watched something, on their own Jellyfin account:
 * position, played flag and last-played date all cleared.
 *
 * The other half of deleting watch history in Streamy. Without it the next
 * pull (progressSync.ts) reads Jellyfin's record of the same watch as news and
 * writes the deleted row straight back, and the Roku goes on offering to
 * resume it.
 *
 * Works from the account's own watched list rather than a library lookup, so
 * it finds a title whether or not its file is still there, and a full clear
 * is two reads plus one small request per title.
 *
 * Returns false when Jellyfin could not be asked or a title could not be
 * cleared: the caller must then leave Streamy's rows alone, or they would
 * reappear by themselves. True when there was nothing to clear.
 */
export async function clearJellyfinWatchState(jellyfinUserId: string | null, target: HistoryTarget): Promise<boolean> {
  if (!isJellyfinConfigured() || !jellyfinUserId) return true;
  const uid = encodeURIComponent(jellyfinUserId);
  type Item = {
    Id: string;
    Type?: string;
    SeriesId?: string;
    ParentIndexNumber?: number;
    IndexNumber?: number;
    ProviderIds?: Record<string, string>;
  };
  const list = (filter: string) =>
    jellyfinFetch<{ Items: Item[] }>(
      `/Items?userId=${uid}&Recursive=true&Filters=${filter}&IncludeItemTypes=Movie,Episode&fields=ProviderIds`
    );
  try {
    const [played, resumable] = await Promise.all([list("IsPlayed"), list("IsResumable")]);
    const items = [...new Map([...played.Items, ...resumable.Items].map((i) => [i.Id, i])).values()];

    const seriesTmdb = new Map<string, string>();
    const seriesIds = [...new Set(items.map((i) => i.SeriesId).filter((x): x is string => Boolean(x)))];
    // Only a single-episode delete needs to know which show an episode belongs to.
    if (target.kind === "episode") {
      for (let i = 0; i < seriesIds.length; i += 100) {
        const series = await jellyfinFetch<{ Items: { Id: string; ProviderIds?: Record<string, string> }[] }>(
          `/Items?ids=${seriesIds.slice(i, i + 100).join(",")}&fields=ProviderIds`
        );
        for (const s of series.Items) {
          const tmdb = s.ProviderIds?.Tmdb ?? s.ProviderIds?.tmdb;
          if (tmdb) seriesTmdb.set(s.Id, tmdb);
        }
      }
    }

    const wanted = items.filter((i) => {
      if (i.Type !== "Movie" && i.Type !== "Episode") return false;
      const tmdbId =
        i.Type === "Movie" ? i.ProviderIds?.Tmdb ?? i.ProviderIds?.tmdb : i.SeriesId ? seriesTmdb.get(i.SeriesId) : undefined;
      return targetCovers(target, {
        type: i.Type,
        tmdbId: tmdbId ?? null,
        season: i.ParentIndexNumber ?? null,
        episode: i.IndexNumber ?? null,
      });
    });

    // A few at a time: a long history is hundreds of these.
    let failed = 0;
    for (let i = 0; i < wanted.length; i += 8) {
      const results = await Promise.allSettled(
        wanted.slice(i, i + 8).map((item) => jellyfinFetch(`/UserPlayedItems/${item.Id}?userId=${uid}`, { method: "DELETE" }))
      );
      failed += results.filter((r) => r.status === "rejected").length;
    }
    if (failed) console.error(`[jellyfin] clearJellyfinWatchState: ${failed} of ${wanted.length} not cleared`);
    return failed === 0;
  } catch (err) {
    console.error("[jellyfin] clearJellyfinWatchState failed:", err);
    return false;
  }
}

export type JellyfinActivity = {
  type: "Movie" | "Episode";
  /** The movie's TMDB id, or the series' for an episode. */
  tmdbId: string;
  seasonNumber: number | null;
  episodeNumber: number | null;
  seconds: number;
  runtimeSeconds: number | null;
  played: boolean;
  lastPlayedAt: Date;
};

/**
 * What the shared account has watched lately -- in progress, and finished --
 * with TMDB ids, for pulling Roku/Jellyfin progress into Streamy.
 */
export async function getJellyfinRecentActivity(jellyfinUserId: string, limit = 40): Promise<JellyfinActivity[]> {
  if (!isJellyfinConfigured() || !jellyfinUserId) return [];
  const uid = encodeURIComponent(jellyfinUserId);
  type Item = {
    Type?: string;
    SeriesId?: string;
    ParentIndexNumber?: number;
    IndexNumber?: number;
    RunTimeTicks?: number;
    ProviderIds?: Record<string, string>;
    UserData?: { PlaybackPositionTicks?: number; Played?: boolean; LastPlayedDate?: string | null };
  };
  try {
    const [resume, played] = await Promise.all([
      jellyfinFetch<{ Items: Item[] }>(
        `/UserItems/Resume?userId=${uid}&limit=${limit}&fields=ProviderIds&includeItemTypes=Movie,Episode`
      ),
      jellyfinFetch<{ Items: Item[] }>(
        `/Items?userId=${uid}&Recursive=true&Filters=IsPlayed&SortBy=DatePlayed&SortOrder=Descending&Limit=${limit}&IncludeItemTypes=Movie,Episode&fields=ProviderIds`
      ),
    ]);
    const items = [...resume.Items, ...played.Items];
    // Episodes carry their series' id, not its TMDB id; one lookup for all of them.
    const seriesIds = [...new Set(items.map((i) => i.SeriesId).filter((x): x is string => Boolean(x)))];
    const seriesTmdb = new Map<string, string>();
    if (seriesIds.length) {
      const series = await jellyfinFetch<{ Items: { Id: string; ProviderIds?: Record<string, string> }[] }>(
        `/Items?ids=${seriesIds.join(",")}&fields=ProviderIds`
      );
      for (const s of series.Items) {
        const tmdb = s.ProviderIds?.Tmdb ?? s.ProviderIds?.tmdb;
        if (tmdb) seriesTmdb.set(s.Id, tmdb);
      }
    }
    const out: JellyfinActivity[] = [];
    for (const i of items) {
      const last = i.UserData?.LastPlayedDate ? new Date(i.UserData.LastPlayedDate) : null;
      if (!last || Number.isNaN(last.getTime())) continue;
      const isEpisode = i.Type === "Episode";
      const tmdbId = isEpisode ? (i.SeriesId ? seriesTmdb.get(i.SeriesId) : undefined) : i.ProviderIds?.Tmdb ?? i.ProviderIds?.tmdb;
      if (!tmdbId || (i.Type !== "Movie" && !isEpisode)) continue;
      if (isEpisode && (i.ParentIndexNumber == null || i.IndexNumber == null)) continue;
      out.push({
        type: isEpisode ? "Episode" : "Movie",
        tmdbId,
        seasonNumber: isEpisode ? i.ParentIndexNumber! : null,
        episodeNumber: isEpisode ? i.IndexNumber! : null,
        seconds: Math.floor((i.UserData?.PlaybackPositionTicks ?? 0) / TICKS_PER_SECOND),
        runtimeSeconds: i.RunTimeTicks ? Math.floor(i.RunTimeTicks / TICKS_PER_SECOND) : null,
        played: Boolean(i.UserData?.Played),
        lastPlayedAt: last,
      });
    }
    return out;
  } catch (err) {
    console.error("[jellyfin] getJellyfinRecentActivity failed:", err);
    return [];
  }
}


/**
 * Writes a Streamy user's saved progress to their own Jellyfin account
 * (jellyfinAccounts.ts), so a later Roku session picks up where a Streamy web
 * session left off -- the other half of getJellyfinUserData.
 * Fire-and-forget from callers (saveProgress already is): a failure here
 * shouldn't affect Streamy's own, already-saved progress.
 */
export async function setJellyfinPlaybackPositionSeconds(
  itemId: string,
  seconds: number,
  jellyfinUserId: string | null
): Promise<void> {
  if (!isJellyfinConfigured() || !jellyfinUserId || seconds < 0) return;
  try {
    await jellyfinFetch(`/UserItems/${itemId}/UserData?userId=${encodeURIComponent(jellyfinUserId)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // LastPlayedDate too, so Jellyfin's clock records this save and the two
      // sides can be reconciled by recency (see progressSyncRules.ts).
      body: JSON.stringify({
        PlaybackPositionTicks: Math.floor(seconds * TICKS_PER_SECOND),
        LastPlayedDate: new Date().toISOString(),
      }),
    });
  } catch (err) {
    console.error(`[jellyfin] setJellyfinPlaybackPositionSeconds failed for item ${itemId}:`, err);
  }
}

/**
 * When the "Scan Media Library" scheduled task last completed, straight from
 * Jellyfin's own /ScheduledTasks -- confirmed live against the real server
 * (Key: "RefreshLibrary", on a 12h IntervalTrigger; requestJellyfinLibraryScan
 * above triggers extra ad-hoc runs on top of that, so in practice it's
 * usually more recent than 12h). Null on any failure -- unconfigured,
 * unreachable, or the task genuinely missing from this Jellyfin version --
 * so the health check can report "unknown" rather than a false "down".
 */
export async function getJellyfinLibraryScanStatus(): Promise<{
  lastCompletedAt: Date | null;
  running: boolean;
} | null> {
  if (!isJellyfinConfigured()) return null;
  try {
    const tasks = await jellyfinFetch<
      { Key: string; State: string; LastExecutionResult?: { EndTimeUtc?: string; Status?: string } }[]
    >("/ScheduledTasks");
    const task = tasks.find((t) => t.Key === "RefreshLibrary");
    if (!task) return null;
    const completed = task.LastExecutionResult?.Status === "Completed";
    return {
      lastCompletedAt:
        completed && task.LastExecutionResult?.EndTimeUtc ? new Date(task.LastExecutionResult.EndTimeUtc) : null,
      running: task.State === "Running",
    };
  } catch (err) {
    console.error("[jellyfin] getJellyfinLibraryScanStatus failed:", err);
    return null;
  }
}

/**
 * How many of Jellyfin's active sessions are currently transcoding, as a
 * proxy for GPU load on the mediabox's 1050 Ti -- there's no direct GPU
 * metrics exporter running there, but every transcode is NVENC work on that
 * one card, so this session count is a faithful stand-in without needing to
 * add one. TranscodingInfo is only present on a session actively
 * transcoding (confirmed against Jellyfin's documented session shape --
 * absent on idle/direct-play sessions, both seen live). Null on failure, not
 * 0, so "nothing transcoding" and "couldn't check" stay distinguishable.
 */
export async function getJellyfinActiveTranscodeCount(): Promise<number | null> {
  if (!isJellyfinConfigured()) return null;
  try {
    const sessions = await jellyfinFetch<{ TranscodingInfo?: unknown }[]>("/Sessions");
    return sessions.filter((s) => s.TranscodingInfo != null).length;
  } catch (err) {
    console.error("[jellyfin] getJellyfinActiveTranscodeCount failed:", err);
    return null;
  }
}

/**
 * The item's intro, recap and credits times -- see episodeSegmentRules.ts.
 * Never throws: a lookup that fails just means no skip buttons.
 */
export async function getJellyfinSegments(itemId: string): Promise<EpisodeSegments> {
  if (!isJellyfinConfigured()) return NO_SEGMENTS;
  try {
    // List route for the chapters, for the reason given in getJellyfinSubtitleTracks.
    const [segments, items] = await Promise.all([
      jellyfinFetch<{ Items?: JellyfinSegment[] }>(`/MediaSegments/${itemId}`).catch(() => ({ Items: [] })),
      jellyfinFetch<{ Items: { RunTimeTicks?: number; IndexNumber?: number; Chapters?: JellyfinChapter[] }[] }>(
        `/Items?Ids=${itemId}&Fields=Chapters`
      ),
    ]);
    const item = items.Items[0];
    return parseSegments(segments.Items, item?.Chapters, item?.RunTimeTicks, item?.IndexNumber ?? null);
  } catch (err) {
    console.error(`[jellyfin] getJellyfinSegments failed for item ${itemId}:`, err);
    return NO_SEGMENTS;
  }
}

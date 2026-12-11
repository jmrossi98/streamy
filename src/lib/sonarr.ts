/**
 * Sonarr API client (server-side only). Set SONARR_URL/SONARR_API_KEY/
 * SONARR_ROOT_FOLDER/SONARR_QUALITY_PROFILE_ID in env to enable.
 * Sonarr is keyed by TVDB id, not TMDB — tvdbIdForTmdb() resolves the TVDB id
 * via TMDB's own external_ids endpoint, then Sonarr's `tmdb:` lookup when TMDB
 * has no link, so this is still deterministic ID matching, never fuzzy title
 * search.
 */

import { unsearchedBacklog } from "./searchBacklogRules";
import { episodeLabel, wantedEpisodes, wholeShowEpisodes, type EpisodeForWanted, type WantedEpisode } from "./wantedEpisodeRules";
import { episodeSearchesToCancel, seriesSearchesToCancel, type ArrCommand } from "./cancelRules";
import { earliestDownloaded } from "./playStartRules";
import {
  countBlockingSearches,
  coversWholeSeason,
  planSearches,
  SEASON_SEARCH_MIN_EPISODES,
  seasonKey,
  seriesRefreshPending,
  type SearchCandidate,
  type SonarrCommand,
} from "./searchQueueRules";
import { cached } from "./ttlCache";
import { getTmdbSeasonLayout, getTvExternalIds } from "./tmdb";
import { tvdbIdFromLookup, type SonarrLookupHit } from "./tvdbIdRules";
import { seasonInOtherNumbering, toOtherNumbering, type TmdbLayout } from "./episodeNumbering";
import { clientRemoval, deleteTorrents } from "./qbittorrent";
import { getJellyfinSeasonEpisodesOnDisk } from "./jellyfin";
import { listSabJobs, type SabJob } from "./sabnzbd";
import { unlistedShowStatuses } from "./tvJobRules";
import { requestUnlistedEpisodes, unlistedSearchStates } from "./unlistedGrabs";
import { classifyBadRelease, type BlocklistRecord } from "./downloadHealthRules";
import { expireBlocklist, QUEUE_PAGE_SIZE, toQueueHealth } from "./radarr";
import { computeProgress } from "./radarr";
import { normalizeProtocol, type DownloadProtocol } from "./radarr";
import { IMPORTING_STATES } from "./radarr";
import { isConfidenceBlockedQueueItem, type QueueItemForImportCheck } from "./radarr";
import { isSearchStale } from "./radarr";
import {
  overrideLanguages,
  pickAcceptedRelease,
  pickUnmatchedEpisode,
  pickUnmatchedSeasonPack,
  type SeasonRelease,
} from "./seasonDeepSearchRules";
import { fileBaseName } from "./radarr";
import { protocolsFromHistory, type HistoryEvent } from "./historyProtocolRules";
import { TITLE_HISTORY_HOLD_MS } from "./radarr";
import { forgetShared, inBatches, sharedRead } from "./sharedRead";
import { compactEpisode, episodeStore, scheduleEpisodeStoreSave, type StoredEpisode } from "./sonarrEpisodeStore";
import { resolveQualityProfileId, type QualityTier } from "./qualityTier";
import { episodeQueries, namesEpisode, pushTitle, rankTextResults, TEXT_SEARCH_EVERY_MS } from "./textSearchRules";
import { prowlarrTextSearch, PROWLARR_TV } from "./prowlarr";
import type {
  MediaRequestStatus,
  LiveStatus,
  ActiveDownload,
  CompletedDownload,
  QueueHealth,
  RadarrHealthIssue,
} from "./radarr";
import { PACK_IMPORT_MAX_TRIES } from "./manualPackRules";
import { isDuplicateGrab, sameDownload, type GrabQueueRecord } from "./duplicateGrabRules";
import { followPlan, followSeriesUpdate, isFollowing, latestSeason, type FollowEpisode } from "./newEpisodeRules";

const SONARR_URL = process.env.SONARR_URL?.replace(/\/$/, "");
const SONARR_API_KEY = process.env.SONARR_API_KEY;
const SONARR_ROOT_FOLDER = process.env.SONARR_ROOT_FOLDER;
const SONARR_QUALITY_PROFILE_ID = process.env.SONARR_QUALITY_PROFILE_ID;
// Unset until a 4K profile is configured; every tier then resolves to HD.
const SONARR_QUALITY_PROFILE_ID_4K = process.env.SONARR_QUALITY_PROFILE_ID_4K;

export function isSonarrConfigured(): boolean {
  return !!(
    SONARR_URL &&
    SONARR_API_KEY &&
    SONARR_ROOT_FOLDER &&
    SONARR_QUALITY_PROFILE_ID &&
    !Number.isNaN(Number(SONARR_QUALITY_PROFILE_ID))
  );
}

// Bridges the gap between "we just told Sonarr to search this episode" and
// Sonarr actually updating the episode's own lastSearchTime, which lags
// behind the request -- confirmed live: EpisodeSearch is a queued async
// command, so lastSearchTime still reads whenever the *previous* search
// happened until this new one is actually processed. For an episode that had
// already gone stale from an earlier failed attempt, that meant a fresh
// "Search again" (or a first-time request landing on an episode Sonarr's own
// RSS pass had already tried) read isSearchStale() as true again for as long
// as the new command took to get to it -- reported live as "Severance E5
// said no releases found, then a few moments later showed 68%" for a search
// that had been running the entire time. Cleared lazily (checked on read, no
// separate sweep needed): each check either uses an entry or evicts it once
// stale, so this never grows unbounded over a long-running process.
const RECENT_SEARCH_GRACE_MS = 3 * 60 * 1000;
const recentlyTriggeredSearches = new Map<number, number>();

// Exported for tests only -- every real call site is in this file.
export function markEpisodeSearchTriggered(episodeId: number): void {
  recentlyTriggeredSearches.set(episodeId, Date.now());
}

export function hasRecentlyTriggeredSearch(episodeId: number): boolean {
  const at = recentlyTriggeredSearches.get(episodeId);
  if (at == null) return false;
  if (Date.now() - at > RECENT_SEARCH_GRACE_MS) {
    recentlyTriggeredSearches.delete(episodeId);
    return false;
  }
  return true;
}

// Unbounded before this. A large legacy show (e.g. a hundred-plus episode
// back catalog) makes Sonarr do real synchronous work fetching metadata for
// every episode when it's added, which can genuinely take a while -- but with
// no timeout anywhere in the chain (this call, or the client's fetch behind
// it), that showed up as "stuck on starting" forever with zero feedback
// rather than a bounded wait or a clear error.
const ARR_FETCH_TIMEOUT_MS = 15_000;

/**
 * Backoff for a read that could not connect at all. Sonarr's web server
 * saturates for short stretches under search load -- its accept queue was
 * measured full (513 waiting) while the process was still alive -- and a
 * single attempt turned that into a request that failed outright and showed
 * "Retry". Two more tries over about five seconds ride it out.
 */
const CONNECT_RETRY_DELAYS_MS = [1_500, 4_000];

function isConnectFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { cause?: { code?: string } }).cause?.code ?? "";
  return err.message === "fetch failed" || /ECONN|UND_ERR_CONNECT|EHOSTUNREACH|ETIMEDOUT/.test(code);
}

async function sonarrFetch<T>(path: string, init?: RequestInit): Promise<T> {
  // Only reads are retried. Repeating a POST whose response was lost could
  // start the same search twice, which is worse than asking the viewer.
  const method = (init?.method ?? "GET").toUpperCase();
  const delays = method === "GET" ? CONNECT_RETRY_DELAYS_MS : [];
  let res: Response;
  for (let attempt = 0; ; attempt += 1) {
    try {
      res = await fetch(`${SONARR_URL}${path}`, {
        ...init,
        headers: {
          "X-Api-Key": SONARR_API_KEY!,
          "Content-Type": "application/json",
          ...(init?.headers ?? {}),
        },
        signal: init?.signal ?? AbortSignal.timeout(ARR_FETCH_TIMEOUT_MS),
      });
      break;
    } catch (err) {
      if (attempt >= delays.length || !isConnectFailure(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Sonarr API error: ${res.status} ${body}`.trim());
  }
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/** Any episode file on disk means "available"; otherwise check the active queue. */
/**
 * "requested" (still actively searching) vs "noReleaseFound" (searched, came
 * up empty) -- see the Radarr twin (isSearchStale) for the full rationale.
 * A series has no single lastSearchTime of its own, so this rolls its
 * monitored, fileless episodes up: only reports noReleaseFound once *every*
 * one of them has an individually stale search, so a show that's still
 * mid-search on some episodes doesn't get flagged early.
 */
async function resolveSonarrStatus(series: {
  id: number;
  statistics?: { episodeFileCount?: number };
}): Promise<MediaRequestStatus> {
  if ((series.statistics?.episodeFileCount ?? 0) > 0) return "available";
  const queue = await sonarrFetch<{ records: { seriesId: number }[] }>(`/api/v3/queue?pageSize=${QUEUE_PAGE_SIZE}`);
  if (queue.records.some((r) => r.seriesId === series.id)) return "downloading";

  const episodes = await sonarrFetch<
    { monitored: boolean; hasFile: boolean; lastSearchTime?: string | null }[]
  >(`/api/v3/episode?seriesId=${series.id}`);
  const wanted = episodes.filter((e) => e.monitored && !e.hasFile);
  const allStale = wanted.length > 0 && wanted.every((e) => isSearchStale(e.lastSearchTime));
  return allStale ? "noReleaseFound" : "requested";
}

/** Total size on disk across every episode file Sonarr is tracking. */
export async function getSonarrTvSize(): Promise<number | null> {
  if (!isSonarrConfigured()) return null;
  try {
    const series = await sonarrFetch<{ statistics?: { sizeOnDisk?: number } }[]>(
      "/api/v3/series"
    );
    return series.reduce((sum, s) => sum + (s.statistics?.sizeOnDisk ?? 0), 0);
  } catch (err) {
    console.error("[sonarr] getSonarrTvSize failed:", err);
    return null;
  }
}

/**
 * Re-derives a show's live status straight from Sonarr, bypassing whatever
 * Streamy's own MediaRequest row currently says. Used to catch downloads that
 * were cancelled or removed directly in Sonarr/qBittorrent (outside
 * Streamy's request flow), since the webhook that would normally flip status
 * never fires for that.
 */
export async function getSonarrLiveStatus(sonarrId: number): Promise<LiveStatus | null> {
  if (!isSonarrConfigured()) return null;
  try {
    const series = await sonarrFetch<{
      id: number;
      monitored: boolean;
      statistics?: { episodeFileCount?: number };
    }>(`/api/v3/series/${sonarrId}`);
    if ((series.statistics?.episodeFileCount ?? 0) > 0) return "available";
    // Nothing monitored means Sonarr will never search -- reporting that as
    // "searching" leaves the button spinning forever. See the Radarr twin.
    if (!series.monitored) return "cancelled";
    return resolveSonarrStatus(series);
  } catch (err) {
    console.error(`[sonarr] getSonarrLiveStatus failed for ${sonarrId}:`, err);
    return null;
  }
}

/** Live download percent (0-100) for a series currently in Sonarr's active queue. */
export async function getSonarrDownloadProgress(sonarrId: number): Promise<number | null> {
  if (!isSonarrConfigured()) return null;
  try {
    const queue = await sonarrFetch<{ records: { seriesId: number; size: number; sizeleft: number }[] }>(
      `/api/v3/queue?pageSize=${QUEUE_PAGE_SIZE}`
    );
    const entry = queue.records.find((r) => r.seriesId === sonarrId);
    if (!entry || !entry.size) return null;
    return Math.round(((entry.size - entry.sizeleft) / entry.size) * 100);
  } catch (err) {
    console.error("[sonarr] getSonarrDownloadProgress failed:", err);
    return null;
  }
}

/**
 * The downloads panel refreshes every 5 s while anything is active; one queue
 * read per refresh. It used to be 2 s so each refresh saw new progress, but
 * progress now comes from the download clients (clientProgress.ts) -- Sonarr's
 * own figure only moves when its RefreshMonitoredDownloads task gets a turn,
 * which behind a season search can be minutes -- so this read only has to say
 * what is in flight.
 */
const ACTIVE_QUEUE_TTL_MS = 5_000;

/** Every episode currently in Sonarr's active download queue, with live progress. */
export async function getSonarrActiveDownloads(): Promise<ActiveDownload[]> {
  if (!isSonarrConfigured()) return [];
  try {
    // Shared: the panel's renders overlap when Sonarr is slow -- see sharedRead.ts.
    const queue = await sharedRead("sonarr:queue:active", ACTIVE_QUEUE_TTL_MS, () => sonarrFetch<{
      records: {
        id: number;
        seriesId: number;
        episodeId?: number;
        title: string;
        size: number;
        sizeleft: number;
        added?: string;
        protocol?: string;
        downloadId?: string;
        trackedDownloadState?: string;
        statusMessages?: { messages?: string[] }[];
      }[];
    }>(`/api/v3/queue?pageSize=${QUEUE_PAGE_SIZE}`));
    return queue.records.map((r) => {
      const unsafe = classifyBadRelease(r);
      return {
        queueId: r.id,
        downloadId: r.downloadId,
        startedAt: r.added ?? null,
        externalId: r.seriesId,
        episodeId: r.episodeId,
        title: r.title,
        progress: computeProgress(r.size, r.sizeleft),
        protocol: normalizeProtocol(r.protocol),
        sizeBytes: r.size > 0 ? r.size : null,
        importing: !unsafe && IMPORTING_STATES.has(r.trackedDownloadState ?? ""),
        ...(unsafe ? { unsafe } : {}),
      };
    });
  } catch (err) {
    console.error("[sonarr] getSonarrActiveDownloads failed:", err);
    return [];
  }
}

export type CompletedEpisode = {
  /** Sonarr's episode id -- what a per-episode delete targets. */
  episodeId: number;
  seriesId: number;
  /** The file's own name -- what the episode row shows. */
  title: string;
  /** The show's name, from the same series list the files came from, so the
   *  panel can head the show's group with it even when the per-series read
   *  behind getSonarrSeriesPlaces times out under search load. Without this a
   *  finished show was headed by its first episode's release name. */
  seriesTitle: string;
  protocol?: DownloadProtocol;
  sizeBytes: number | null;
  /** When the file landed in the library, for "recently added" ordering. */
  addedAt: string | null;
};

/** See getRadarrCompletedProtocols for the rationale -- same recovery, keyed
 *  by episode rather than series, since a show's episodes can each have come
 *  from either protocol. */
/**
 * Cached, because the downloads panel auto-refreshes every 2.5 seconds and
 * this is a 1000-record history query that measured 3.1s against the real
 * instance. Uncached, every render started a query that outlived the
 * interval that triggered it, so the requests overlapped permanently and
 * the panel's spinner had no quiet moment to stop in.
 *
 * 30s rather than something tighter: this only maps an episode to the
 * protocol it arrived over, which never changes once the grab happened.
 * The worst staleness is a just-downloaded episode showing no protocol
 * badge for a few seconds.
 */
const PROTOCOL_CACHE_TTL_MS = 30_000;

/**
 * How far back the grab history is read on each refresh. It was 1000 grabs,
 * which Sonarr took 6-7 s to serialise for the production box (2026-10-25):
 * on its own that overran the panel's 6 s budget, so a freshly started server
 * never got to show a finished episode. An episode's protocol never changes
 * once it has been grabbed, so what one read learns is kept (below) and each
 * refresh only needs the grabs since; the fallback for anything older is the
 * series' own history (seriesProtocols).
 */
const GRAB_HISTORY_PAGE = 300;

export async function getSonarrCompletedProtocols(): Promise<Map<number, DownloadProtocol>> {
  if (!isSonarrConfigured()) return new Map();
  try {
    // The expired map is handed back while the history read refreshes
    // behind it -- a badge can be a minute late; a render cannot wait.
    return await cached(
      "sonarr:grab-history",
      PROTOCOL_CACHE_TTL_MS,
      async () => {
        const history = await sonarrFetch<{
          records: { episodeId?: number; date: string; data?: { protocol?: string } }[];
        }>(`/api/v3/history?pageSize=${GRAB_HISTORY_PAGE}&eventType=1&sortKey=date&sortDirection=descending`);
        // Remembered across restarts (sonarrEpisodeStore.ts).
        const known = episodeStore().protocols;
        // Newest first, so the first protocol seen for an episode is its latest grab.
        const seen = new Set<number>();
        for (const r of history.records) {
          if (r.episodeId == null || seen.has(r.episodeId)) continue;
          seen.add(r.episodeId);
          const protocol = normalizeProtocol(r.data?.protocol);
          if (known.get(r.episodeId) !== protocol) {
            known.set(r.episodeId, protocol);
            scheduleEpisodeStoreSave();
          }
        }
        return new Map(known);
      },
      { staleWhileRevalidate: true }
    );
  } catch (err) {
    // A rejection is never cached, so a transient error does not blank the
    // badges for the next 30 seconds.
    console.error("[sonarr] getSonarrCompletedProtocols failed:", err);
    return new Map();
  }
}

/**
 * Every downloaded episode, listed individually.
 *
 * Deliberately per-episode rather than per-series: movies appear one row per
 * film, so collapsing a whole show into a single "Severance" row made TV look
 * like it was missing from the panel, and left no way to delete one episode
 * without taking the entire series with it.
 */
/**
 * How long the completed-episodes list is reused.
 *
 * Building it costs the series list plus two calls per series with files --
 * about forty requests with the current library -- and the downloads panel
 * re-rendered it every 2.5 seconds while open. That was roughly sixteen
 * requests a second at Sonarr for as long as the tab stayed up, on top of its
 * own search load, and it is the likeliest reason Sonarr's web server kept
 * saturating. Files on disk change on the scale of minutes; thirty seconds of
 * staleness costs a finished episode half a minute of appearing late.
 */
const COMPLETED_EPISODES_TTL_MS = 30_000;

export async function getSonarrCompletedEpisodes(): Promise<CompletedEpisode[]> {
  if (!isSonarrConfigured()) return [];
  // Single-flight too: two open tabs share one fetch instead of doubling it.
  return cached("sonarr:completed-episodes", COMPLETED_EPISODES_TTL_MS, fetchCompletedEpisodes, {
    // An empty answer is usually a failed read, and caching it would blank
    // the list for the whole TTL.
    skipCacheIf: (rows) => rows.length === 0,
    // Under search load this takes six seconds, which was the downloads
    // panel's whole render deadline every thirty seconds: that render drew
    // without TV rows. The list changes on the scale of minutes; the old one
    // is handed back while the new one is fetched.
    staleWhileRevalidate: true,
  });
}

// A file's protocol never changes, so a series' answer is kept for an hour.
const SERIES_PROTOCOL_TTL_MS = 60 * 60_000;

/** A series' protocols from its own history, or null when Sonarr could not be read. */
async function seriesProtocols(seriesId: number): Promise<Map<number, DownloadProtocol> | null> {
  try {
    return await sharedRead(
      `sonarr:series-protocols:${seriesId}`,
      SERIES_PROTOCOL_TTL_MS,
      async () =>
        protocolsFromHistory(
          await sonarrFetch<HistoryEvent[]>(`/api/v3/history/series?seriesId=${seriesId}`),
          (e) => e.episodeId
        ),
      // Left alone for a while after a failure -- see TITLE_HISTORY_HOLD_MS.
      { failureHoldMs: TITLE_HISTORY_HOLD_MS }
    );
  } catch {
    return null;
  }
}

/**
 * One series as Sonarr's series list reports it. The statistics are what the
 * episode-list cache below keys on: a file arriving or going changes the
 * count and the size on disk, and nothing else about the files does.
 */
type SeriesSummary = {
  id: number;
  title: string;
  statistics?: { episodeFileCount?: number; sizeOnDisk?: number; totalEpisodeCount?: number; episodeCount?: number };
};

/** The downloads panel polls every few seconds; one series list serves a burst of renders. */
const SERIES_LIST_TTL_MS = 30_000;

/** Sonarr's whole series list, shared by every reader behind the panel. Throws if Sonarr cannot be read. */
function seriesList(): Promise<SeriesSummary[]> {
  return sharedRead("sonarr:series-list", SERIES_LIST_TTL_MS, () => sonarrFetch<SeriesSummary[]>("/api/v3/series"), {
    serveStale: true,
  });
}

/**
 * Series someone follows ("download new episodes as they air": newest season
 * monitored, see newEpisodeRules.ts isFollowing), from the same cached list.
 * Their aired-but-unposted episodes wait for a release instead of being given
 * up on (searchGiveUpRules.ts giveUpAction). Empty if Sonarr cannot be read.
 */
export async function followedSeriesIds(): Promise<Set<number>> {
  try {
    const list = (await seriesList()) as (SeriesSummary & { monitored?: boolean; seasons?: { seasonNumber: number; monitored: boolean }[] })[];
    return new Set(list.filter((s) => s.seasons && isFollowing({ monitored: !!s.monitored, seasons: s.seasons })).map((s) => s.id));
  } catch {
    return new Set();
  }
}

/** Series id -> title, from the same list; an empty map if Sonarr cannot be read. */
async function seriesTitles(): Promise<Map<number, string>> {
  try {
    return new Map((await seriesList()).map((s) => [s.id, s.title]));
  } catch {
    return new Map();
  }
}

/**
 * Each series' episode list, reused for as long as the series' file statistics
 * read the same, and kept across restarts (sonarrEpisodeStore.ts).
 *
 * The finished-episodes list is the series list plus one episode read per
 * series with files -- 63 reads and 8 MB at once against the production box
 * (2026-10-25), 5-6 s from Lightsail even with Sonarr idle, and over the
 * panel's deadline whenever Sonarr was busy searching. Yet almost none of it
 * changes between refreshes. The series list says, per show, how many files
 * it has and how big they are; a show whose figures are unchanged is served
 * from here, so a refresh re-reads only the shows something happened to.
 *
 * What a show is still owed can change without its files changing (an
 * episode airs), so readers that care (getSonarrSeriesPlaces, for shows with
 * something in flight) pass a shorter `maxAgeMs`, and the places that change
 * monitoring from here drop the entry (forgetSeriesPlaces).
 */
const EPISODE_LIST_MAX_AGE_MS = 6 * 60 * 60_000;
/** Reads at once against Sonarr when many series need a fresh list -- a cold start. */
const EPISODE_LIST_BATCH = 8;
/** One read per series at a time: the finished list and the places below ask for the same shows. */
const episodeListReads = new Map<number, Promise<StoredEpisode[]>>();

function fileSignature(s: SeriesSummary): string {
  const st = s.statistics ?? {};
  return `${st.episodeFileCount ?? 0}:${st.sizeOnDisk ?? 0}:${st.totalEpisodeCount ?? 0}:${st.episodeCount ?? 0}`;
}

function readEpisodeList(s: SeriesSummary): Promise<StoredEpisode[]> {
  const pending = episodeListReads.get(s.id);
  if (pending) return pending;
  const signature = fileSignature(s);
  // One call per series, with each episode's file embedded: the file's real
  // name, size and arrival date are what the row shows (the movie side gets
  // the same from movieFile).
  const read = sonarrFetch<StoredEpisode[]>(`/api/v3/episode?seriesId=${s.id}&includeEpisodeFile=true`)
    .then((raw) => {
      const episodes = raw.map(compactEpisode);
      // An empty list is a show Sonarr is still filling in. Remembering it
      // put every row of a new show under "Other" until it expired.
      if (episodes.length > 0) {
        episodeStore().lists.set(s.id, { signature, at: Date.now(), episodes });
        scheduleEpisodeStoreSave();
      }
      return episodes;
    })
    .finally(() => episodeListReads.delete(s.id));
  episodeListReads.set(s.id, read);
  return read;
}

/**
 * A series' episodes. With `stale`, a list that is out of date is still
 * handed back at once, the fresh one read behind it: for the places below,
 * which need where each episode sits -- something that does not change when
 * a file lands -- and which re-read every show with a row every five minutes,
 * blanking the whole panel's seasons for any refresh that ran into Sonarr's
 * slowness (2026-11-15, "series places 6.0s").
 */
async function seriesEpisodes(
  s: SeriesSummary,
  maxAgeMs = EPISODE_LIST_MAX_AGE_MS,
  { stale = false }: { stale?: boolean } = {}
): Promise<StoredEpisode[]> {
  const hit = episodeStore().lists.get(s.id);
  if (hit && hit.signature === fileSignature(s) && Date.now() - hit.at < maxAgeMs) return hit.episodes;
  if (hit && stale) {
    readEpisodeList(s).catch((err) => console.error(`[sonarr] could not refresh episodes of series ${s.id}:`, err));
    return hit.episodes;
  }
  return readEpisodeList(s);
}

async function fetchCompletedEpisodes(): Promise<CompletedEpisode[]> {
  try {
    const [series] = await Promise.all([seriesList(), getSonarrCompletedProtocols()]);
    // The store rather than the map the history read returned: it also holds
    // what the series histories below have found since.
    const protocols = episodeStore().protocols;

    const withFiles = series.filter((s) => (s.statistics?.episodeFileCount ?? 0) > 0);
    const perSeries = await inBatches(withFiles, EPISODE_LIST_BATCH, async (s) => {
      let episodes: StoredEpisode[];
      try {
        episodes = await seriesEpisodes(s);
      } catch (err) {
        // One show Sonarr could not list in time costs that show's rows this
        // round, not the whole list: a 700-episode show timing out under
        // search load used to throw the entire read away, so with nothing
        // ever cached the panel's TV section never appeared.
        console.error(`[sonarr] could not list episodes of series ${s.id} (${s.title}):`, err);
        return [];
      }
      // Episodes older than the recent-grabs window get their protocol from
      // this series' own history -- see historyProtocolRules. What it finds
      // is remembered, and a file it has no grab for is remembered as
      // "unknown" (shown as no badge, as before): otherwise every restart
      // re-read the history of nearly every show.
      const missing = episodes.filter((e) => e.hasFile && !protocols.has(e.id));
      if (missing.length > 0) {
        const ownHistory = await seriesProtocols(s.id);
        if (ownHistory) {
          for (const e of missing) protocols.set(e.id, ownHistory.get(e.id) ?? "unknown");
          scheduleEpisodeStoreSave();
        }
      }
      return episodes
        .filter((e) => e.hasFile)
        .map((e) => {
          const relativePath = e.episodeFile?.relativePath;
          return {
            episodeId: e.id,
            seriesId: s.id,
            seriesTitle: s.title,
            title: relativePath
              ? fileBaseName(relativePath)
              : `${s.title} · S${e.seasonNumber} E${e.episodeNumber}${e.title ? ` · ${e.title}` : ""}`,
            protocol: protocols.get(e.id),
            sizeBytes: e.episodeFile?.size ?? null,
            addedAt: e.episodeFile?.dateAdded ?? null,
          };
        });
    });
    return perSeries.flat();
  } catch (err) {
    console.error("[sonarr] getSonarrCompletedEpisodes failed:", err);
    return [];
  }
}

/** Deletes one episode's file (and the torrent still seeding it), leaving the series intact. */
export async function deleteSonarrEpisode(episodeId: number): Promise<boolean> {
  if (!isSonarrConfigured()) return false;
  try {
    // Grab the hash before deleting -- the history trail goes with the file.
    const downloadIds = await getSonarrDownloadIds([episodeId]);

    const episode = await sonarrFetch<{ episodeFileId?: number }>(`/api/v3/episode/${episodeId}`);
    if (episode.episodeFileId) {
      await sonarrFetch(`/api/v3/episodefile/${episode.episodeFileId}`, { method: "DELETE" });
    }
    await sonarrFetch(`/api/v3/episode/monitor`, {
      method: "PUT",
      body: JSON.stringify({ episodeIds: [episodeId], monitored: false }),
    });
    if (downloadIds.length > 0) await deleteTorrents(downloadIds);
    return true;
  } catch (err) {
    console.error(`[sonarr] deleteSonarrEpisode failed for ${episodeId}:`, err);
    return false;
  }
}

/**
 * Cancels every download for a series.
 *
 * `keepWanted` is for the healer, which replaces a bad download and wants the
 * episodes searched again. Without it this is a *person's* cancel, and that
 * has to be final: the show stops being wanted (episodes and seasons
 * unmonitored, queued searches dropped), searches already running are
 * stopped -- they would grab for unmonitored episodes too -- and only then is
 * the queue emptied, with a second sweep for anything grabbed in between.
 * Emptying the queue alone left Beetlejuice downloading all 107 episodes.
 *
 * Never blocklists on a person's cancel: cancelling says "I don't want this",
 * not "this release is bad", and a blocklist entry would follow the title into
 * any later, deliberate request.
 */
export async function cancelSonarrDownload(
  sonarrId: number,
  { blocklist = false, keepWanted = false }: { blocklist?: boolean; keepWanted?: boolean } = {}
): Promise<boolean> {
  if (!isSonarrConfigured()) return false;
  const emptyQueue = async (): Promise<number> => {
    const queue = await sonarrFetch<{ records: { id: number; seriesId: number; downloadId?: string }[] }>(
      `/api/v3/queue?pageSize=${QUEUE_PAGE_SIZE}`
    );
    // A series can legitimately have several episodes in flight at once.
    const entries = queue.records.filter((r) => r.seriesId === sonarrId);
    for (const entry of entries) {
      // A private tracker's torrent that still owes seeding stays in the client.
      const removal = await clientRemoval(entry.downloadId);
      await sonarrFetch(`/api/v3/queue/${entry.id}?removeFromClient=${removal.removeFromClient}&blocklist=${blocklist}`, {
        method: "DELETE",
      });
      await removal.after();
    }
    return entries.length;
  };
  try {
    if (!keepWanted) await stopWantingSeries(sonarrId);
    await emptyQueue();
    if (!keepWanted) {
      // A grab that was already in flight lands a moment after the first pass.
      await new Promise((resolve) => setTimeout(resolve, CANCEL_SWEEP_DELAY_MS));
      await emptyQueue();
    }
    // Idempotent: nothing queued means it already isn't downloading, which is
    // what a cancel is asking for -- reporting failure there produced a bogus
    // "couldn't cancel" for downloads that had just finished.
    return true;
  } catch (err) {
    console.error(`[sonarr] cancelSonarrDownload failed for ${sonarrId}:`, err);
    return false;
  }
}

/** Cancels live search commands that would grab for these episodes. Never throws. */
async function stopEpisodeSearches(
  episodeIds: number[],
  wholeSeason: { seriesId: number; seasonNumber: number } | null
): Promise<void> {
  try {
    const commands = await sonarrFetch<ArrCommand[]>("/api/v3/command");
    for (const id of episodeSearchesToCancel(commands, episodeIds, wholeSeason)) {
      await sonarrFetch(`/api/v3/command/${id}`, { method: "DELETE" }).catch(() => undefined);
    }
  } catch (err) {
    console.error("[sonarr] could not stop running episode searches:", err);
  }
}

/** How long after a cancel to look for a grab that was already under way. */
const CANCEL_SWEEP_DELAY_MS = 4_000;

/**
 * Makes Sonarr stop wanting a series without touching what is already on
 * disk: every episode and season unmonitored, Streamy's own queued searches
 * for it dropped, and live search commands for it cancelled. Each step is
 * best-effort -- a failure in one must not skip the rest.
 */
async function stopWantingSeries(sonarrId: number): Promise<void> {
  let episodeIds: number[] = [];
  try {
    const episodes = await sonarrFetch<SonarrEpisode[]>(`/api/v3/episode?seriesId=${sonarrId}`);
    episodeIds = episodes.map((e) => e.id);
    const monitored = episodes.filter((e) => e.monitored).map((e) => e.id);
    if (monitored.length > 0) {
      await sonarrFetch(`/api/v3/episode/monitor`, {
        method: "PUT",
        body: JSON.stringify({ episodeIds: monitored, monitored: false }),
      });
    }
  } catch (err) {
    console.error(`[sonarr] could not unmonitor episodes of series ${sonarrId}:`, err);
  }
  try {
    // Seasons too, or a metadata refresh re-monitors newly listed episodes;
    // and new seasons, or the next one Sonarr lists comes back wanted.
    const series = await sonarrFetch<
      { monitorNewItems?: string; seasons?: { seasonNumber: number; monitored: boolean }[] } & Record<string, unknown>
    >(`/api/v3/series/${sonarrId}`);
    if ((series.seasons ?? []).some((s) => s.monitored) || series.monitorNewItems !== "none") {
      await sonarrFetch(`/api/v3/series/${sonarrId}`, {
        method: "PUT",
        body: JSON.stringify({
          ...series,
          monitorNewItems: "none",
          seasons: (series.seasons ?? []).map((s) => ({ ...s, monitored: false })),
        }),
      });
    }
  } catch (err) {
    console.error(`[sonarr] could not unmonitor seasons of series ${sonarrId}:`, err);
  }
  try {
    await (await searchQueue()).clearPendingSearches(episodeIds);
  } catch (err) {
    console.error(`[sonarr] could not clear pending searches for series ${sonarrId}:`, err);
  }
  try {
    const commands = await sonarrFetch<ArrCommand[]>("/api/v3/command");
    for (const id of seriesSearchesToCancel(commands, sonarrId, episodeIds)) {
      await sonarrFetch(`/api/v3/command/${id}`, { method: "DELETE" }).catch(() => undefined);
    }
  } catch (err) {
    console.error(`[sonarr] could not stop running searches for series ${sonarrId}:`, err);
  }
}

/** Kicks off a fresh release search for a series already in Sonarr. */
export async function searchSonarrSeries(sonarrId: number): Promise<void> {
  if (!isSonarrConfigured()) return;
  await sonarrFetch(`/api/v3/command`, {
    method: "POST",
    body: JSON.stringify({ name: "SeriesSearch", seriesId: sonarrId }),
  });
}

const COMMAND_POLL_MS = 2000;
/**
 * How long to wait for one search command to finish.
 *
 * Was 90s, which was shorter than a search actually takes once Sonarr has a
 * backlog -- observed 2026-09-26 with an EpisodeSearch that waited 30 minutes
 * between being queued and being started. The drain gave up waiting, issued the
 * next search, and did it again: every timeout added another command to a queue
 * that was already too long, and RssSync and ImportListSync starved behind
 * them. Five minutes is well past a healthy search (~20s) without feeding that
 * loop.
 */
const COMMAND_TIMEOUT_MS = 300_000;

/**
 * Searches Sonarr may have outstanding before this stops adding more.
 *
 * One, because Sonarr runs them more or less serially anyway: queueing a second
 * does not make it faster, it just makes the queue longer and pushes the
 * housekeeping commands further back.
 */
/**
 * How many episodes are searched individually before the rest is batched.
 *
 * Two: enough that something is playable as soon as possible and the next one
 * is ready behind it, few enough that the expensive per-episode search is
 * paid twice rather than thirteen times.
 */
// Zero since 2026-09-28: order no longer matters ("we don't need to download
// in order of episode number as long as we can speed up search/download
// time"), and one SeasonSearch covers a whole 8-episode season in ~40 s where
// searching the lead episodes first just delayed it. Kept as a constant so the
// behaviour is one number away if first-episode-first is ever wanted back.
const LEAD_EPISODES = 0;

/**
 * Searches allowed in flight at once.
 *
 * Was 1, which made a season strictly serial: every episode waited for a real
 * indexer search (~20s against Prowlarr) before the next one was even issued,
 * so a 55-episode backlog was about twenty minutes of "Searching..." no matter
 * how healthy everything was.
 *
 * Three keeps the ordering that matters -- searches are still *issued* in
 * episode order, so the early episodes are always the ones grabbed first and a
 * show still becomes watchable from the beginning -- while cutting the wall
 * time by roughly the same factor. It stays small on purpose: the reason this
 * limit exists at all is that filling Sonarr's command queue starves RssSync,
 * which is what left a freshly requested show reporting "no release found" for
 * half an hour.
 */
const MAX_OUTSTANDING_SEARCHES = 3;

/** Due rows checked per drain round before planning searches from them. */
const DRAIN_BATCH_ROWS = 40;

/** How long to wait before looking at the command queue again. */
const BACKLOG_POLL_MS = 15_000;

/**
 * Consecutive backlog waits before the drain gives up this pass.
 *
 * Without a bound, a search command that never finishes would hold the drain
 * in its poll loop forever -- and because only one drain runs at a time, that
 * would wedge every queued season behind it with no way back. Giving up is
 * cheap: the queue is persisted, and the next page load starts a fresh drain.
 */
const MAX_BACKLOG_WAITS = 20;

/**
 * EpisodeSearch commands Sonarr has not finished yet.
 *
 * Returns null when the queue cannot be read, which the caller treats as "do
 * not add work" -- an unreadable command queue is exactly when Sonarr is
 * struggling, and guessing zero is how the backlog got built in the first
 * place.
 */
export async function outstandingSearches(): Promise<number | null> {
  try {
    const commands = await sonarrFetch<SonarrCommand[]>("/api/v3/command");
    // A command that has been running too long is wedged, not busy, and is
    // not counted -- see countBlockingSearches for why that distinction is
    // what unblocked the ordered queue.
    return countBlockingSearches(commands);
  } catch {
    return null;
  }
}

/**
 * Waits for a Sonarr command to finish.
 *
 * Sonarr's search commands are asynchronous -- POSTing one returns as soon
 * as it's queued, not when the release has been grabbed. Firing a season's
 * searches back to back therefore says nothing about the order the grabs
 * land in. Waiting for each one is what actually makes the sequence
 * deterministic. Gives up after a timeout so one unfindable episode can't
 * wedge the rest of the season behind it.
 */
/**
 * Waits for a Sonarr command to finish. True if it did, false if the deadline
 * passed with it still queued or running.
 *
 * The distinction matters to the caller. This used to return nothing either
 * way, and the drain then deleted the episode's queue row as if the search had
 * happened -- so a search stuck in a backed-up Sonarr simply vanished from the
 * admin panel, and the episode read as never requested.
 */
async function waitForSonarrCommand(commandId: number): Promise<boolean> {
  const deadline = Date.now() + COMMAND_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const cmd = await sonarrFetch<{ status: string }>(`/api/v3/command/${commandId}`);
      if (cmd.status === "completed" || cmd.status === "failed" || cmd.status === "aborted") {
        return true;
      }
    } catch {
      return true; // treat an unreadable command as done rather than stalling the chain
    }
    await new Promise((resolve) => setTimeout(resolve, COMMAND_POLL_MS));
  }
  return false;
}

type WantedRecord = {
  id: number;
  title: string;
  seriesId: number;
  seasonNumber: number;
  episodeNumber: number;
  monitored: boolean;
  airDateUtc?: string | null;
  lastSearchTime?: string | null;
  series?: { title?: string };
};

/**
 * The whole list, not a page of it. This read the 50 most recently aired, and
 * the healer picks from what it is given: with more than 50 wanted, the newest
 * 50 were retried on their backoff for ever and nothing older was looked at.
 * On 2026-10-12 that was Atlanta's season 13, whose only releases are dead
 * torrents, standing in front of twelve seasons nobody had searched.
 */
const WANTED_PAGE_SIZE = 2000;
/** The downloads panel polls; one read serves a burst of renders. */
const WANTED_TTL_MS = 20_000;
const WANTED_KEY = "sonarr:wanted";

/** Every monitored, aired episode with no file, newest first. Throws if Sonarr cannot be read. */
function wantedMissing(): Promise<WantedRecord[]> {
  return sharedRead(WANTED_KEY, WANTED_TTL_MS, async () => {
    const page = await sonarrFetch<{ records: WantedRecord[] }>(
      // Without `includeSeries`: that embedded a whole series object in each
      // of ~230 records, 685 KB and 1.3 s against 163 KB and 0.1 s for the
      // production box (2026-10-25). Titles come from the series list instead.
      `/api/v3/wanted/missing?pageSize=${WANTED_PAGE_SIZE}&sortKey=airDateUtc&sortDirection=descending`
    );
    return page.records;
  });
}

/**
 * Series still owed a regular episode, whatever their request says.
 *
 * A request reads "available" from its first imported file, so it cannot say
 * whether a show is finished: Atlanta turned available with 79 of 357
 * episodes, and the downloads panel, which listed queued episodes only for
 * unfinished requests, dropped the other 278 from view.
 */
export async function getSonarrWantedSeriesIds(): Promise<number[]> {
  if (!isSonarrConfigured()) return [];
  try {
    const wanted = await wantedMissing();
    return [...new Set(wanted.filter((e) => e.monitored && e.seasonNumber !== 0).map((e) => e.seriesId))];
  } catch (err) {
    console.error("[sonarr] getSonarrWantedSeriesIds failed:", err);
    return [];
  }
}

const adoptedAt = new Map<number, number>();

/**
 * Puts wanted episodes that have never been searched back into the ordered
 * queue -- see searchBacklogRules.ts. Returns how many. Called by the warden
 * ahead of its drain, so they are searched on the same pass.
 */
export async function adoptUnsearchedEpisodes(): Promise<number> {
  if (!isSonarrConfigured()) return 0;
  const queue = await searchQueue();
  const [wanted, downloading, pending, covered] = await Promise.all([
    wantedMissing(),
    episodesInQueue(),
    queue.pendingSearchIds(),
    packCoveredSeasons(),
  ]);
  const backlog = unsearchedBacklog(
    // A season a hand-added pack is bringing is not a backlog -- see packCoveredSeasons.
    wanted.filter((e) => e.monitored && !covered.has(`${e.seriesId}:${e.seasonNumber}`)),
    new Set([...downloading, ...pending]),
    adoptedAt
  );
  let adopted = 0;
  for (const [seriesId, episodeIds] of backlog) {
    await queue.enqueueEpisodeSearches(seriesId, episodeIds);
    await storeSeriesLabels(seriesId);
    for (const id of episodeIds) {
      adoptedAt.set(id, Date.now());
      markEpisodeSearchTriggered(id);
    }
    adopted += episodeIds.length;
    console.log(`[sonarr] queued ${episodeIds.length} never-searched episode(s) of series ${seriesId}`);
  }
  return adopted;
}

/**
 * Episodes Sonarr still wants but has nothing in flight for: monitored, no
 * file, aired, and absent from the queue. Same failure shape as the Radarr
 * side -- a search that found nothing leaves the episode sitting in
 * "searching" forever with no search actually running.
 */
export async function getIdleWantedEpisodes(): Promise<
  { episodeId: number; title: string; seriesId: number; seasonNumber: number; airedAt?: Date | null; label: string }[]
> {
  if (!isSonarrConfigured()) return [];
  try {
    const [wanted, queue, covered] = await Promise.all([
      wantedMissing(),
      sonarrFetch<{ records: { episodeId?: number }[] }>(`/api/v3/queue?pageSize=${QUEUE_PAGE_SIZE}`),
      packCoveredSeasons(),
    ]);
    const queued = new Set(
      queue.records.map((r) => r.episodeId).filter((id): id is number => id != null)
    );
    const titles = await seriesTitles();
    return wanted
      // Season 0 is left out: specials are bonus clips and behind-the-scenes
      // featurettes that indexers almost never carry, so re-searching them
      // only ever came up empty -- 27 of them at a time, on every pass,
      // ahead of real requests. A special someone explicitly asks for still
      // goes through the ordered queue, which retries it on its own.
      .filter((e) => e.monitored && e.seasonNumber !== 0 && !queued.has(e.id))
      // Its files are arriving in a hand-added pack: searching would only count towards a give-up.
      .filter((e) => !covered.has(`${e.seriesId}:${e.seasonNumber}`))
      .map((e) => {
        const seriesTitle = e.series?.title ?? titles.get(e.seriesId);
        return {
          episodeId: e.id,
          title: e.title,
          seriesId: e.seriesId,
          seasonNumber: e.seasonNumber,
          airedAt: e.airDateUtc ? new Date(e.airDateUtc) : null,
          // "Show - S1 E3 - Title", for the give-up row and the audit log.
          label: seriesTitle ? episodeLabel(seriesTitle, e) : e.title,
        };
      });
  } catch (err) {
    console.error("[sonarr] getIdleWantedEpisodes failed:", err);
    return [];
  }
}

/** "Show - S1 E3 - Title" and when it aired, for one episode; null when Sonarr can't say. */
export async function describeSonarrEpisode(episodeId: number): Promise<{ label: string; airedAt: Date | null } | null> {
  if (!isSonarrConfigured()) return null;
  try {
    const e = await sonarrFetch<WantedRecord>(`/api/v3/episode/${episodeId}`);
    // Not every Sonarr version embeds the series in an episode; the series list has it then.
    const seriesTitle =
      e.series?.title ??
      (await seriesTitles()).get(e.seriesId) ??
      (await sonarrFetch<{ title?: string }>(`/api/v3/series/${e.seriesId}`).catch(() => null))?.title;
    return {
      label: seriesTitle ? episodeLabel(seriesTitle, e) : e.title,
      airedAt: e.airDateUtc ? new Date(e.airDateUtc) : null,
    };
  } catch {
    return null;
  }
}

/**
 * Makes Sonarr stop wanting these episodes, and nothing else: no files
 * touched, no queue emptied. The healer's give-up (see searchGiveUpRules.ts).
 */
export async function unmonitorSonarrEpisodes(episodeIds: number[]): Promise<void> {
  await setSonarrEpisodesMonitored(episodeIds, false);
}

/** Makes Sonarr want these episodes again -- an admin's retry after a give-up. */
export async function monitorSonarrEpisodes(episodeIds: number[]): Promise<void> {
  await setSonarrEpisodesMonitored(episodeIds, true);
}

async function setSonarrEpisodesMonitored(episodeIds: number[], monitored: boolean): Promise<void> {
  if (!isSonarrConfigured() || episodeIds.length === 0) return;
  await sonarrFetch(`/api/v3/episode/monitor`, {
    method: "PUT",
    body: JSON.stringify({ episodeIds, monitored }),
  });
}

/**
 * Torrent infohashes Sonarr grabbed for these episodes.
 *
 * Sonarr forgets a torrent once it's imported, so this is the only way back
 * to the thing still seeding in the download client after a delete.
 */
export async function getSonarrDownloadIds(episodeIds: number[]): Promise<string[]> {
  if (!isSonarrConfigured() || episodeIds.length === 0) return [];
  const hashes = new Set<string>();
  for (const episodeId of episodeIds) {
    try {
      const history = await sonarrFetch<{
        records: { eventType?: string; downloadId?: string }[];
      }>(`/api/v3/history?pageSize=50&episodeId=${episodeId}`);
      for (const r of history.records) {
        // Only releases that actually landed -- ignore failed grabs, whose
        // torrents were already cleaned up.
        if (r.downloadId && (r.eventType === "downloadFolderImported" || r.eventType === "grabbed")) {
          hashes.add(r.downloadId);
        }
      }
    } catch (err) {
      console.error(`[sonarr] getSonarrDownloadIds failed for episode ${episodeId}:`, err);
    }
  }
  return Array.from(hashes);
}

/** Sonarr twin of expireRadarrBlocklist -- see that function for why this exists. */
export async function expireSonarrBlocklist(
  maxAgeHours: number,
  keep?: (record: BlocklistRecord) => boolean,
  releaseNow?: (record: BlocklistRecord) => boolean
): Promise<number> {
  if (!isSonarrConfigured()) return 0;
  return expireBlocklist(sonarrFetch, maxAgeHours, "sonarr", keep, releaseNow);
}

/** Cancels one specific queued download, leaving the series' other episodes alone. */
export async function cancelSonarrQueueItem(
  queueId: number,
  {
    blocklist = false,
    // True for the healer replacing a bad or stalled download: the episode is
    // still wanted, and a replacement search follows. Everything below this
    // flag is what makes a *person's* cancel final -- applied to the healer it
    // unmonitored every episode it re-grabbed, so the idle pass (monitored
    // only) stopped seeing it, upgrades stopped, and a re-grab that failed
    // left the episode stranded for good.
    keepWanted = false,
    // The episode the caller saw this entry for. The panel's queue id can be
    // a refresh old -- the entry is renumbered as it moves through states --
    // and a stale id 404'd, failing the cancel and leaving the episode
    // downloading (2026-11-13). With this, the entry is found by its episode.
    episodeIdHint = null,
  }: { blocklist?: boolean; keepWanted?: boolean; episodeIdHint?: number | null } = {}
): Promise<boolean> {
  if (!isSonarrConfigured()) return false;
  try {
    // Which episode this entry belongs to, read before the delete because
    // afterwards there is nothing left to ask. Cancelling has to stop the
    // episode being wanted, not just stop this one transfer -- see below.
    let episodeId: number | null = episodeIdHint;
    let downloadId: string | undefined;
    // The entry to remove: the id asked for, or with a hint, whatever entry
    // the episode has now -- none at all means the download is already gone.
    let target: number | null = episodeIdHint == null ? queueId : null;
    try {
      const queue = await sonarrFetch<{
        records: { id: number; episodeId?: number; downloadId?: string }[];
      }>(`/api/v3/queue?pageSize=250`);
      const record =
        queue.records.find((r) => r.id === queueId) ??
        (episodeIdHint != null ? queue.records.find((r) => r.episodeId === episodeIdHint) : undefined);
      episodeId = record?.episodeId ?? episodeIdHint;
      downloadId = record?.downloadId;
      if (record) target = record.id;
    } catch (err) {
      console.error(`[sonarr] could not resolve the episode for queue ${queueId}:`, err);
      target = queueId;
    }

    if (target != null) {
      // A private tracker's torrent that still owes seeding stays in the client.
      const removal = await clientRemoval(downloadId);
      await sonarrFetch(`/api/v3/queue/${target}?removeFromClient=${removal.removeFromClient}&blocklist=${blocklist}`, {
        method: "DELETE",
      });
      await removal.after();
    }

    // A cancel that only removes the queue entry is not a cancel.
    //
    // The episode stays monitored and stays in the ordered search queue, so
    // the next drain searches it again and it downloads again -- reported as
    // cancelled titles "popping back up". Worse, each cancel blocklists the
    // release it removed, so every round burns another candidate until the
    // season reports "no releases found" for titles that had plenty.
    //
    // The episode-level path (manageSonarrEpisodes) always did both of these;
    // this one, which is what the admin downloads panel calls, did neither.
    if (episodeId != null && !keepWanted) {
      try {
        await sonarrFetch(`/api/v3/episode/monitor`, {
          method: "PUT",
          body: JSON.stringify({ episodeIds: [episodeId], monitored: false }),
        });
      } catch (err) {
        console.error(`[sonarr] could not unmonitor episode ${episodeId}:`, err);
      }
      try {
        await (await searchQueue()).clearPendingSearches([episodeId]);
      } catch (err) {
        console.error(`[sonarr] could not clear the pending search for ${episodeId}:`, err);
      }
      await stopEpisodeSearches([episodeId], null);
    }
    return true;
  } catch (err) {
    console.error(`[sonarr] cancelSonarrQueueItem failed for ${queueId}:`, err);
    return false;
  }
}

/** The Sonarr counterpart of forgetRadarrQueueReads. */
export function forgetSonarrQueueReads(): void {
  forgetShared("sonarr:queue:active");
}

export type QueuedEpisodeSearch = {
  episodeId: number;
  seriesId: number;
  /** When it was asked for, so the newest request sorts to the top. */
  enqueuedAt: string | null;
  /** Covered by a SeasonSearch right now rather than waiting its turn. */
  batched: boolean;
  /** "The Sopranos - S2 E3 - Title", ready to show. */
  title: string;
  attempts: number;
};

/**
 * Everything waiting in the ordered search queue, labelled for display.
 *
 * The downloads panel used to show only what Radarr/Sonarr had already
 * queued plus the handful of MediaRequest rows still searching. A season
 * request is a *single* MediaRequest, so asking for five seasons put one row
 * on screen while sixty episodes sat here invisibly -- which reads as "I
 * asked for far more than this" and gives no way to see that the rest are
 * fine, just waiting their turn.
 *
 * Titles come from the series and episode lists rather than being synthesised
 * from ids, so a queued row says the same thing the show page does.
 */
/**
 * Names every episode of a series and stores the names on its queue rows.
 *
 * Called right after a request is enqueued -- when Sonarr has just answered,
 * so it is the one moment a lookup is sure to work -- and again from the
 * panel for any row still unnamed. Never throws: a row without a name is
 * still a row.
 */
async function storeSeriesLabels(seriesId: number): Promise<Map<number, string>> {
  const labels = new Map<number, string>();
  try {
    const [series, eps] = await Promise.all([
      sonarrFetch<{ title: string }>(`/api/v3/series/${seriesId}`),
      sonarrFetch<{ id: number; seasonNumber: number; episodeNumber: number; title: string }[]>(
        `/api/v3/episode?seriesId=${seriesId}`
      ),
    ]);
    for (const e of eps) {
      labels.set(
        e.id,
        `${series.title} - S${e.seasonNumber} E${e.episodeNumber}${e.title ? ` - ${e.title}` : ""}`
      );
    }
    await (await searchQueue()).setPendingLabels(labels);
  } catch (err) {
    console.error(`[sonarr] could not label queued episodes for series ${seriesId}:`, err);
  }
  return labels;
}

/**
 * Labels already resolved, kept for the life of the process.
 *
 * The rows come from Streamy's own database and are always available; the
 * names come from Sonarr and are not. When Sonarr is busy searching -- which
 * is exactly when someone opens this panel -- the lookup fails and every row
 * used to fall back to "Episode 1533", which is unreadable and looks broken.
 *
 * A name does not change, so one successful lookup is enough forever. This
 * turns a Sonarr hiccup into "the newest few rows are unnamed" instead of
 * "every row is a number".
 */
const episodeLabels = new Map<number, string>();

/** How long labelling may take before the rows are returned unlabelled. */
const LABEL_DEADLINE_MS = 4000;

export async function getQueuedEpisodeSearches(): Promise<QueuedEpisodeSearch[]> {
  if (!isSonarrConfigured()) return [];
  let pending: {
    episodeId: number;
    seriesId: number;
    attempts: number;
    enqueuedAt?: Date;
    searchAfter?: Date | null;
    label?: string | null;
  }[] = [];
  try {
    const { pendingSearchesForDisplay } = await import("./pendingEpisodeSearch");
    pending = await pendingSearchesForDisplay();
  } catch (err) {
    console.error("[sonarr] could not read the pending search queue:", err);
    return [];
  }
  if (pending.length === 0) return [];

  // Stored names first; only rows with neither a stored nor a cached name
  // need Sonarr, and those lookups also write the name back for next time.
  for (const p of pending) {
    if (p.label) episodeLabels.set(p.episodeId, p.label);
  }
  const unknown = pending.filter((p) => !episodeLabels.has(p.episodeId));
  const seriesIds = [...new Set(unknown.map((p) => p.seriesId))];

  if (seriesIds.length > 0) {
    // Bounded, and separately from the rows themselves: a row with no name is
    // still a row the viewer needs to see.
    const labelling = Promise.all(
      seriesIds.map(async (seriesId) => {
        const labels = await storeSeriesLabels(seriesId);
        for (const [id, label] of labels) episodeLabels.set(id, label);
      })
    );
    await Promise.race([
      labelling,
      new Promise((resolve) => setTimeout(resolve, LABEL_DEADLINE_MS)),
    ]);
  }

  return pending.map((p) => ({
    episodeId: p.episodeId,
    seriesId: p.seriesId,
    enqueuedAt: p.enqueuedAt ? new Date(p.enqueuedAt).toISOString() : null,
    batched: p.searchAfter != null && new Date(p.searchAfter).getTime() > Date.now(),
    title: episodeLabels.get(p.episodeId) ?? `Episode ${p.episodeId}`,
    attempts: p.attempts,
  }));
}

/**
 * Cancels an episode that is queued for search but not yet searched.
 *
 * Final, by design. Removing the queue row alone would leave the episode
 * monitored, and the healer re-searches anything monitored with no file --
 * so it would come back on its own within the hour without anyone asking.
 * Unmonitoring is what makes a cancel stay cancelled; requesting the episode
 * again re-monitors it, which is the only way it should return.
 */
export async function dropQueuedEpisodeSearch(episodeId: number): Promise<boolean> {
  if (!isSonarrConfigured()) return false;
  try {
    await (await searchQueue()).clearPendingSearches([episodeId]);
  } catch (err) {
    console.error(`[sonarr] could not clear the pending search for ${episodeId}:`, err);
    return false;
  }
  try {
    await sonarrFetch(`/api/v3/episode/monitor`, {
      method: "PUT",
      body: JSON.stringify({ episodeIds: [episodeId], monitored: false }),
    });
  } catch (err) {
    // The row is gone, which is most of the job; report the failure rather
    // than claiming a clean cancel that the healer may undo.
    console.error(`[sonarr] could not unmonitor episode ${episodeId}:`, err);
    return false;
  }
  // Only the episode id is known here, so every show's cached wanted list
  // goes; they are re-read on the next render.
  forgetSeriesPlaces();
  forgetShared(WANTED_KEY);
  return true;
}

/**
 * Episode ids Sonarr is already downloading.
 *
 * Used by the drain to skip work that is in flight. Returns an empty set on
 * failure rather than throwing: not knowing means searching an episode a
 * second time, which is wasteful, while treating the whole pass as failed
 * would stop the queue moving at all.
 */
async function episodesInQueue(): Promise<Set<number>> {
  try {
    const queue = await sonarrFetch<{ records: { episodeId?: number }[] }>(
      `/api/v3/queue?pageSize=250`
    );
    return new Set(
      queue.records.map((r) => r.episodeId).filter((id): id is number => typeof id === "number")
    );
  } catch (err) {
    console.error("[sonarr] could not read the queue to skip in-flight episodes:", err);
    return new Set();
  }
}

/**
 * The seasons among these candidates that are wanted whole -- every episode
 * that has aired and is not on disk is queued (coversWholeSeason) -- and so
 * may be searched with one SeasonSearch. Only groups big enough for one are
 * read; a season that cannot be read is searched by episode.
 */
async function wholeSeasonsAmong(candidates: SearchCandidate[], queuedIds: number[]): Promise<Set<string>> {
  const groups = new Map<string, { seriesId: number; seasonNumber: number; size: number }>();
  for (const c of candidates) {
    if (c.seasonNumber <= 0) continue;
    const key = seasonKey(c.seriesId, c.seasonNumber);
    const g = groups.get(key) ?? { seriesId: c.seriesId, seasonNumber: c.seasonNumber, size: 0 };
    g.size += 1;
    groups.set(key, g);
  }
  const wanted = new Set([...queuedIds, ...candidates.map((c) => c.episodeId)]);
  const out = new Set<string>();
  await Promise.all(
    [...groups]
      .filter(([, g]) => g.size >= SEASON_SEARCH_MIN_EPISODES)
      .map(async ([key, g]) => {
        try {
          const season = await sonarrFetch<SonarrEpisode[]>(
            `/api/v3/episode?seriesId=${g.seriesId}&seasonNumber=${g.seasonNumber}`
          );
          if (coversWholeSeason(season, wanted)) out.add(key);
        } catch (err) {
          console.error(`[sonarr] could not read season ${key}; searching it by episode:`, err);
        }
      })
  );
  return out;
}

/** Kicks off a search for specific episodes. */
export async function searchSonarrEpisodes(episodeIds: number[]): Promise<void> {
  if (!isSonarrConfigured() || episodeIds.length === 0) return;
  await sonarrFetch(`/api/v3/command`, {
    method: "POST",
    body: JSON.stringify({ name: "EpisodeSearch", episodeIds }),
  });
}

/** Health snapshot of every entry in Sonarr's queue, for the stall auto-healer. */
export async function getSonarrQueueHealth(): Promise<QueueHealth[]> {
  if (!isSonarrConfigured()) return [];
  try {
    const queue = await sonarrFetch<{
      records: {
        id: number;
        seriesId: number;
        episodeId?: number;
        title: string;
        size: number;
        sizeleft: number;
        added?: string;
        errorMessage?: string;
        status?: string;
        downloadId?: string;
        statusMessages?: { messages?: string[] }[];
        trackedDownloadState?: string;
        trackedDownloadStatus?: string;
        protocol?: string;
        episodeHasFile?: boolean;
      }[];
    }>(`/api/v3/queue?pageSize=250`);
    return queue.records.map((r) => toQueueHealth({ ...r, hasFile: r.episodeHasFile }, r.seriesId));
  } catch (err) {
    console.error("[sonarr] getSonarrQueueHealth failed:", err);
    return [];
  }
}

/**
 * Every download id in Sonarr's queue, or null when that can't be known for
 * certain -- unreachable, or a queue longer than one page. The orphan sweep
 * deletes torrents that are NOT in here, so "couldn't tell" must never read
 * as "nothing is tracked".
 */
export async function getSonarrTrackedDownloadIds(): Promise<Set<string> | null> {
  if (!isSonarrConfigured()) return null;
  try {
    const q = await sonarrFetch<{ totalRecords?: number; records: { downloadId?: string }[] }>(`/api/v3/queue?pageSize=2000`);
    if ((q.totalRecords ?? 0) > q.records.length) return null;
    return new Set(q.records.map((r) => (r.downloadId ?? "").toLowerCase()).filter(Boolean));
  } catch {
    return null;
  }
}

/** Removes a series (and its downloaded episode files, if any) from Sonarr entirely. */
export async function deleteSonarrSeries(sonarrId: number): Promise<boolean> {
  if (!isSonarrConfigured()) return false;
  try {
    // Gather torrent hashes before the delete wipes the history trail.
    const episodes = await sonarrFetch<SonarrEpisode[]>(`/api/v3/episode?seriesId=${sonarrId}`);
    const downloadIds = await getSonarrDownloadIds(episodes.map((e) => e.id));

    await sonarrFetch(`/api/v3/series/${sonarrId}?deleteFiles=true&addImportExclusion=false`, {
      method: "DELETE",
    });
    if (downloadIds.length > 0) await deleteTorrents(downloadIds);
    return true;
  } catch (err) {
    console.error(`[sonarr] deleteSonarrSeries failed for ${sonarrId}:`, err);
    return false;
  }
}

export type SonarrEpisode = {
  id: number;
  episodeNumber: number;
  seasonNumber: number;
  hasFile: boolean;
  monitored: boolean;
  lastSearchTime?: string | null;
  /** "2026-10-18"; matches TMDB's numbering across layouts that differ. */
  airDate?: string | null;
  /** The episode's name; catches seasons numbered in a different order. */
  title?: string;
};

/** How long a TMDB -> TVDB answer from Sonarr's lookup is kept. */
const TVDB_LOOKUP_TTL_MS = 60 * 60 * 1000;

/**
 * The TVDB id Sonarr keys a show by. TMDB's external_ids first; when TMDB has
 * no TVDB link (common for new streaming shows), Sonarr's own `tmdb:` lookup --
 * see tvdbIdRules.ts. Held for an hour, since the show page polls statuses
 * every second while a download starts and each lookup goes out to Sonarr's
 * metadata server.
 */
async function tvdbIdForTmdb(tmdbId: string): Promise<number | null> {
  const { tvdbId } = await getTvExternalIds(tmdbId);
  if (tvdbId) return tvdbId;
  return cached(`sonarr:tvdb-for-tmdb:${tmdbId}`, TVDB_LOOKUP_TTL_MS, async () =>
    tvdbIdFromLookup(
      await sonarrFetch<SonarrLookupHit[]>(`/api/v3/series/lookup?term=tmdb:${encodeURIComponent(tmdbId)}`),
      tmdbId
    )
  );
}

/**
 * Finds the series in Sonarr, adding it first if it isn't there yet.
 *
 * When adding for a season/episode request the series is created with
 * nothing monitored and no search kicked off -- otherwise Sonarr would
 * immediately start grabbing the entire show, which is the opposite of
 * asking for one episode. The caller then monitors and searches exactly
 * what was requested.
 */
async function ensureSeriesInSonarr(
  tmdbId: string,
  tier: QualityTier = "hd"
): Promise<
  { ok: true; sonarrId: number; created: boolean } | { ok: false; error: string; notListed?: true }
> {
  const tvdbId = await tvdbIdForTmdb(tmdbId);
  // Sonarr can only hold what TVDB lists. A Netflix-only cut (The Hateful
  // Eight: Extended Version, TMDB 320534) or a show TVDB hasn't caught up with
  // never will be, so this is "not available", not a failure worth retrying.
  if (!tvdbId) return { ok: false, error: "TVDB doesn't list this show, so Sonarr can't fetch it", notListed: true };

  const existing = await sonarrFetch<{ id: number }[]>(`/api/v3/series?tvdbId=${tvdbId}`);
  if (existing[0]) return { ok: true, sonarrId: existing[0].id, created: false };

  const lookup = await sonarrFetch<Record<string, unknown>[]>(
    `/api/v3/series/lookup?term=tvdb:${tvdbId}`
  );
  const match = lookup[0];
  if (!match) return { ok: false, error: "Show not found via Sonarr lookup" };

  const seasons = Array.isArray(match.seasons)
    ? (match.seasons as { seasonNumber: number }[]).map((s) => ({
        seasonNumber: s.seasonNumber,
        monitored: false,
      }))
    : [];

  const created = await sonarrFetch<{ id: number }>(`/api/v3/series`, {
    method: "POST",
    body: JSON.stringify({
      ...match,
      tvdbId,
      qualityProfileId: resolveQualityProfileId(
        tier,
        SONARR_QUALITY_PROFILE_ID,
        SONARR_QUALITY_PROFILE_ID_4K
      ),
      rootFolderPath: SONARR_ROOT_FOLDER,
      monitored: true,
      addOptions: { searchForMissingEpisodes: false },
      seasons,
    }),
  });
  return { ok: true, sonarrId: created.id, created: true };
}

/**
 * How long to wait for a freshly added series to have episodes.
 *
 * Adding a series returns as soon as the row exists. Sonarr then fetches the
 * episode list from its metadata provider in the background, so a read issued
 * immediately after the add comes back empty -- which does not mean "this
 * season has no episodes", it means "ask again in a moment".
 *
 * Reading it as the former is what produced the report of a download button
 * that says Retry the instant it is pressed and then works when pressed
 * again: the first click raced the metadata fetch and got an empty list, and
 * by the time the second arrived the episodes were there.
 */
const EPISODE_POPULATE_TIMEOUT_MS = 20_000;
const EPISODE_POPULATE_POLL_MS = 400;

/**
 * A season's episodes -- or the whole series', with no season given -- waiting
 * for Sonarr to populate them if it is still fetching metadata for a series
 * that was just added.
 *
 * Only waits when the series is new. An established series with no episodes
 * in a season genuinely has none -- an unaired season, or specials -- and
 * polling for twenty seconds before saying so would turn a fast, correct
 * answer into a slow one.
 */
async function episodesWhenReady(
  seriesId: number,
  seasonNumber: number | null,
  justCreated: boolean
): Promise<SonarrEpisode[]> {
  const deadline = Date.now() + EPISODE_POPULATE_TIMEOUT_MS;
  const path =
    `/api/v3/episode?seriesId=${seriesId}` + (seasonNumber == null ? "" : `&seasonNumber=${seasonNumber}`);
  for (;;) {
    const episodes = await sonarrFetch<SonarrEpisode[]>(path);
    if (episodes.length > 0 && justCreated) {
      // Episodes exist before Sonarr's post-add actions have run, and those
      // reset every episode's monitored flag -- see seriesRefreshPending. Hold
      // until the initial refresh has finished, so the monitoring the caller
      // applies next is the last word rather than being undone a moment later.
      await waitForSeriesRefresh(seriesId, deadline + SERIES_REFRESH_EXTRA_MS);
      return await sonarrFetch<SonarrEpisode[]>(path);
    }
    if (episodes.length > 0 || !justCreated || Date.now() >= deadline) return episodes;
    await new Promise((resolve) => setTimeout(resolve, EPISODE_POPULATE_POLL_MS));
  }
}

// Extra time allowed for a new series' initial refresh beyond the wait for
// its episodes to appear: the disk scan and post-add actions come after.
const SERIES_REFRESH_EXTRA_MS = 20_000;

async function waitForSeriesRefresh(seriesId: number, deadline: number): Promise<void> {
  while (Date.now() < deadline) {
    let pending = false;
    try {
      const commands = await sonarrFetch<Parameters<typeof seriesRefreshPending>[0]>("/api/v3/command");
      pending = seriesRefreshPending(commands, seriesId);
    } catch {
      // Unreadable command list: carry on rather than block the request; the
      // worst case is the race this guards against, not a failure.
      return;
    }
    if (!pending) return;
    await new Promise((resolve) => setTimeout(resolve, EPISODE_POPULATE_POLL_MS));
  }
  console.warn(`[sonarr] series ${seriesId} still refreshing at the deadline; monitoring anyway`);
}

/** Every episode Sonarr knows about for one season. */
/** Sonarr's episodes as {season, episode}, for episodeNumbering.ts. */
function asRefs<E extends SonarrEpisode>(episodes: E[]) {
  return episodes.map((e) => ({ season: e.seasonNumber, episode: e.episodeNumber, airDate: e.airDate ?? null, title: e.title ?? null, ep: e }));
}

/**
 * Sonarr's episodes making up TMDB's season, in order -- see
 * episodeNumbering.ts. Frieren's single TMDB season is Sonarr's S1 and S2.
 */
function tmdbSeasonInSonarr<E extends SonarrEpisode>(
  tmdb: TmdbLayout | null,
  all: E[],
  seasonNumber: number
): (E & { tmdbEpisode: number })[] {
  return seasonInOtherNumbering(tmdb, asRefs(all), seasonNumber).map((r) => ({ ...r.other.ep, tmdbEpisode: r.tmdbEpisode }));
}

/** Sonarr's episode for TMDB's season/episode: Frieren's TMDB S1E29 is Sonarr's S2E1. */
function tmdbEpisodeInSonarr<E extends SonarrEpisode>(
  tmdb: TmdbLayout | null,
  all: E[],
  seasonNumber: number,
  episodeNumber: number
): E | null {
  return toOtherNumbering(tmdb, asRefs(all), { season: seasonNumber, episode: episodeNumber })?.ep ?? null;
}

export async function getSonarrSeasonEpisodes(
  tmdbId: string,
  seasonNumber: number
): Promise<(SonarrEpisode & { tmdbEpisode: number })[]> {
  if (!isSonarrConfigured()) return [];
  try {
    const tvdbId = await tvdbIdForTmdb(tmdbId);
    if (!tvdbId) return [];
    const series = await sonarrFetch<{ id: number }[]>(`/api/v3/series?tvdbId=${tvdbId}`);
    if (!series[0]) return [];
    const [all, tmdb] = await Promise.all([
      sonarrFetch<SonarrEpisode[]>(`/api/v3/episode?seriesId=${series[0].id}`),
      getTmdbSeasonLayout(tmdbId),
    ]);
    return tmdbSeasonInSonarr(tmdb, all, seasonNumber);
  } catch (err) {
    console.error(`[sonarr] getSonarrSeasonEpisodes failed for ${tmdbId} S${seasonNumber}:`, err);
    return [];
  }
}

/** The chronologically earliest downloaded episode of a show, if any. */
export async function getEarliestDownloadedEpisode(
  tmdbId: string
): Promise<{ seasonNumber: number; episodeNumber: number } | null> {
  if (!isSonarrConfigured()) return null;
  try {
    const tvdbId = await tvdbIdForTmdb(tmdbId);
    if (!tvdbId) return null;
    const series = await sonarrFetch<{ id: number }[]>(`/api/v3/series?tvdbId=${tvdbId}`);
    if (!series[0]) return null;
    return earliestDownloaded(await sonarrFetch<SonarrEpisode[]>(`/api/v3/episode?seriesId=${series[0].id}`));
  } catch (err) {
    console.error(`[sonarr] getEarliestDownloadedEpisode failed for ${tmdbId}:`, err);
    return null;
  }
}

export type EpisodeState = {
  status: MediaRequestStatus;
  /** 0-100 while downloading; null when not started or metadata unresolved. */
  progress: number | null;
  /** Sonarr's id for the episode, so a caller can look up its history. */
  episodeId?: number;
  /** Releases that stalled or failed and were replaced in the last day. */
  tried?: number;
};
export type EpisodeStatusMap = Record<number, EpisodeState>;

/**
 * A season of a show Sonarr can't hold: what Jellyfin has a file for (it
 * numbers a [tmdbid-N] folder as TMDB does), and what is on its way in
 * SABnzbd under a "[tv tmdb:..]" job -- see tvJobRules.ts.
 */
async function unlistedSeasonStatuses(tmdbId: string, seasonNumber: number): Promise<EpisodeStatusMap> {
  const [onDisk, jobs] = await Promise.all([
    getJellyfinSeasonEpisodesOnDisk(tmdbId, seasonNumber),
    listSabJobs().catch((): SabJob[] => []),
  ]);
  return unlistedShowStatuses(tmdbId, seasonNumber, onDisk, jobs, unlistedSearchStates(tmdbId, seasonNumber));
}

/**
 * Per-episode status and live progress for one season, derived from Sonarr
 * rather than stored in Streamy -- Sonarr already knows what's on disk and
 * what's queued, and a per-episode table would just drift out of sync.
 */
export async function getSonarrSeasonStatuses(
  tmdbId: string,
  seasonNumber: number
): Promise<EpisodeStatusMap> {
  if (!isSonarrConfigured()) return {};
  try {
    // A show TVDB doesn't list can't be in Sonarr, so Jellyfin (on disk) and
    // SABnzbd (on its way) are the only records of its episodes -- without
    // this they had no Play button and no progress.
    if (!(await tvdbIdForTmdb(tmdbId))) return await unlistedSeasonStatuses(tmdbId, seasonNumber);
    const episodes = await getSonarrSeasonEpisodes(tmdbId, seasonNumber);
    if (episodes.length === 0) return {};

    const queue = await sonarrFetch<{
      records: { episodeId?: number; size: number; sizeleft: number }[];
    }>(`/api/v3/queue?pageSize=${QUEUE_PAGE_SIZE}`);
    const queued = new Map<number, { size: number; sizeleft: number }>();
    for (const r of queue.records) {
      if (r.episodeId != null) queued.set(r.episodeId, { size: r.size, sizeleft: r.sizeleft });
    }

    const statuses: EpisodeStatusMap = {};
    for (const ep of episodes) {
      const q = queued.get(ep.id);
      if (ep.hasFile) {
        statuses[ep.tmdbEpisode] = { status: "available", progress: null, episodeId: ep.id };
      } else if (q) {
        statuses[ep.tmdbEpisode] = {
          status: "downloading",
          progress: q.size > 0 ? Math.round(((q.size - q.sizeleft) / q.size) * 100) : null,
          episodeId: ep.id,
        };
      } else if (ep.monitored) {
        // "requested" (still searching) vs "noReleaseFound" (searched, came
        // up empty) -- see isSearchStale for the rationale. Without this an
        // episode with nothing available looked identical to one about to
        // succeed any second. hasRecentlyTriggeredSearch covers the window
        // right after *we* asked Sonarr to search, before its own
        // lastSearchTime has actually updated to reflect that -- see its doc.
        statuses[ep.tmdbEpisode] = {
          status:
            isSearchStale(ep.lastSearchTime) && !hasRecentlyTriggeredSearch(ep.id)
              ? "noReleaseFound"
              : "requested",
          progress: null,
          episodeId: ep.id,
        };
      }
    }
    return statuses;
  } catch (err) {
    console.error(`[sonarr] getSonarrSeasonStatuses failed for ${tmdbId} S${seasonNumber}:`, err);
    return {};
  }
}

/**
 * An episode request's answer. `notListed` means Sonarr's episode list (from
 * TVDB) doesn't have the episode at all, so there is nothing to monitor or
 * search: TVDB often trails TMDB by weeks for new streaming shows (The Rotten
 * Files S1E8-E10, 2026-11). It is a dead end the viewer can't retry past, not
 * a failure.
 */
export type EpisodeRequestResult = { ok: true } | { ok: false; error: string; notListed?: true };

/** Monitors and searches a single episode. */
export async function requestEpisode(
  tmdbId: string,
  seasonNumber: number,
  episodeNumber: number,
  tier: QualityTier = "hd"
): Promise<EpisodeRequestResult> {
  if (!isSonarrConfigured()) return { ok: false, error: "Sonarr is not configured" };
  try {
    // TVDB doesn't list it, so Sonarr never can: fetch it from usenet directly.
    if (!(await tvdbIdForTmdb(tmdbId))) return await requestUnlistedEpisodes(tmdbId, seasonNumber, episodeNumber, tier);
    const series = await ensureSeriesInSonarr(tmdbId, tier);
    if (!series.ok) return series;

    // The whole show, not the one season: TMDB's season may be split across
    // several of Sonarr's (see episodeNumbering.ts).
    const [episodes, tmdb] = await Promise.all([
      episodesWhenReady(series.sonarrId, null, series.created),
      getTmdbSeasonLayout(tmdbId),
    ]);
    if (episodes.length === 0) {
      // Sonarr has not fetched the show's episodes yet -- see
      // searchSeasonOncePopulated. The request is accepted and finished then.
      void searchEpisodeOncePopulated(series.sonarrId, tmdbId, seasonNumber, episodeNumber);
      return { ok: true };
    }
    return await searchEpisode(series.sonarrId, tmdbId, seasonNumber, episodeNumber, episodes, tmdb);
  } catch (err) {
    console.error(`[sonarr] requestEpisode failed for ${tmdbId} S${seasonNumber}E${episodeNumber}:`, err);
    return { ok: false, error: err instanceof Error ? err.message : "Unknown Sonarr error" };
  }
}

/** Monitors and searches one episode of a series whose episodes Sonarr has. */
async function searchEpisode(
  seriesId: number,
  tmdbId: string,
  seasonNumber: number,
  episodeNumber: number,
  episodes: SonarrEpisode[],
  tmdb: TmdbLayout | null
): Promise<EpisodeRequestResult> {
  const episode = tmdbEpisodeInSonarr(tmdb, episodes, seasonNumber, episodeNumber);
  if (!episode) return { ok: false, error: "Episode not found in Sonarr", notListed: true };

  await sonarrFetch(`/api/v3/episode/monitor`, {
    method: "PUT",
    body: JSON.stringify({ episodeIds: [episode.id], monitored: true }),
  });
  // Through the same queue a season uses, rather than firing a search
  // straight at Sonarr. Searching directly left nothing anywhere to say the
  // episode had been asked for, so the admin panel stayed empty until
  // Sonarr happened to grab something -- and if the search found nothing,
  // forever. Queuing it records the request first, and the drain this kicks
  // off searches it immediately anyway, so nothing gets slower.
  await searchEpisodesInOrder(seriesId, [episode.id]);
  // Alongside the ordinary search, for a release Sonarr finds but cannot
  // place -- see deepSearchSonarrEpisode. Never awaited.
  void deepSearchSonarrEpisode(seriesId, episode.id).catch((err) =>
    console.error(`[sonarr] episode deep search failed for ${tmdbId} S${seasonNumber}E${episodeNumber}:`, err)
  );
  return { ok: true };
}

/** Finishes an episode request once Sonarr has the show's episodes. Never throws. */
async function searchEpisodeOncePopulated(
  seriesId: number,
  tmdbId: string,
  seasonNumber: number,
  episodeNumber: number
): Promise<void> {
  try {
    const episodes = await episodesOncePopulated(seriesId);
    if (episodes.length === 0) return;
    const result = await searchEpisode(seriesId, tmdbId, seasonNumber, episodeNumber, episodes, await getTmdbSeasonLayout(tmdbId));
    if (!result.ok) console.error(`[sonarr] late search for ${tmdbId} S${seasonNumber}E${episodeNumber}: ${result.error}`);
  } catch (err) {
    console.error(`[sonarr] late search for ${tmdbId} S${seasonNumber}E${episodeNumber} failed:`, err);
  }
}

/**
 * The search queue's storage, loaded on demand rather than imported at the top
 * of this file.
 *
 * sonarr.ts is pulled in by unit tests that are pure by design -- CI installs
 * with --ignore-scripts, so the generated Prisma client does not exist there at
 * all. A static import would make the database a load-time dependency of every
 * one of those tests, which is what broke the build the first time this queue
 * landed. Deferring it keeps the queue's storage a runtime concern of the two
 * functions that actually touch it.
 */
function searchQueue() {
  return import("./pendingEpisodeSearch");
}

/**
 * Queues the given episodes to be searched one at a time, in the order
 * supplied, waiting for each grab to finish before starting the next so
 * downloads queue up in episode order.
 *
 * The queue is persisted rather than held in this process. A 64-episode
 * season takes the better part of an hour to work through, and when the chain
 * lived only in memory a deploy part-way through dropped everything left with
 * no trace -- episode 1 downloaded, the rest sat monitored and un-searched
 * forever, because Sonarr's RSS sync only picks up new releases and never
 * back-searches. Persisting it means the chain resumes on the next page load
 * instead.
 */
/**
 * How long a SeasonSearch gets before its episodes fall back to individual
 * searches. Measured: a 21-episode SeasonSearch took 144s on an idle Sonarr
 * and several minutes under load, so fifteen minutes is generous without
 * leaving a missed episode waiting long.
 */
const BATCH_GRACE_MS = 15 * 60_000;

/**
 * Records episodes a SeasonSearch/SeriesSearch is covering.
 *
 * Without this, only the individually searched lead episodes had rows, so a
 * season request showed two rows and the rest appeared only once grabbed --
 * reported for South Park as "newly queued downloads aren't showing up". They
 * are recorded now with a searchAfter in the future: visible immediately,
 * left alone by the drain while the batch works, and searched individually
 * afterwards only if the batch missed them.
 */
async function recordBatchedEpisodes(seriesId: number, episodeIds: number[]): Promise<void> {
  if (episodeIds.length === 0) return;
  for (const id of episodeIds) markEpisodeSearchTriggered(id);
  await (await searchQueue()).enqueueEpisodeSearches(
    seriesId,
    episodeIds,
    new Date(Date.now() + BATCH_GRACE_MS)
  );
  await storeSeriesLabels(seriesId);
}

/**
 * Records the request, then starts working on it.
 *
 * The await matters and is the whole point: the caller's HTTP response is
 * what the admin panel refreshes on, so an enqueue that is still in flight
 * when the response returns means the panel renders before the rows exist and
 * shows nothing. Reported as downloads not appearing until much later.
 *
 * The drain is deliberately not awaited -- a season takes minutes, and the
 * request should return as soon as the work is *recorded*, not once it is
 * done.
 */
async function searchEpisodesInOrder(seriesId: number, episodeIds: number[]): Promise<void> {
  // Marked for the whole batch up front, not just as each one's own turn
  // comes up below: this chain runs sequentially and can take minutes for a
  // full season, so an episode still waiting its turn -- monitored and
  // genuinely queued, just not searched yet -- would otherwise show
  // whatever its lastSearchTime said before this request (stale, for one
  // that had already failed once), i.e. "no releases found" for a season
  // that had, in reality, only just been asked for.
  for (const id of episodeIds) markEpisodeSearchTriggered(id);
  await (await searchQueue()).enqueueEpisodeSearches(seriesId, episodeIds);
  await storeSeriesLabels(seriesId);
  void drainEpisodeSearches();
}

/**
 * One drain at a time. The queue is a strict order, so a second worker would
 * either search out of order or search the same episode twice.
 *
 * In-process is enough: Streamy runs as a single Node server. If that ever
 * stops being true this needs a real claim on the row.
 */
let draining = false;

/** Works the persisted queue until it is empty. Never throws. */
async function drainEpisodeSearches(deadline: number | null = null): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    // The in-memory search marks do not survive the restart this queue exists
    // to tolerate, so re-assert them for everything still waiting -- without
    // this, a resumed season reads as "no releases found" until its turn.
    const queue = await searchQueue();
    for (const id of await queue.pendingSearchIds()) markEpisodeSearchTriggered(id);

    let backlogWaits = 0;

    for (;;) {
      // A pass is bounded, not exhaustive. A long season legitimately takes
      // longer than any single HTTP request should, and before the warden
      // there was no reliable next pass, so the drain ran until the queue was
      // empty -- which now means the caller times out mid-drain. Stopping on
      // a budget is safe precisely because the next pass is guaranteed.
      if (deadline != null && Date.now() >= deadline) {
        console.warn("[sonarr] search queue drain hit its time budget; resuming next pass");
        return;
      }

      // Do not pile onto a backlog. Checked before taking the next item so a
      // busy Sonarr simply delays the drain rather than filling its command
      // queue -- which is what starved RssSync and left a freshly requested
      // show reporting "no release found" for half an hour.
      const outstanding = await outstandingSearches();
      if (outstanding === null || outstanding >= MAX_OUTSTANDING_SEARCHES) {
        backlogWaits += 1;
        if (backlogWaits > MAX_BACKLOG_WAITS) {
          console.warn("[sonarr] search queue still busy; leaving the rest for the next pass");
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, BACKLOG_POLL_MS));
        continue;
      }
      backlogWaits = 0;

      // Re-read each time round rather than once before the loop: a pass can
      // run for minutes, and episodes grabbed during it should stop being
      // searched as soon as that is true.
      const downloading = await episodesInQueue();

      const due = await queue.duePendingSearches();
      if (due.length === 0) return;

      // Validated at their turn rather than trusting the queue, which may have
      // been written an hour ago. An explicit search grabs regardless of
      // monitoring, so without this a cancelled episode would simply start
      // downloading again: unmonitored means cancelled. Already downloading
      // counts as done -- searching it again grabs a second copy.
      const candidates: SearchCandidate[] = [];
      for (const row of due.slice(0, DRAIN_BATCH_ROWS)) {
        try {
          const episode = await sonarrFetch<{ monitored: boolean; hasFile: boolean; seasonNumber: number }>(
            `/api/v3/episode/${row.episodeId}`
          );
          if (!episode.monitored || episode.hasFile || downloading.has(row.episodeId)) {
            await queue.completePendingSearch(row.episodeId);
            continue;
          }
          candidates.push({ episodeId: row.episodeId, seriesId: row.seriesId, seasonNumber: episode.seasonNumber });
        } catch (err) {
          console.error(`[sonarr] could not check queued episode ${row.episodeId}:`, err);
          await queue.failPendingSearch(row.episodeId);
        }
      }
      if (candidates.length === 0) continue;

      // Grouped and run side by side, not one episode at a time in request
      // order -- see planSearches. Order stopped mattering on 2026-09-28;
      // time to ready is what counts.
      const wholeSeasons = await wholeSeasonsAmong(candidates, await queue.pendingSearchIds());
      const plan = planSearches(candidates, MAX_OUTSTANDING_SEARCHES - outstanding, wholeSeasons);
      const results = await Promise.all(
        plan.map(async (search) => {
          try {
            const cmd = await sonarrFetch<{ id: number }>(`/api/v3/command`, {
              method: "POST",
              body: JSON.stringify(
                search.kind === "season"
                  ? { name: "SeasonSearch", seriesId: search.seriesId, seasonNumber: search.seasonNumber }
                  : { name: "EpisodeSearch", episodeIds: search.episodeIds }
              ),
            });
            for (const id of search.episodeIds) markEpisodeSearchTriggered(id);
            return { search, finished: await waitForSonarrCommand(cmd.id), failed: false };
          } catch (err) {
            console.error(`[sonarr] ${search.kind} search failed for ${search.episodeIds.join(",")}:`, err);
            return { search, finished: false, failed: true };
          }
        })
      );

      let stillQueued = false;
      for (const { search, finished, failed } of results) {
        if (failed) {
          for (const id of search.episodeIds) await queue.failPendingSearch(id);
        } else if (finished) {
          for (const id of search.episodeIds) await queue.completePendingSearch(id);
        } else {
          // Still waiting in Sonarr's own queue: the search has not run, so
          // the rows stay.
          stillQueued = true;
        }
      }
      if (stillQueued) {
        // Sonarr is backed up, and issuing more is exactly how the backlog grew.
        console.warn("[sonarr] searches still queued in Sonarr; pausing the drain");
        return;
      }
      if (results.some((r) => r.failed)) {
        // The usual cause is Sonarr being briefly unreachable, which affects
        // whatever is at the head of the queue rather than these episodes in
        // particular -- so pause instead of burning their attempts at once.
        await new Promise((resolve) => setTimeout(resolve, COMMAND_POLL_MS));
      }
    }
  } catch (err) {
    // A database failure, i.e. the queue itself is unreadable. The next
    // caller retries.
    console.error("[sonarr] search queue drain failed:", err);
  } finally {
    draining = false;
  }
}

/**
 * Resumes the search queue if anything is waiting. Safe to call from hot
 * paths: it returns immediately while a drain is already running, and never
 * throws.
 *
 * This is what makes the queue self-healing after a restart -- the drain that
 * was interrupted picks up again the next time anyone loads a page.
 */
export function maybeDrainEpisodeSearches(): void {
  if (!isSonarrConfigured()) return;
  void drainEpisodeSearches();
}

/**
 * Drains the queue and waits for the pass to finish.
 *
 * The fire-and-forget version above is right for a page render, which must not
 * block on a season's worth of searching. It is not enough on its own: when
 * Sonarr is busy the drain gives up with "leaving the rest for the next pass",
 * and for a long time there was no next pass unless somebody happened to load
 * the admin downloads page. That is how a queued season sat untouched for
 * hours with attempts still at zero.
 *
 * This is what the warden calls, on a schedule, so the next pass always comes.
 */
export async function drainEpisodeSearchesNow(budgetMs: number): Promise<boolean> {
  if (!isSonarrConfigured()) return false;
  await drainEpisodeSearches(Date.now() + budgetMs);
  return true;
}
/**
 * Searches a whole series in broadcast order -- season 1 episode 1 first,
 * then 2, 3, and on through later seasons -- so the show becomes watchable
 * from the beginning rather than from whichever episode happened to grab
 * first.
 *
 * Specials (season 0) are not part of it. They used to go last, which meant
 * every whole-show request also asked for dozens of bonus clips indexers
 * rarely carry, and that cancelling them did not hold: this function monitors
 * everything it is about to search, and for a new show it can run minutes
 * after the request (searchSeriesOncePopulated) or again on a repeat request
 * -- so Extras cancelled in the panel were monitored and searched again, and
 * had to be cancelled twice. Extras are downloaded when their season is asked
 * for by name.
 *
 * `justCreated` is for a series added a moment ago, whose episode list Sonarr
 * is still fetching. Without the wait a whole-show request for a show not yet
 * in Sonarr read an empty list, took it to mean there was nothing to search,
 * and returned having queued nothing: The Real Housewives of Atlanta sat in
 * the downloads panel as one "Searching..." row under "Other" with none of its
 * 405 episodes queued or searched. A season request already waited this way.
 */
async function searchSeriesInEpisodeOrder(seriesId: number, justCreated = false): Promise<void> {
  const episodes = await episodesWhenReady(seriesId, null, justCreated);
  if (episodes.length === 0 && justCreated) {
    // Still nothing after the wait: a long show on a slow metadata day. The
    // request returns, and the search starts when the episodes arrive.
    void searchSeriesOncePopulated(seriesId);
    return;
  }
  const wanted = wholeShowEpisodes(episodes);
  if (wanted.length === 0) return;

  // Monitor before searching. An explicit EpisodeSearch grabs regardless of
  // monitoring, so downloads would still start -- but an unmonitored episode
  // reads as "not wanted" everywhere else: it shows an idle Download button
  // while it waits its turn, and the idle-title healer skips it entirely, so
  // anything the search fails to find would never be retried.
  await sonarrFetch(`/api/v3/episode/monitor`, {
    method: "PUT",
    body: JSON.stringify({ episodeIds: wanted.map((e) => e.id), monitored: true }),
  });

  // Same split as a season request: the opening episodes individually, so
  // the show becomes watchable as fast as possible, then one SeriesSearch for
  // the rest. Searching a whole series an episode at a time is the same
  // fifteen-fold waste -- 147s per EpisodeSearch against ~10s per episode
  // when they are batched -- and a long-running show is hundreds of them.
  const ids = wanted.map((e) => e.id);
  await searchEpisodesInOrder(seriesId, ids.slice(0, LEAD_EPISODES));
  await recordBatchedEpisodes(seriesId, ids.slice(LEAD_EPISODES));

  if (ids.length > LEAD_EPISODES) {
    sonarrFetch(`/api/v3/command`, {
      method: "POST",
      body: JSON.stringify({ name: "SeriesSearch", seriesId }),
    }).catch((err) => {
      // The lead episodes are queued and the healer re-searches whatever is
      // still wanted, so a failed batch loses speed, not the request.
      console.error(`[sonarr] SeriesSearch failed for ${seriesId}:`, err);
    });
  }
}

/** How long a new series is watched for its episode list after the request has returned. */
const LATE_POPULATE_TIMEOUT_MS = 10 * 60_000;
const LATE_POPULATE_POLL_MS = 5_000;

/**
 * A series' episodes, once Sonarr has fetched them; empty if it still has
 * none at the deadline, which is logged.
 *
 * Adding a series only queues its metadata refresh, and Sonarr works its
 * command queue one command at a time. With a series search or two ahead of
 * it, the refresh for a show added at 00:14 did not start until 00:18
 * (2026-10-19, Code Geass and Chernobyl behind The Wire and Severance), so
 * the twenty seconds a request itself waits (episodesWhenReady) are not
 * enough. Whoever asked has their answer by then; this finishes the job.
 */
async function episodesOncePopulated(seriesId: number): Promise<SonarrEpisode[]> {
  const deadline = Date.now() + LATE_POPULATE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, LATE_POPULATE_POLL_MS));
    const episodes = await sonarrFetch<SonarrEpisode[]>(`/api/v3/episode?seriesId=${seriesId}`);
    if (episodes.length === 0) continue;
    // Sonarr's post-add actions reset monitoring once the episodes are in;
    // wait them out so the monitoring applied next is the last word.
    await waitForSeriesRefresh(seriesId, Date.now() + SERIES_REFRESH_EXTRA_MS);
    return await sonarrFetch<SonarrEpisode[]>(`/api/v3/episode?seriesId=${seriesId}`);
  }
  console.error(`[sonarr] series ${seriesId} had no episodes ${LATE_POPULATE_TIMEOUT_MS / 60_000} minutes after being added; nothing was searched`);
  return [];
}

/** Starts the ordered search for a new series once Sonarr has its episodes. Never throws. */
async function searchSeriesOncePopulated(seriesId: number): Promise<void> {
  try {
    if ((await episodesOncePopulated(seriesId)).length === 0) return;
    await searchSeriesInEpisodeOrder(seriesId);
  } catch (err) {
    console.error(`[sonarr] late search for new series ${seriesId} failed:`, err);
  }
}

/** Sonarr's full release search asks every indexer; it takes a minute or two. */
const SEASON_DEEP_SEARCH_TIMEOUT_MS = 180_000;
const seasonDeepSearching = new Set<string>();

/**
 * The second chance for a season no search can find anything for: grabs a
 * season pack Sonarr found but rejected only as "Unknown Series", telling it
 * which series the pack is -- see seasonDeepSearchRules.ts. Returns the title
 * grabbed, or null. One at a time per season.
 *
 * Only for a season with nothing on disk and nothing in flight, and only when
 * the search turned up nothing Sonarr would take by itself: a pack fetched
 * beside episodes already arriving would download the season twice.
 */
export async function deepSearchSonarrSeason(seriesId: number, seasonNumber: number): Promise<string | null> {
  if (!isSonarrConfigured()) return null;
  const key = `${seriesId}:${seasonNumber}`;
  if (seasonDeepSearching.has(key)) return null;
  seasonDeepSearching.add(key);
  try {
    const nothingYet = async (): Promise<number[] | null> => {
      const [episodes, queued] = await Promise.all([
        sonarrFetch<SonarrEpisode[]>(`/api/v3/episode?seriesId=${seriesId}&seasonNumber=${seasonNumber}`),
        episodesInQueue(),
      ]);
      const idle = episodes.every((e) => !e.hasFile && !queued.has(e.id));
      return episodes.length > 0 && idle ? episodes.map((e) => e.id) : null;
    };
    if (!(await nothingYet())) return null;

    const [series, releases] = await Promise.all([
      sonarrFetch<{
        title: string;
        year: number;
        alternateTitles?: { title?: string }[];
        originalLanguage?: { id: number; name?: string };
      }>(`/api/v3/series/${seriesId}`),
      sonarrFetch<SeasonRelease[]>(`/api/v3/release?seriesId=${seriesId}&seasonNumber=${seasonNumber}`, {
        signal: AbortSignal.timeout(SEASON_DEEP_SEARCH_TIMEOUT_MS),
      }),
    ]);
    // An accepted full-season pack is grabbed as it is: it may come from an
    // interactive-only indexer the ordinary search never asks (see
    // pickAcceptedRelease). Accepted single episodes are left to the
    // per-episode deep search, which takes them the same way.
    const acceptedPack = pickAcceptedRelease(releases.filter((r) => r.fullSeason === true));
    if (acceptedPack) {
      if (!(await nothingYet())) return null;
      await sonarrFetch(`/api/v3/release`, {
        method: "POST",
        body: JSON.stringify({ guid: acceptedPack.guid, indexerId: acceptedPack.indexerId }),
        signal: AbortSignal.timeout(60_000),
      });
      console.log(`[sonarr] deep search grabbed pack "${acceptedPack.title}" for series ${seriesId} S${seasonNumber}`);
      return acceptedPack.title;
    }
    if (releases.some((r) => !r.rejected)) return null;
    const pick = pickUnmatchedSeasonPack(releases, {
      titles: [series.title, ...(series.alternateTitles ?? []).map((a) => a.title ?? "")].filter(Boolean),
      year: series.year,
      seasonNumber,
    });
    if (!pick) return null;

    // Read again: the search above took a minute, and a grab may have landed.
    const episodeIds = await nothingYet();
    if (!episodeIds) return null;
    // Sonarr's "Override and Grab": the release as found, with the series,
    // episodes, quality and languages stated rather than parsed.
    await sonarrFetch(`/api/v3/release`, {
      method: "POST",
      body: JSON.stringify({
        guid: pick.guid,
        indexerId: pick.indexerId,
        shouldOverride: true,
        seriesId,
        episodeIds,
        quality: pick.quality,
        languages: overrideLanguages(pick, series.originalLanguage),
      }),
      signal: AbortSignal.timeout(60_000),
    });
    console.log(
      `[sonarr] deep search grabbed "${pick.title}" for series ${seriesId} S${seasonNumber} (Sonarr had it as Unknown Series)`
    );
    return pick.title;
  } finally {
    seasonDeepSearching.delete(key);
  }
}

/**
 * The same second chance for one episode: a release of that episode Sonarr
 * rejected only as "Unknown Series" -- or, when the only copy anywhere is a
 * season pack named that way, the pack, for every episode of the season
 * still missing. A larger download than was asked for beats none at all.
 * Returns the title grabbed, or null.
 */
export async function deepSearchSonarrEpisode(seriesId: number, episodeId: number): Promise<string | null> {
  if (!isSonarrConfigured()) return null;
  const key = `episode:${episodeId}`;
  if (seasonDeepSearching.has(key)) return null;
  seasonDeepSearching.add(key);
  try {
    const stillMissing = async (): Promise<(SonarrEpisode & { seriesId?: number }) | null> => {
      const [episode, queued] = await Promise.all([
        sonarrFetch<SonarrEpisode>(`/api/v3/episode/${episodeId}`),
        episodesInQueue(),
      ]);
      return !episode.hasFile && !queued.has(episode.id) ? episode : null;
    };
    const episode = await stillMissing();
    if (!episode) return null;

    const [series, releases] = await Promise.all([
      sonarrFetch<{
        title: string;
        year: number;
        alternateTitles?: { title?: string }[];
        originalLanguage?: { id: number; name?: string };
      }>(`/api/v3/series/${seriesId}`),
      sonarrFetch<SeasonRelease[]>(`/api/v3/release?episodeId=${episodeId}`, {
        signal: AbortSignal.timeout(SEASON_DEEP_SEARCH_TIMEOUT_MS),
      }),
    ]);
    // An accepted release is grabbed as it is -- see pickAcceptedRelease for
    // why this no longer just returns and leaves it to Sonarr.
    const accepted = pickAcceptedRelease(releases);
    if (accepted) {
      if (!(await stillMissing())) return null;
      await sonarrFetch(`/api/v3/release`, {
        method: "POST",
        body: JSON.stringify({ guid: accepted.guid, indexerId: accepted.indexerId }),
        signal: AbortSignal.timeout(60_000),
      });
      console.log(`[sonarr] deep search grabbed "${accepted.title}" for episode ${episodeId}`);
      return accepted.title;
    }
    const target = {
      titles: [series.title, ...(series.alternateTitles ?? []).map((a) => a.title ?? "")].filter(Boolean),
      year: series.year,
      seasonNumber: episode.seasonNumber,
      episodeNumber: episode.episodeNumber,
    };
    const single = pickUnmatchedEpisode(releases, target);
    const pick = single ?? pickUnmatchedSeasonPack(releases, target);
    if (!pick) {
      // Nothing Sonarr's own search found will do: last, ask every indexer by text.
      return await textSearchSonarrEpisode(series, episode, seriesId, stillMissing);
    }
    if (!(await stillMissing())) return null;

    let episodeIds = [episodeId];
    if (!single) {
      const [season, queued] = await Promise.all([
        sonarrFetch<SonarrEpisode[]>(`/api/v3/episode?seriesId=${seriesId}&seasonNumber=${episode.seasonNumber}`),
        episodesInQueue(),
      ]);
      episodeIds = season.filter((e) => !e.hasFile && !queued.has(e.id)).map((e) => e.id);
      if (!episodeIds.includes(episodeId)) return null;
    }
    await sonarrFetch(`/api/v3/release`, {
      method: "POST",
      body: JSON.stringify({
        guid: pick.guid,
        indexerId: pick.indexerId,
        shouldOverride: true,
        seriesId,
        episodeIds,
        quality: pick.quality,
        languages: overrideLanguages(pick, series.originalLanguage),
      }),
      signal: AbortSignal.timeout(60_000),
    });
    console.log(
      `[sonarr] deep search grabbed "${pick.title}" for episode ${episodeId} (Sonarr had it as Unknown Series)`
    );
    return pick.title;
  } finally {
    seasonDeepSearching.delete(key);
  }
}

const lastTextSearch = new Map<number, number>();

/**
 * The last resort for one episode: a plain text search across every indexer,
 * each hit checked by Sonarr's parser and the best pushed to Sonarr -- see
 * textSearchRules.ts. Returns the title pushed, or null. At most once per
 * TEXT_SEARCH_EVERY_MS per episode.
 */
async function textSearchSonarrEpisode(
  series: { title: string; alternateTitles?: { title?: string }[]; runtime?: number },
  episode: SonarrEpisode & { title?: string },
  seriesId: number,
  stillMissing: () => Promise<SonarrEpisode | null>
): Promise<string | null> {
  const last = lastTextSearch.get(episode.id);
  if (last && Date.now() - last < TEXT_SEARCH_EVERY_MS) return null;
  lastTextSearch.set(episode.id, Date.now());

  for (const query of episodeQueries(series.title, episode.seasonNumber, episode.episodeNumber, episode.title)) {
    let results;
    try {
      results = await prowlarrTextSearch(query, PROWLARR_TV);
    } catch (err) {
      console.error(`[sonarr] text search "${query}" failed:`, err);
      return null;
    }
    // A by-title query returns the episode's name rather than its number;
    // the parser below is what decides either way.
    const byNumber = query.endsWith(`E${String(episode.episodeNumber).padStart(2, "0")}`);
    const candidates = rankTextResults(
      byNumber ? results.filter((r) => namesEpisode(r.title, episode.seasonNumber, episode.episodeNumber)) : results
    ).slice(0, 10);
    for (const r of candidates) {
      const parsed = await sonarrFetch<{
        series?: { id: number };
        episodes?: { id: number }[];
        parsedEpisodeInfo?: { quality?: { quality?: { name?: string } } };
      }>(`/api/v3/parse?title=${encodeURIComponent(r.title)}`).catch(() => null);
      const ids = (parsed?.episodes ?? []).map((e) => e.id);
      if (parsed?.series?.id !== seriesId || ids.length !== 1 || ids[0] !== episode.id) continue;
      if (!(await stillMissing())) return null;
      const title = pushTitle(r.title, parsed.parsedEpisodeInfo?.quality?.quality?.name, r.size, series.runtime);
      // Seeders and size are left out on purpose: the deep search already
      // overlooks a low seed count (at least one, checked in rankTextResults)
      // and the size cap. The blocklist still applies -- a push is judged
      // like any other release.
      const decision = await sonarrFetch<{ approved?: boolean; rejections?: string[] }[] | { approved?: boolean; rejections?: string[] }>(
        `/api/v3/release/push`,
        {
          method: "POST",
          body: JSON.stringify({
            title,
            downloadUrl: r.downloadUrl,
            protocol: r.protocol === "usenet" ? "usenet" : "torrent",
            publishDate: r.publishDate ?? new Date().toISOString(),
            indexer: `${r.indexer ?? "Prowlarr"} (text search)`,
          }),
          signal: AbortSignal.timeout(60_000),
        }
      );
      const d = Array.isArray(decision) ? decision[0] : decision;
      if (d?.approved) {
        console.log(`[sonarr] text search grabbed "${title}" (${r.indexer}) for episode ${episode.id}`);
        return title;
      }
      console.log(`[sonarr] text search: Sonarr refused "${title}": ${(d?.rejections ?? []).join("; ")}`);
    }
  }
  return null;
}

/** Monitors and searches every episode in one season. */
export async function requestSeason(
  tmdbId: string,
  seasonNumber: number,
  tier: QualityTier = "hd"
): Promise<EpisodeRequestResult> {
  if (!isSonarrConfigured()) return { ok: false, error: "Sonarr is not configured" };
  try {
    // TVDB doesn't list it, so Sonarr never can: fetch its aired episodes from usenet directly.
    if (!(await tvdbIdForTmdb(tmdbId))) return await requestUnlistedEpisodes(tmdbId, seasonNumber, null, tier);
    const series = await ensureSeriesInSonarr(tmdbId, tier);
    if (!series.ok) return series;

    const [allEpisodes, tmdb] = await Promise.all([
      episodesWhenReady(series.sonarrId, null, series.created),
      getTmdbSeasonLayout(tmdbId),
    ]);
    if (allEpisodes.length === 0) {
      // Sonarr has not fetched the show's episodes yet: its refresh is
      // queued behind whatever else it is doing (see episodesOncePopulated).
      // This used to be reported as "no episodes for this season yet", a 502
      // the button showed as a failure within seconds of the click -- and a
      // retry failed at once, because an existing series does not wait. The
      // ask is good; it is finished when the episodes arrive. The season is
      // monitored now so Sonarr's refresh brings its episodes in monitored,
      // under TMDB's number, which is the best guess without the episodes;
      // the search re-monitors in Sonarr's numbering once it has them.
      await monitorSonarrSeasons(series.sonarrId, [seasonNumber]);
      void searchSeasonOncePopulated(series.sonarrId, tmdbId, seasonNumber);
      return { ok: true };
    }
    return await searchSeason(series.sonarrId, tmdbId, seasonNumber, allEpisodes, tmdb);
  } catch (err) {
    console.error(`[sonarr] requestSeason failed for ${tmdbId} S${seasonNumber}:`, err);
    return { ok: false, error: err instanceof Error ? err.message : "Unknown Sonarr error" };
  }
}

/**
 * Monitors the given seasons of a series, so future episodes are picked up
 * too. The newest season whole is following the show, new seasons included,
 * which is what the show page then says -- see newEpisodeRules.ts.
 */
async function monitorSonarrSeasons(seriesId: number, seasonNumbers: number[]): Promise<void> {
  const full = await sonarrFetch<{ monitorNewItems?: string; seasons: { seasonNumber: number; monitored: boolean }[] }>(
    `/api/v3/series/${seriesId}`
  );
  const latest = latestSeason(full.seasons);
  const updated = {
    ...full,
    ...(latest != null && seasonNumbers.includes(latest) ? { monitorNewItems: "all" } : {}),
    seasons: full.seasons.map((s) => (seasonNumbers.includes(s.seasonNumber) ? { ...s, monitored: true } : s)),
  };
  await sonarrFetch(`/api/v3/series/${seriesId}`, { method: "PUT", body: JSON.stringify(updated) });
}

/** Monitors and searches TMDB's season of a series whose episodes Sonarr has. */
async function searchSeason(
  seriesId: number,
  tmdbId: string,
  seasonNumber: number,
  allEpisodes: SonarrEpisode[],
  tmdb: TmdbLayout | null
): Promise<{ ok: true } | { ok: false; error: string }> {
  // TMDB's season in Sonarr's numbering, which can span several of
  // Sonarr's seasons: Frieren's one TMDB season is Sonarr's S1 and S2.
  //
  // Extras (Sonarr's season 0) only when Extras is the season asked for.
  // TMDB files some of TVDB's specials inside regular seasons -- SpongeBob's
  // season 3 holds "Party Pooper Pants", TVDB's S00E02 -- so asking for
  // season 3 asked for those too, and the SeasonSearch below then went out
  // for season 0 and grabbed 82 of the show's 118 specials (2026-11-15).
  const mapped = tmdbSeasonInSonarr(tmdb, allEpisodes, seasonNumber);
  const inOrder = seasonNumber === 0 ? mapped : mapped.filter((e) => e.seasonNumber !== 0);
  const sonarrSeasons = [...new Set(inOrder.map((e) => e.seasonNumber))];
  if (sonarrSeasons.length === 0) sonarrSeasons.push(seasonNumber);

  // Never season 0 itself: Extras asked for are their episodes, monitored
  // below, and a monitored season 0 would put every special into each later
  // whole-series search.
  await monitorSonarrSeasons(seriesId, sonarrSeasons.filter((s) => s !== 0));

  const ids = inOrder.map((e) => e.id);
  // An error, not a silent ok. Reporting success for a request that queued
  // nothing left the row showing "Starting..." for a season that was never
  // going to start, which is harder to diagnose than a plain failure.
  if (ids.length === 0) {
    return { ok: false, error: "Sonarr has no episodes for this season yet" };
  }

  await sonarrFetch(`/api/v3/episode/monitor`, {
    method: "PUT",
    body: JSON.stringify({ episodeIds: ids, monitored: true }),
  });

  // The opening episodes go through the ordered queue; everything else goes
  // out as one SeasonSearch.
  //
  // Measured on this setup: a single EpisodeSearch takes 147s, while one
  // SeasonSearch covering 21 episodes takes 208s. Per episode that is 147s
  // against 10s, because the cost is Sonarr's per-search overhead -- eight
  // indexers queried and ~300 releases scored, once per search, regardless
  // of how many episodes the search is for.
  //
  // Searching a season an episode at a time therefore cost roughly fifteen
  // times what it needed to. A 13-episode season was half an hour of
  // searching before the last episode was even looked for.
  //
  // The ordered queue is still what makes a show watchable from the start,
  // so the opening episodes keep it: they are searched individually and
  // first, which gets episode 1 grabbed in ~147s rather than waiting on a
  // 208s batch. The batch then fetches the rest in one go, and the drain
  // skips anything the batch already has in flight.
  //
  // Only a Sonarr season asked for whole goes out as a SeasonSearch: sent from
  // here it counts as started by hand, and Sonarr then grabs every episode of
  // the season, monitored or not (coversWholeSeason). The episodes of a
  // season only partly asked for -- and Extras -- are searched one by one.
  const requested = new Set(ids);
  const wholeSeasons = sonarrSeasons.filter(
    (s) => s > 0 && coversWholeSeason(allEpisodes.filter((e) => e.seasonNumber === s), requested)
  );
  const lead = ids.slice(0, LEAD_EPISODES);
  const rest = ids.slice(LEAD_EPISODES);
  const seasonOf = new Map(inOrder.map((e) => [e.id, e.seasonNumber]));
  const batched = rest.filter((id) => wholeSeasons.includes(seasonOf.get(id) ?? -1));
  const oneByOne = rest.filter((id) => !wholeSeasons.includes(seasonOf.get(id) ?? -1));
  await searchEpisodesInOrder(seriesId, [...lead, ...oneByOne]);
  await recordBatchedEpisodes(seriesId, batched);

  for (const sonarrSeason of wholeSeasons) {
    if (batched.length > 0) {
      // Fire-and-forget, and deliberately not part of the ordered queue: this
      // is one command for the whole season, and waiting on it would make the
      // request block for the length of a full search.
      sonarrFetch(`/api/v3/command`, {
        method: "POST",
        body: JSON.stringify({ name: "SeasonSearch", seriesId, seasonNumber: sonarrSeason }),
      }).catch((err) => {
        // The lead episodes are already queued, and the healer re-searches
        // anything still wanted, so a failed batch degrades to the old
        // behaviour rather than losing the season.
        console.error(`[sonarr] SeasonSearch failed for ${sonarrSeason}:`, err);
      });
    }
    // Alongside, not after: the ordinary search can only report "nothing" for
    // a pack Sonarr cannot place, and a viewer who just asked should not wait
    // on the healer's second idle retry to find that out. Never awaited.
    void deepSearchSonarrSeason(seriesId, sonarrSeason).catch((err) =>
      console.error(`[sonarr] season deep search failed for ${tmdbId} S${sonarrSeason}:`, err)
    );
  }
  return { ok: true };
}

/** Finishes a season request once Sonarr has the show's episodes. Never throws. */
async function searchSeasonOncePopulated(seriesId: number, tmdbId: string, seasonNumber: number): Promise<void> {
  try {
    const episodes = await episodesOncePopulated(seriesId);
    if (episodes.length === 0) return;
    const result = await searchSeason(seriesId, tmdbId, seasonNumber, episodes, await getTmdbSeasonLayout(tmdbId));
    if (!result.ok) console.error(`[sonarr] late season search for ${tmdbId} S${seasonNumber}: ${result.error}`);
  } catch (err) {
    console.error(`[sonarr] late season search for ${tmdbId} S${seasonNumber} failed:`, err);
  }
}

/**
 * Cancels in-flight downloads and/or removes downloaded files for a single
 * episode, or for a whole season when `episodeNumber` is omitted. Also
 * unmonitors what it clears, so Sonarr doesn't immediately re-grab it on the
 * next RSS pass -- "cancel" should mean cancelled, not "retry shortly".
 */
export async function manageSonarrEpisodes(
  tmdbId: string,
  seasonNumber: number,
  episodeNumber: number | null
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!isSonarrConfigured()) return { ok: false, error: "Sonarr is not configured" };
  try {
    const tvdbId = await tvdbIdForTmdb(tmdbId);
    if (!tvdbId) return { ok: false, error: "No TVDB id found for this show" };
    const series = await sonarrFetch<{ id: number }[]>(`/api/v3/series?tvdbId=${tvdbId}`);
    if (!series[0]) return { ok: false, error: "Show is not in Sonarr" };
    const seriesId = series[0].id;

    // In Sonarr's numbering, which may split TMDB's season differently.
    const [all, tmdb] = await Promise.all([
      sonarrFetch<SonarrEpisode[]>(`/api/v3/episode?seriesId=${seriesId}`),
      getTmdbSeasonLayout(tmdbId),
    ]);
    if (episodeNumber != null) {
      const ep = tmdbEpisodeInSonarr(tmdb, all, seasonNumber, episodeNumber);
      if (!ep) return { ok: false, error: "Episode not found in Sonarr" };
      return await removeSonarrEpisodes(seriesId, ep.seasonNumber, ep.episodeNumber);
    }
    const targets = tmdbSeasonInSonarr(tmdb, all, seasonNumber);
    if (targets.every((e) => e.seasonNumber === seasonNumber)) {
      return await removeSonarrEpisodes(seriesId, seasonNumber, null);
    }
    // Spread over several of Sonarr's seasons: each one whole where TMDB's
    // season covers all of it, otherwise episode by episode.
    for (const s of new Set(targets.map((e) => e.seasonNumber))) {
      const inThis = targets.filter((e) => e.seasonNumber === s);
      const whole = inThis.length === all.filter((e) => e.seasonNumber === s).length;
      for (const ep of whole ? [null] : inThis.map((e) => e.episodeNumber)) {
        const r = await removeSonarrEpisodes(seriesId, s, ep);
        if (!r.ok) return r;
      }
    }
    return { ok: true };
  } catch (err) {
    console.error(`[sonarr] manageSonarrEpisodes failed for ${tmdbId} S${seasonNumber}:`, err);
    return { ok: false, error: err instanceof Error ? err.message : "Unknown Sonarr error" };
  }
}

/**
 * The same, by Sonarr's own series id -- what the admin downloads panel has
 * in hand. A whole season when `episodeNumber` is null.
 */
/** A Sonarr call that failed because the thing is already gone (sonarrFetch's "Sonarr API error: 404"). */
export function isSonarrNotFound(err: unknown): boolean {
  return err instanceof Error && /^Sonarr API error: 404\b/.test(err.message);
}

export async function removeSonarrEpisodes(
  seriesId: number,
  seasonNumber: number,
  episodeNumber: number | null
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!isSonarrConfigured()) return { ok: false, error: "Sonarr is not configured" };
  try {

    const allEpisodes = await sonarrFetch<(SonarrEpisode & { episodeFileId?: number })[]>(
      `/api/v3/episode?seriesId=${seriesId}&seasonNumber=${seasonNumber}`
    );
    const targets =
      episodeNumber == null
        ? allEpisodes
        : allEpisodes.filter((e) => e.episodeNumber === episodeNumber);
    if (targets.length === 0) return { ok: false, error: "Episode not found in Sonarr" };
    const targetIds = new Set(targets.map((e) => e.id));

    // Stop wanting them first, before anything that can fail or take long.
    //
    // This used to come after a history lookup for every episode, and a slow
    // Sonarr timed that out: the whole removal was abandoned with the season
    // still monitored, and the rows came straight back. Cancelling Atlanta's
    // 48 specials on 2026-10-12 did exactly that. Once these three writes
    // have landed nothing will search for or list the episodes again, whatever
    // happens to the clean-up below.
    await sonarrFetch(`/api/v3/episode/monitor`, {
      method: "PUT",
      body: JSON.stringify({ episodeIds: targets.map((e) => e.id), monitored: false }),
    });
    // The season too, otherwise Sonarr treats it as still wanted.
    if (episodeNumber == null) {
      const full = await sonarrFetch<{ seasons: { seasonNumber: number; monitored: boolean }[] }>(
        `/api/v3/series/${seriesId}`
      );
      await sonarrFetch(`/api/v3/series/${seriesId}`, {
        method: "PUT",
        body: JSON.stringify({
          ...full,
          seasons: full.seasons.map((s) =>
            s.seasonNumber === seasonNumber ? { ...s, monitored: false } : s
          ),
        }),
      });
    }
    await (await searchQueue()).clearPendingSearches(targets.map((e) => e.id));
    // The downloads panel caches each show's wanted episodes; without this
    // the cancelled ones would be listed again until the cache expired.
    forgetSeriesPlaces(seriesId);
    forgetShared(WANTED_KEY);

    // Collected before the files go, since deleting clears the history trail
    // we need to find the still-seeding torrent. Best effort: not knowing
    // leaves a torrent seeding, which is no reason to keep the season wanted.
    const downloadIds = await getSonarrDownloadIds(targets.map((e) => e.id)).catch((err) => {
      console.error(`[sonarr] could not look up downloads for series ${seriesId} S${seasonNumber}:`, err);
      return [] as string[];
    });

    // And stop any search already running for them (it would grab regardless
    // of monitoring).
    await stopEpisodeSearches(
      targets.map((e) => e.id),
      episodeNumber == null ? { seriesId, seasonNumber } : null
    );

    // Drop anything currently downloading for these episodes.
    const dropQueued = async () => {
      const queue = await sonarrFetch<{ records: { id: number; episodeId?: number; downloadId?: string }[] }>(
        `/api/v3/queue?pageSize=${QUEUE_PAGE_SIZE}`
      );
      // A season pack is one download listed once per episode: removing the
      // first record takes the download and every sibling record with it,
      // and the next DELETE answers 404. That 404 used to abort the whole
      // cancel and report it failed (All Stars S2, 2026-12-10), though the
      // season was already unwanted -- so Ale asked for it again.
      const removed = new Set<string>();
      for (const record of queue.records) {
        if (record.episodeId == null || !targetIds.has(record.episodeId)) continue;
        if (record.downloadId && removed.has(record.downloadId)) continue;
        // A private tracker's torrent that still owes seeding stays in the client.
        const removal = await clientRemoval(record.downloadId);
        try {
          await sonarrFetch(`/api/v3/queue/${record.id}?removeFromClient=${removal.removeFromClient}&blocklist=false`, {
            method: "DELETE",
          });
        } catch (err) {
          if (!isSonarrNotFound(err)) throw err;
        }
        if (record.downloadId) removed.add(record.downloadId);
        await removal.after();
      }
    };
    await dropQueued();

    // Remove any already-imported files (one file can hold several episodes: gone already is fine).
    for (const ep of targets) {
      if (ep.episodeFileId) {
        await sonarrFetch(`/api/v3/episodefile/${ep.episodeFileId}`, { method: "DELETE" }).catch((err) => {
          if (!isSonarrNotFound(err)) throw err;
        });
      }
    }

    // A grab that was already in flight lands a moment after the first pass.
    await new Promise((resolve) => setTimeout(resolve, CANCEL_SWEEP_DELAY_MS));
    await dropQueued();

    // Sonarr stops tracking a torrent once it's imported, so removing the
    // episode leaves it seeding in the download client -- gone from Streamy
    // but still listed in qBittorrent. Finish the job here.
    if (downloadIds.length > 0) await deleteTorrents(downloadIds);

    return { ok: true };
  } catch (err) {
    console.error(`[sonarr] removeSonarrEpisodes failed for series ${seriesId} S${seasonNumber}:`, err);
    return { ok: false, error: err instanceof Error ? err.message : "Unknown Sonarr error" };
  }
}

/**
 * Removes a whole show: everything queued for search, everything
 * downloading, every file, and the series itself.
 *
 * In that order. Deleting the series first leaves its downloads running in
 * the client with nothing left to claim them, and its queued searches
 * pointing at episodes that no longer exist.
 */
export async function removeSonarrSeries(seriesId: number): Promise<boolean> {
  if (!isSonarrConfigured()) return false;
  try {
    const episodes = await sonarrFetch<SonarrEpisode[]>(`/api/v3/episode?seriesId=${seriesId}`);
    await (await searchQueue()).clearPendingSearches(episodes.map((e) => e.id));
    if (!(await cancelSonarrDownload(seriesId))) return false;
    forgetSeriesPlaces(seriesId);
    forgetShared(WANTED_KEY);
    return await deleteSonarrSeries(seriesId);
  } catch (err) {
    console.error(`[sonarr] removeSonarrSeries failed for ${seriesId}:`, err);
    return false;
  }
}

export type SeriesPlaces = {
  title: string;
  /** Episode id -> where it sits in the show. */
  episodes: Map<number, { seasonNumber: number; episodeNumber: number }>;
  /** Monitored, aired and not on disk: what the show is still owed. */
  wanted: WantedEpisode[];
};

/** How old a show's list may be when something of it is in flight, so what it is owed stays current. */
const SERIES_PLACES_TTL_MS = 5 * 60_000;

/** Drops what the panel remembers about a show whose monitoring just changed from here. */
function forgetSeriesPlaces(seriesId?: number): void {
  const lists = episodeStore().lists;
  if (seriesId == null) lists.clear();
  else lists.delete(seriesId);
  scheduleEpisodeStoreSave();
}

function placesOf(title: string, episodes: EpisodeForWanted[]): SeriesPlaces {
  return {
    title,
    episodes: new Map(episodes.map((e) => [e.id, { seasonNumber: e.seasonNumber, episodeNumber: e.episodeNumber }])),
    wanted: wantedEpisodes(episodes),
  };
}

/**
 * Each series' title and which season and episode each of its episode ids is,
 * so the downloads panel can fold per-episode rows into shows and seasons.
 * A series that cannot be read is simply absent.
 *
 * Served from the shared episode lists, and never waiting on Sonarr for a
 * show it already has a list for: an out-of-date one is used while the fresh
 * one is read behind it. `activeIds` are the shows with something in flight,
 * whose lists are refreshed every few minutes for what they are owed; a show
 * that is only on disk keeps its list until its files change.
 */
export async function getSonarrSeriesPlaces(
  seriesIds: number[],
  activeIds: Iterable<number> = seriesIds
): Promise<Map<number, SeriesPlaces>> {
  const out = new Map<number, SeriesPlaces>();
  if (!isSonarrConfigured()) return out;
  const active = new Set(activeIds);
  const byId = new Map((await seriesList().catch(() => [] as SeriesSummary[])).map((s) => [s.id, s]));
  // Only Sonarr's own ids: the panel lists shows Sonarr can't hold under the
  // negated TMDB id (unlistedDownloadRows.ts), and asking Sonarr for one 404'd
  // on every render -- 595 errors in two days (2026-12-11).
  const sonarrIds = [...new Set(seriesIds)].filter((id) => id > 0);
  await inBatches(sonarrIds, EPISODE_LIST_BATCH, async (id) => {
    try {
      const summary = byId.get(id);
      if (summary) {
        const maxAge = active.has(id) ? SERIES_PLACES_TTL_MS : EPISODE_LIST_MAX_AGE_MS;
        out.set(id, placesOf(summary.title, await seriesEpisodes(summary, maxAge, { stale: true })));
        return;
      }
      // A show the series list does not know yet (added seconds ago) is read
      // on its own, and not remembered: the list will have it shortly.
      const [title, episodes] = await Promise.all([
        sonarrFetch<{ title: string }>(`/api/v3/series/${id}`).then((s) => s.title),
        sonarrFetch<EpisodeForWanted[]>(`/api/v3/episode?seriesId=${id}`),
      ]);
      out.set(id, placesOf(title, episodes));
    } catch (err) {
      console.error(`[sonarr] could not read series ${id} for the downloads panel:`, err);
    }
  });
  return out;
}

export type SonarrRequestResult =
  | { ok: true; sonarrId: number; tvdbId: number; status: MediaRequestStatus }
  | { ok: false; error: string };

/**
 * Resolves TMDB id -> TVDB id, looks the show up in Sonarr, adds it, and
 * triggers a search. If it's already in Sonarr (e.g. added directly in
 * Sonarr's own UI, or a prior request Streamy lost track of), skips
 * straight to reporting its real current status instead of erroring on
 * Sonarr's duplicate-add rejection.
 */
export async function requestShow(
  tmdbId: string,
  tier: QualityTier = "hd"
): Promise<SonarrRequestResult> {
  if (!isSonarrConfigured()) return { ok: false, error: "Sonarr is not configured" };

  try {
    const tvdbId = await tvdbIdForTmdb(tmdbId);
    if (!tvdbId) return { ok: false, error: "No TVDB id found for this show" };

    const existing = await sonarrFetch<
      { id: number; statistics?: { episodeFileCount?: number } }[]
    >(`/api/v3/series?tvdbId=${tvdbId}`);
    if (existing[0]) {
      const status = await resolveSonarrStatus(existing[0]);
      if (status === "requested" || status === "noReleaseFound") {
        // Already in Sonarr but neither downloading nor available -- e.g. a
        // prior download was cancelled outside Streamy. resolveSonarrStatus
        // alone would silently report "requested" with nothing actually
        // searching, so kick off a fresh search here. "noReleaseFound" is an
        // old search's answer, not this click's (see requestMovie).
        // An admin's ask moves a series with no files yet onto 4K (see requestMovie).
        if (tier === "uhd") {
          const uhd = resolveQualityProfileId("uhd", SONARR_QUALITY_PROFILE_ID, SONARR_QUALITY_PROFILE_ID_4K);
          const series = await sonarrFetch<Record<string, unknown>>(`/api/v3/series/${existing[0].id}`);
          if (uhd && series.qualityProfileId !== uhd) {
            await sonarrFetch(`/api/v3/series/${existing[0].id}`, {
              method: "PUT",
              body: JSON.stringify({ ...series, qualityProfileId: uhd }),
            });
          }
        }
        await searchSeriesInEpisodeOrder(existing[0].id);
        return { ok: true, sonarrId: existing[0].id, tvdbId, status: "requested" };
      }
      return { ok: true, sonarrId: existing[0].id, tvdbId, status };
    }

    const lookup = await sonarrFetch<Record<string, unknown>[]>(
      `/api/v3/series/lookup?term=tvdb:${tvdbId}`
    );
    const match = lookup[0];
    if (!match) return { ok: false, error: "Show not found via Sonarr lookup" };

    // Every numbered season; not the specials -- see searchSeriesInEpisodeOrder.
    const seasons = Array.isArray(match.seasons)
      ? (match.seasons as { seasonNumber: number }[]).map((s) => ({
          seasonNumber: s.seasonNumber,
          monitored: s.seasonNumber !== 0,
        }))
      : [];

    const created = await sonarrFetch<{ id: number }>(`/api/v3/series`, {
      method: "POST",
      body: JSON.stringify({
        ...match,
        tvdbId,
        qualityProfileId: resolveQualityProfileId(
        tier,
        SONARR_QUALITY_PROFILE_ID,
        SONARR_QUALITY_PROFILE_ID_4K
      ),
        rootFolderPath: SONARR_ROOT_FOLDER,
        monitored: true,
        // The whole show includes what is still to come -- see newEpisodeRules.ts.
        monitorNewItems: "all",
        // Sonarr's own bulk search grabs the whole show at once, in no
        // particular order; we drive an ordered search instead.
        addOptions: { searchForMissingEpisodes: false },
        seasons,
      }),
    });
    await searchSeriesInEpisodeOrder(created.id, true);
    return { ok: true, sonarrId: created.id, tvdbId, status: "requested" };
  } catch (err) {
    console.error(`[sonarr] requestShow failed for tmdbId ${tmdbId}:`, err);
    return { ok: false, error: err instanceof Error ? err.message : "Unknown Sonarr error" };
  }
}

/** Sonarr's own self-reported integration health. See getRadarrHealthIssues for the rationale. */
export async function getSonarrHealthIssues(): Promise<RadarrHealthIssue[]> {
  if (!isSonarrConfigured()) return [];
  try {
    const issues = await sonarrFetch<{ source: string; message: string; type: string }[]>(
      "/api/v3/health"
    );
    return issues
      .filter((i) => i.type === "error" || i.type === "warning")
      .map((i) => ({ source: i.source, message: i.message, type: i.type as "error" | "warning" }));
  } catch (err) {
    console.error("[sonarr] getSonarrHealthIssues failed:", err);
    return [];
  }
}

/** See getRadarrStuckImports/isConfidenceBlockedQueueItem for the rationale -- the same check, on Sonarr's queue. */
export async function getSonarrStuckImports(): Promise<string[]> {
  if (!isSonarrConfigured()) return [];
  try {
    const queue = await sonarrFetch<{
      records: (QueueItemForImportCheck & { title: string })[];
    }>("/api/v3/queue?pageSize=250");
    return queue.records.filter(isConfidenceBlockedQueueItem).map((r) => r.title);
  } catch (err) {
    console.error("[sonarr] getSonarrStuckImports failed:", err);
    return [];
  }
}

/**
 * Seasons a hand-added pack is downloading -- see manualPackRules.ts. The
 * healer and the backlog adoption leave these alone: searching them only
 * walks the season towards a give-up while its files are on their way.
 * Empty (nothing covered) when qBittorrent cannot be read.
 */
async function packCoveredSeasons(): Promise<Set<string>> {
  try {
    const { getManualSeasonPacks } = await import("./qbittorrent");
    const { packCoversSeason, seasonKey } = await import("./manualPackRules");
    const packs = await getManualSeasonPacks();
    return new Set(packs.filter((p) => packCoversSeason(p)).map((p) => seasonKey(p.seriesId, p.seasonNumber)));
  } catch {
    return new Set();
  }
}

/** When each pack file was last handed to Sonarr, so a failed import is retried but not every pass. */
const packImportAttempts = new Map<string, number>();
/** Pack file path -> how many times it has been handed to Sonarr (PACK_IMPORT_MAX_TRIES). */
const packImportTries = new Map<string, number>();
/** Pack files whose names Sonarr's parser can't read. */
const packUnreadable = new Set<string>();

/** Files of these paths the importer gave up on, and why. */
export function packImportProblems(paths: string[]): { file: string; reason: "unreadable-name" | "not-attached" }[] {
  return paths
    .filter((p) => (packImportTries.get(p) ?? 0) >= PACK_IMPORT_MAX_TRIES)
    .map((p) => ({ file: p, reason: packUnreadable.has(p) ? ("unreadable-name" as const) : ("not-attached" as const) }));
}
const PACK_IMPORT_RETRY_MS = 30 * 60_000;
/** Files per ManualImport command: each is a hardlink and a rename, so this stays quick. */
const PACK_IMPORT_BATCH = 25;

type ParsedRelease = {
  parsedEpisodeInfo?: {
    quality?: unknown;
    languages?: { id: number; name: string }[];
    episodeNumbers?: number[];
  } | null;
};

/**
 * Imports every finished file of every hand-added pack whose episode has no
 * file yet. Returns how many were handed to Sonarr.
 *
 * Done here because Sonarr will not do it: the torrent is not in its queue,
 * and its own folder scan gives up on a folder of more than 100 files whose
 * name ("Primera Temporada") does not say which show it is. Each file is
 * matched to its episode by the number in its own name and imported with
 * Sonarr's ManualImport, in copy mode -- a hardlink on /data -- so the
 * torrent keeps seeding from the original.
 */
export async function importManualPackFiles(): Promise<number> {
  if (!isSonarrConfigured()) return 0;
  const { getManualSeasonPacks } = await import("./qbittorrent");
  const { packFileEpisode } = await import("./manualPackRules");
  const packs = await getManualSeasonPacks();
  let handed = 0;
  for (const pack of packs) {
    const ready = pack.files.filter((f) => f.done);
    if (ready.length === 0) continue;
    const [episodes, series] = await Promise.all([
      sonarrFetch<SonarrEpisode[]>(`/api/v3/episode?seriesId=${pack.seriesId}`),
      sonarrFetch<{ originalLanguage?: { id: number; name: string } }>(`/api/v3/series/${pack.seriesId}`),
    ]);
    const byNumber = new Map(
      episodes.filter((e) => e.seasonNumber === pack.seasonNumber).map((e) => [e.episodeNumber, e])
    );
    const now = Date.now();
    const mapped = ready.map((f) => {
      const n = packFileEpisode(f.name, pack.seasonNumber);
      const episode = n != null ? byNumber.get(n) : undefined;
      return { path: `${pack.savePath}/${f.name}`, episode };
    });
    for (const f of mapped) {
      // Landed (or fixed by hand): nothing to give up on any more.
      if (f.episode?.hasFile) {
        packImportTries.delete(f.path);
        packUnreadable.delete(f.path);
      }
    }
    const due = mapped.filter(
      (f): f is { path: string; episode: SonarrEpisode } =>
        f.episode != null &&
        !f.episode.hasFile &&
        (packImportTries.get(f.path) ?? 0) < PACK_IMPORT_MAX_TRIES &&
        now - (packImportAttempts.get(f.path) ?? 0) > PACK_IMPORT_RETRY_MS
    );
    for (let i = 0; i < due.length; i += PACK_IMPORT_BATCH) {
      const batch = due.slice(i, i + PACK_IMPORT_BATCH);
      const files = await Promise.all(
        batch.map(async (f) => {
          const name = f.path.split("/").pop() ?? f.path;
          const parsed = await sonarrFetch<ParsedRelease>(`/api/v3/parse?title=${encodeURIComponent(name)}`).catch(
            () => null
          );
          const info = parsed?.parsedEpisodeInfo;
          // Sonarr keeps the file's own name (renaming is off), and its rescan
          // drops a file it can't read an episode number from.
          if (parsed && !(info?.episodeNumbers?.length)) packUnreadable.add(f.path);
          const languages = (info?.languages ?? []).filter((l) => l.name !== "Unknown");
          return {
            path: f.path,
            seriesId: pack.seriesId,
            episodeIds: [f.episode.id],
            quality: info?.quality,
            // A release name rarely states its language; the show's own is the safe guess.
            languages: languages.length > 0 ? languages : series.originalLanguage ? [series.originalLanguage] : [],
            releaseGroup: "",
            indexerFlags: 0,
            releaseType: "singleEpisode",
          };
        })
      );
      for (const f of batch) {
        packImportAttempts.set(f.path, now);
        const tries = (packImportTries.get(f.path) ?? 0) + 1;
        packImportTries.set(f.path, tries);
        if (tries >= PACK_IMPORT_MAX_TRIES) {
          console.warn(
            `[sonarr] pack file ${f.path} still has no episode after ${tries} imports` +
              (packUnreadable.has(f.path) ? " (Sonarr can't read its name)" : "") +
              "; not trying again"
          );
        }
      }
      await sonarrFetch(`/api/v3/command`, {
        method: "POST",
        body: JSON.stringify({ name: "ManualImport", importMode: "copy", files }),
      });
      handed += files.length;
    }
    if (due.length > 0) {
      console.log(`[sonarr] importing ${due.length} file(s) of pack "${pack.name}" into series ${pack.seriesId}`);
      forgetSeriesPlaces(pack.seriesId);
      forgetShared(WANTED_KEY);
    }
  }
  return handed;
}

const PACK_IMPORT_INTERVAL_MS = 60_000;
let lastPackImportAt = 0;

/** importManualPackFiles at most once a minute, in the background -- for the downloads panel's renders. */
export function maybeImportManualPacks(): void {
  if (Date.now() - lastPackImportAt < PACK_IMPORT_INTERVAL_MS) return;
  lastPackImportAt = Date.now();
  importManualPackFiles().catch((err) => console.error("[sonarr] pack import failed:", err));
}

// ------------------------------------------------------------ Duplicate grabs

/** How long to look for a fresh grab's queue entry: Sonarr lists it a few seconds after sending it. */
const GRAB_QUEUE_WAIT_MS = 60_000;
const GRAB_QUEUE_POLL_MS = 5_000;

type GrabQueueDetail = GrabQueueRecord & { id: number };

/**
 * Takes a grab back out when it only duplicates episodes already on disk or
 * already downloading -- see duplicateGrabRules.ts. Run from the Grab
 * webhook, in the background; never throws. Not blocklisted: the release was
 * fine, it just was not needed.
 */
export async function dropDuplicateGrab(grab: {
  seriesId: number;
  episodeIds: number[];
  downloadId: string;
  title: string;
}): Promise<void> {
  if (!isSonarrConfigured() || !grab.downloadId || grab.episodeIds.length === 0) return;
  try {
    const deadline = Date.now() + GRAB_QUEUE_WAIT_MS;
    let queue: GrabQueueDetail[] = [];
    let mine: GrabQueueDetail[] = [];
    for (;;) {
      queue = await sonarrFetch<GrabQueueDetail[]>(`/api/v3/queue/details?seriesId=${grab.seriesId}`);
      mine = queue.filter((r) => sameDownload(r.downloadId, grab.downloadId));
      if (mine.length > 0 || Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, GRAB_QUEUE_POLL_MS));
    }
    // Already finished or gone: nothing to take back.
    if (mine.length === 0) return;
    const [history, episodes] = await Promise.all([
      sonarrFetch<{ records: { data?: { releaseSource?: string } }[] }>(
        `/api/v3/history?downloadId=${encodeURIComponent(grab.downloadId)}&eventType=1&pageSize=5`
      ),
      sonarrFetch<SonarrEpisode[]>(`/api/v3/episode?${grab.episodeIds.map((id) => `episodeIds=${id}`).join("&")}`),
    ]);
    const releaseSource = history.records[0]?.data?.releaseSource ?? null;
    if (!isDuplicateGrab({ releaseSource, downloadId: grab.downloadId, episodes, queue })) return;
    // A private tracker's torrent that still owes seeding stays in the client.
    const removal = await clientRemoval(grab.downloadId);
    await sonarrFetch(
      `/api/v3/queue/bulk?removeFromClient=${removal.removeFromClient}&blocklist=false&skipRedownload=true`,
      { method: "DELETE", body: JSON.stringify({ ids: mine.map((r) => r.id) }) }
    );
    await removal.after();
    console.log(
      `[sonarr] dropped duplicate grab "${grab.title}" (${releaseSource}): episode(s) ${grab.episodeIds.join(", ")} already on disk or downloading`
    );
  } catch (err) {
    console.error(`[sonarr] duplicate-grab check for "${grab.title}" failed:`, err);
  }
}

// --------------------------------------------------------------- New episodes

type FollowSeries = {
  id: number;
  monitored: boolean;
  monitorNewItems?: string;
  status?: string;
  nextAiring?: string | null;
  seasons: { seasonNumber: number; monitored: boolean }[];
} & Record<string, unknown>;

export type NewEpisodeFollow = {
  /** New episodes download as they air. */
  following: boolean;
  /** When Sonarr expects the next episode, if it knows. */
  nextAiring: string | null;
};

const NOT_FOLLOWING: NewEpisodeFollow = { following: false, nextAiring: null };

async function sonarrSeriesForTmdb(tmdbId: string): Promise<FollowSeries | null> {
  const tvdbId = await tvdbIdForTmdb(tmdbId);
  if (!tvdbId) return null;
  const existing = await sonarrFetch<FollowSeries[]>(`/api/v3/series?tvdbId=${tvdbId}`);
  return existing[0] ?? null;
}

function followOf(series: FollowSeries): NewEpisodeFollow {
  return { following: isFollowing(series), nextAiring: series.nextAiring ?? null };
}

/** Whether a show's new episodes download as they air -- see newEpisodeRules.ts. */
export async function getNewEpisodeFollow(tmdbId: string): Promise<NewEpisodeFollow> {
  if (!isSonarrConfigured()) return NOT_FOLLOWING;
  const series = await sonarrSeriesForTmdb(tmdbId);
  return series ? followOf(series) : NOT_FOLLOWING;
}

/**
 * Starts or stops downloading a show's new episodes as they air, without
 * touching any episode that has already aired -- see newEpisodeRules.ts.
 * Turning it on for a show Sonarr does not have yet adds it, with nothing
 * from the past wanted.
 */
export async function setNewEpisodeFollow(
  tmdbId: string,
  on: boolean,
  tier: QualityTier = "hd"
): Promise<{ ok: true; follow: NewEpisodeFollow } | { ok: false; error: string }> {
  if (!isSonarrConfigured()) return { ok: false, error: "Sonarr is not configured" };
  try {
    let seriesId: number;
    if (on) {
      const added = await ensureSeriesInSonarr(tmdbId, tier);
      if (!added.ok) return added;
      seriesId = added.sonarrId;
      // A series just added has no episodes until its first refresh, and
      // that refresh resets monitoring -- see episodesWhenReady.
      await episodesWhenReady(seriesId, null, added.created);
    } else {
      const existing = await sonarrSeriesForTmdb(tmdbId);
      if (!existing) return { ok: true, follow: NOT_FOLLOWING };
      seriesId = existing.id;
    }

    const before = await sonarrFetch<FollowEpisode[]>(`/api/v3/episode?seriesId=${seriesId}`);
    const series = await sonarrFetch<FollowSeries>(`/api/v3/series/${seriesId}`);
    await sonarrFetch(`/api/v3/series/${seriesId}`, {
      method: "PUT",
      body: JSON.stringify(followSeriesUpdate(series, on)),
    });
    // The season flag just flipped every episode of the season; put the aired
    // ones back and set the upcoming ones. Unmonitor first, so an aired
    // episode nobody asked for is wanted for as short a time as possible.
    const after = await sonarrFetch<FollowEpisode[]>(`/api/v3/episode?seriesId=${seriesId}`);
    const plan = followPlan(before, after, on, Date.now());
    if (plan.unmonitor.length > 0) {
      await sonarrFetch(`/api/v3/episode/monitor`, {
        method: "PUT",
        body: JSON.stringify({ episodeIds: plan.unmonitor, monitored: false }),
      });
    }
    if (plan.monitor.length > 0) {
      await sonarrFetch(`/api/v3/episode/monitor`, {
        method: "PUT",
        body: JSON.stringify({ episodeIds: plan.monitor, monitored: true }),
      });
    }
    return { ok: true, follow: followOf(await sonarrFetch<FollowSeries>(`/api/v3/series/${seriesId}`)) };
  } catch (err) {
    console.error(`[sonarr] setNewEpisodeFollow(${tmdbId}, ${on}) failed:`, err);
    return { ok: false, error: err instanceof Error ? err.message : "Unknown Sonarr error" };
  }
}

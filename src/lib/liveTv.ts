/**
 * Jellyfin Live TV (server-side only).
 *
 * Separate from jellyfin.ts deliberately. That file is about the *library* --
 * finding a movie by TMDB id, resolving a file to a stream. Live TV shares the
 * server and the credential but nothing else: channels aren't library items,
 * there is no TMDB id to match on, and "what is playable" is a question about
 * a broadcast schedule rather than about a file existing on disk.
 *
 * Whether Live TV *works* is answered by asking for channels, not by probing
 * for a tuner. An earlier version here did GET /LiveTv/TunerHosts, which is a
 * POST-only endpoint -- it answers 405, the call threw, and the page reported
 * "no tuner configured" while two tuners sat happily configured in Jellyfin.
 * Channels are also the thing the page actually needs, so asking for them
 * directly cannot be wrong the way an inferred signal can.
 */

import { cleanText } from "./text";
import { jellyfinHlsMasterUrl } from "./jellyfin";

const JELLYFIN_URL = process.env.JELLYFIN_URL?.replace(/\/$/, "");
const JELLYFIN_API_KEY = process.env.JELLYFIN_API_KEY;
const JELLYFIN_USER_ID = process.env.JELLYFIN_USER_ID;

const LIVE_TV_TIMEOUT_MS = 25_000;

/**
 * Cap on channels fetched.
 *
 * Jellyfin will enumerate every channel a tuner reports, and a public M3U
 * index can carry five figures of them. Some cap has to exist or the request
 * outruns the timeout.
 *
 * 2000 rather than 500 because 500 silently truncated a real lineup -- the
 * list just stopped, with nothing saying why. The grid handles the size with
 * search and incremental reveal rather than by being handed less data, and the
 * page says plainly when the cap has been hit instead of quietly cutting off.
 */
export const MAX_CHANNELS = 2000;

export type LiveChannel = {
  id: string;
  name: string;
  /** Broadcast channel number ("7.1"), when the tuner reports one. */
  number: string | null;
  /** Streamy-proxied logo URL, or null when the channel has no image. */
  logoUrl: string | null;
  now: LiveProgram | null;
  next: LiveProgram | null;
};

export type LiveProgram = {
  id: string;
  name: string;
  episodeTitle: string | null;
  overview: string | null;
  startUtc: string | null;
  endUtc: string | null;
  isLive: boolean;
  isNews: boolean;
  isSports: boolean;
};

type JfProgram = {
  Id?: string;
  Name?: string;
  EpisodeTitle?: string;
  Overview?: string;
  StartDate?: string;
  EndDate?: string;
  IsLive?: boolean;
  IsNews?: boolean;
  IsSports?: boolean;
};

type JfChannel = {
  Id?: string;
  Name?: string;
  ChannelNumber?: string;
  ImageTags?: Record<string, string>;
  CurrentProgram?: JfProgram;
};

/** Env is present. Says nothing about whether the server is actually up. */
export function isJellyfinConfiguredForLiveTv(): boolean {
  return !!(JELLYFIN_URL && JELLYFIN_API_KEY);
}

/**
 * Whether Jellyfin is actually answering.
 *
 * Env being set is not the same as the server being up, and conflating them
 * produced a genuinely misleading page: with Jellyfin down, /live reported
 * "No tuner configured" -- because the tuner probe threw, was caught, and
 * returned false. That sends you to check the tuner when the real problem is
 * the server, which is the most expensive kind of wrong error message.
 *
 * /System/Info/Public needs no auth and is the cheapest thing Jellyfin serves.
 */
export async function isJellyfinReachable(): Promise<boolean> {
  if (!isJellyfinConfiguredForLiveTv()) return false;
  try {
    const res = await fetch(`${JELLYFIN_URL}/System/Info/Public`, {
      signal: AbortSignal.timeout(LIVE_TV_TIMEOUT_MS),
      cache: "no-store",
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function liveTvFetch<T>(path: string): Promise<T> {
  return liveTvFetchJson<T>(path);
}

async function liveTvFetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${JELLYFIN_URL}${path}`, {
    ...init,
    headers: { "X-Emby-Token": JELLYFIN_API_KEY!, ...(init?.headers ?? {}) },
    signal: AbortSignal.timeout(LIVE_TV_TIMEOUT_MS),
    // A schedule is current-by-definition; a cached guide is a wrong guide.
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`Jellyfin Live TV error: ${res.status}`);
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/**
 * Live TV probes sit on a page load's critical path; a dead tuner must not
 * hang it. Generous because a large playlist is slow to enumerate -- a
 * 10,000-channel M3U is a normal thing for someone to point Jellyfin at.
 */
function toProgram(p: JfProgram | undefined | null): LiveProgram | null {
  if (!p?.Id || !p?.Name) return null;
  return {
    id: p.Id,
    // Guide text is the provider's, not ours -- see cleanText.
    name: cleanText(p.Name),
    episodeTitle: cleanText(p.EpisodeTitle) || null,
    overview: cleanText(p.Overview) || null,
    startUtc: p.StartDate || null,
    endUtc: p.EndDate || null,
    isLive: !!p.IsLive,
    isNews: !!p.IsNews,
    isSports: !!p.IsSports,
  };
}

/**
 * Channel logo, proxied through Streamy rather than linked directly.
 *
 * Same reason playback is proxied (see jellyfin.ts): JELLYFIN_URL is a
 * Tailscale-only plain-HTTP address. A browser can't route to it, and an HTTPS
 * page couldn't load an HTTP image from it anyway. Linking directly would also
 * put JELLYFIN_API_KEY in markup the client can read.
 */
function logoUrl(channel: JfChannel): string | null {
  const tag = channel.ImageTags?.Primary;
  if (!tag || !channel.Id) return null;
  return `/api/livetv/image/${channel.Id}?tag=${encodeURIComponent(tag)}`;
}

/**
 * Every channel the tuner offers, each with what's on now.
 *
 * AddCurrentProgram lets one request answer both "what channels exist" and
 * "what is on each" -- the alternative is a channel list plus an N-channel
 * guide query, which is a lot of round trips for a grid that is mostly
 * now-playing labels.
 *
 * Returns [] rather than throwing when Live TV is unconfigured or the tuner is
 * unreachable. A dead antenna is a normal state for this feature, not an error
 * the page should blow up on.
 */
export async function getLiveChannels(): Promise<LiveChannel[]> {
  if (!isJellyfinConfiguredForLiveTv()) return [];
  const params = new URLSearchParams({
    EnableImages: "true",
    AddCurrentProgram: "true",
    // Jellyfin sorts by its internal order otherwise, which bears no relation
    // to how anyone thinks about channels.
    SortBy: "SortName",
    SortOrder: "Ascending",
    Limit: String(MAX_CHANNELS),
  });
  if (JELLYFIN_USER_ID) params.set("userId", JELLYFIN_USER_ID);

  try {
    const data = await liveTvFetch<{ Items?: JfChannel[] }>(
      `/LiveTv/Channels?${params.toString()}`
    );
    return (data?.Items ?? [])
      .filter((c): c is JfChannel & { Id: string; Name: string } => !!c.Id && !!c.Name)
      .map((c) => ({
        id: c.Id,
        name: cleanText(c.Name),
        number: c.ChannelNumber || null,
        logoUrl: logoUrl(c),
        now: toProgram(c.CurrentProgram),
        next: null,
      }));
  } catch {
    return [];
  }
}

/**
 * Fills in the "up next" slot for the channels given.
 *
 * Split from getLiveChannels because it is strictly optional: a tuner with no
 * EPG (an M3U playlist with no XMLTV source, which is exactly the development
 * setup) returns nothing here, and the grid still renders usefully from
 * channel names and current-program data alone. One batched request rather
 * than one per channel.
 */
/**
 * How many channels' guide data to request at once.
 *
 * Jellyfin takes ChannelIds as a comma-separated query parameter, so this is
 * really a limit on URL length. 2000 channel ids is roughly 72KB of query
 * string, well past what most servers accept -- it comes back as a 414 or a
 * connection reset, not as a useful error. A public M3U index makes that the
 * normal case rather than a pathological one.
 */
const GUIDE_BATCH_SIZE = 50;

/**
 * Fills in the "up next" slot for the channels given.
 *
 * Split from getLiveChannels because it is strictly optional: a tuner with no
 * EPG returns nothing here, and the grid still renders usefully from channel
 * names and current-program data alone.
 *
 * Batched rather than one request per channel *or* one request for all of
 * them -- the first is thousands of round trips, the second builds a URL no
 * server will accept. Batches run in parallel and a failed batch costs only
 * its own channels' "next" line.
 */
export async function attachNextPrograms(channels: LiveChannel[]): Promise<LiveChannel[]> {
  if (!isJellyfinConfiguredForLiveTv() || channels.length === 0) return channels;

  const now = new Date();
  const batches: LiveChannel[][] = [];
  for (let i = 0; i < channels.length; i += GUIDE_BATCH_SIZE) {
    batches.push(channels.slice(i, i + GUIDE_BATCH_SIZE));
  }

  const results = await Promise.all(
    batches.map(async (batch) => {
      const params = new URLSearchParams({
        ChannelIds: batch.map((c) => c.id).join(","),
        // From now forward only: a window that starts in the past returns what
        // already aired, and "up next" would show this morning.
        MinStartDate: now.toISOString(),
        MaxStartDate: new Date(now.getTime() + 6 * 60 * 60 * 1000).toISOString(),
        SortBy: "StartDate",
        SortOrder: "Ascending",
        Limit: String(batch.length * 4),
      });
      if (JELLYFIN_USER_ID) params.set("userId", JELLYFIN_USER_ID);
      try {
        const data = await liveTvFetch<{ Items?: (JfProgram & { ChannelId?: string })[] }>(
          `/LiveTv/Programs?${params.toString()}`
        );
        return data?.Items ?? [];
      } catch {
        // One batch failing costs those channels their "next" line, not the
        // whole page.
        return [];
      }
    })
  );

  return mergeNextPrograms(channels, results.flat());
}

/** Raw Jellyfin URL for a channel logo -- only ever reached via the image proxy. */
export function channelImageUpstreamUrl(channelId: string, tag: string): string {
  const params = new URLSearchParams({ tag, api_key: JELLYFIN_API_KEY ?? "" });
  return `${JELLYFIN_URL}/Items/${channelId}/Images/Primary?${params.toString()}`;
}


/**
 * Pairs each channel with the first guide entry that is genuinely *next*.
 *
 * Pure, so it tests without a Jellyfin server.
 *
 * The subtlety is that the guide query legitimately returns the programme
 * already showing as "now" -- it hasn't ended, so it matches a window that
 * starts now. Taking the first entry per channel blindly renders the same
 * title on both lines, which reads as a bug in the guide rather than as an
 * accurate statement about a long programme.
 */
export function mergeNextPrograms(
  channels: LiveChannel[],
  items: (JfProgram & { ChannelId?: string })[]
): LiveChannel[] {
  const nextByChannel = new Map<string, LiveProgram>();
  const nowIdByChannel = new Map(channels.map((c) => [c.id, c.now?.id ?? null]));

  for (const item of items) {
    const chId = item.ChannelId;
    if (!chId || nextByChannel.has(chId)) continue;
    if (!nowIdByChannel.has(chId)) continue;
    if (item.Id && nowIdByChannel.get(chId) === item.Id) continue;
    const prog = toProgram(item);
    if (prog) nextByChannel.set(chId, prog);
  }

  return channels.map((c) => ({ ...c, next: nextByChannel.get(c.id) ?? null }));
}


export type LiveStreamHandle = {
  /** The opened stream's media source id -- NOT the channel id. */
  mediaSourceId: string;
  /** Ties every subsequent request to this one viewing. */
  playSessionId: string;
};

/**
 * Opens a live stream for a channel and returns what the transcode needs to
 * address it.
 *
 * A recorded title has one media source and Jellyfin tolerates being handed
 * the item id in its place. A channel does not: asking for it tells Jellyfin
 * to *tune* -- allocate a tuner, start pulling the broadcast -- and it answers
 * with an id for that live stream, which every later request has to name.
 *
 * POST, with an empty body, deliberately: PlaybackInfo has a GET form that
 * returns media sources without opening anything, which looks like it works
 * right up until the transcode has nothing to read from.
 *
 * Returns null rather than throwing on failure. A channel that won't tune is
 * an ordinary outcome here -- the tuner is busy, the upstream is down, the
 * playlist entry is dead -- and the page says so instead of erroring.
 */
export async function openLiveStream(
  channelId: string,
  /**
   * The id to open this stream under, when the caller already has one.
   *
   * The player generates it, so it can name the same session later to shut it
   * down. Without that, nothing on the client ever knows what to close: the id
   * was minted here, used once, and dropped -- which is why leaving a channel
   * left ffmpeg running until Jellyfin's own inactivity timeout.
   */
  requestedSessionId?: string
): Promise<LiveStreamHandle | null> {
  if (!isJellyfinConfiguredForLiveTv()) return null;

  const playSessionId = requestedSessionId || crypto.randomUUID();
  const params = new URLSearchParams({ PlaySessionId: playSessionId });
  if (JELLYFIN_USER_ID) params.set("UserId", JELLYFIN_USER_ID);

  try {
    const data = await liveTvFetchJson<{
      MediaSources?: { Id?: string; OpenToken?: string }[];
      PlaySessionId?: string;
    }>(`/Items/${encodeURIComponent(channelId)}/PlaybackInfo?${params.toString()}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });

    const mediaSourceId = data?.MediaSources?.[0]?.Id;
    if (!mediaSourceId) return null;
    return { mediaSourceId, playSessionId: data?.PlaySessionId || playSessionId };
  } catch {
    return null;
  }
}


/**
 * Shuts a live stream down: the encode, then the tuner.
 *
 * Both, and in that order, because they are separate allocations and killing
 * only one leaves the other held. Measured on 2026-09-18: two ffmpeg jobs had
 * been encoding for over an hour and 44 minutes with Jellyfin reporting zero
 * sessions playing, because nothing had ever asked them to stop -- the player
 * destroyed its hls.js instance and assumed that was enough. It is not: that
 * ends the *client* fetching, and Jellyfin keeps encoding for whoever might
 * come back.
 *
 * That matters more than the wasted CPU. h264_nvenc has a hard cap on
 * concurrent sessions, so abandoned tunes eat encoder slots until new channels
 * cannot start at all, or quietly fall back to software encoding -- which on
 * this box reaches the viewer as a channel that takes forever to tune and then
 * stutters.
 *
 * Every failure here is swallowed. This runs while a viewer is navigating
 * away; there is nothing useful to tell them, and nothing they could do.
 */
export async function closeLiveStream(
  playSessionId: string,
  mediaSourceId?: string
): Promise<void> {
  if (!isJellyfinConfiguredForLiveTv() || !playSessionId) return;

  try {
    await fetch(
      `${JELLYFIN_URL}/Videos/ActiveEncodings?deviceId=streamy&playSessionId=${encodeURIComponent(playSessionId)}`,
      {
        method: "DELETE",
        headers: { "X-Emby-Token": JELLYFIN_API_KEY! },
        signal: AbortSignal.timeout(LIVE_TV_TIMEOUT_MS),
      }
    );
  } catch {
    // Best effort.
  }

  // Closing the live stream is what actually releases the tuner. A channel
  // whose encode is dead but whose stream is still open still counts against
  // the tuner limit, which on a real HDHomeRun is a very small number.
  if (!mediaSourceId) return;
  try {
    await fetch(
      `${JELLYFIN_URL}/LiveStreams/Close?liveStreamId=${encodeURIComponent(mediaSourceId)}`,
      {
        method: "POST",
        headers: { "X-Emby-Token": JELLYFIN_API_KEY! },
        signal: AbortSignal.timeout(LIVE_TV_TIMEOUT_MS),
      }
    );
  } catch {
    // Best effort.
  }
}

/**
 * One channel by id, with what's on now.
 *
 * `/LiveTv/Channels/{id}` -- not `/Items/{id}`, and not the whole lineup.
 *
 * This used to fetch every channel and pick one out of the array, on the
 * grounds that "Jellyfin's per-item endpoint returns a library item without
 * CurrentProgram". That is true of `/Items/{id}`, the generic endpoint, and it
 * is not true of the Live TV one, which returns the channel *and* its current
 * programme. Measured against the running server on 2026-09-18, opening a
 * single channel page:
 *
 *     whole lineup            0.240s   502,175 bytes
 *     /LiveTv/Channels/{id}   0.098s     3,090 bytes
 *
 * A 160x payload for data that was discarded on the next line. It did not show
 * as a bug because the page worked -- it just pulled half a megabyte across
 * the tailnet from the home server every time somebody opened a channel.
 *
 * `ids=` is not the answer either, in case it looks like it should be: Jellyfin
 * accepts the parameter on this endpoint and ignores it, returning all 1,475
 * channels with a 200. Confirmed live; it fails by working.
 *
 * Falls back to the lineup scan if the direct lookup fails, so a Jellyfin
 * version that behaves differently degrades to the old behaviour rather than
 * to a blank page.
 */
export async function getLiveChannel(channelId: string): Promise<LiveChannel | null> {
  if (!isJellyfinConfiguredForLiveTv()) return null;

  const params = new URLSearchParams({ AddCurrentProgram: "true", EnableImages: "true" });
  if (JELLYFIN_USER_ID) params.set("userId", JELLYFIN_USER_ID);

  try {
    const c = await liveTvFetch<JfChannel>(
      `/LiveTv/Channels/${encodeURIComponent(channelId)}?${params.toString()}`
    );
    if (c?.Id && c?.Name) {
      return {
        id: c.Id,
        name: cleanText(c.Name),
        number: c.ChannelNumber || null,
        logoUrl: logoUrl(c),
        now: toProgram(c.CurrentProgram),
        next: null,
      };
    }
  } catch {
    // fall through to the lineup scan
  }

  const channels = await getLiveChannels();
  return channels.find((c) => c.id === channelId) ?? null;
}

/**
 * Channel categories, inferred from the channel's name.
 *
 * Inferred, because nothing better is available. This tuner is an M3U
 * playlist with no XMLTV source behind it: Jellyfin reports empty `Genres`
 * and `Tags` for every channel, and `CurrentProgram` -- whose IsNews/IsSports
 * /IsKids flags would have answered this properly -- is absent on all 1,477 of
 * them, verified live against the running server. Dispatcharr does hold the
 * playlist's own group names, but only behind its authenticated API, which is
 * a whole second integration for this one label.
 *
 * So this reads the name, which in an IPTV lineup is where the genre actually
 * lives ("3ABN Kids Network", "70s Cinema", "30A Golf Kingdom"). It is a
 * heuristic and will occasionally be wrong; it is offered as a filter someone
 * chooses, never as a fact displayed about a channel.
 */
export const CHANNEL_CATEGORIES = [
  "Sports", "News", "Movies", "Cartoons", "Music", "Faith", "Lifestyle",
  "Broadcast", "Community",
] as const;

export type ChannelCategory = (typeof CHANNEL_CATEGORIES)[number] | "Other";

/**
 * Word-ish patterns per category, tried in order.
 *
 * Bounded on both sides so "Loomered TV" doesn't match on "more", and ordered
 * so the more specific category wins where two could apply: "ABC 25 News" is
 * more usefully News than Broadcast, and a kids' sports channel is more
 * usefully Cartoons than Sports.
 *
 * Measured against this lineup's 1,477 real channel names, this files 36% of
 * them and leaves the rest as "Other". That is the honest ceiling for reading
 * names -- the remainder are regional and niche channels whose names simply
 * carry no genre ("00s Replay", "Burbank Channel") -- and tuning further
 * would just be overfitting to one playlist.
 */
const CATEGORY_PATTERNS: [ChannelCategory, RegExp][] = [
  ["Cartoons", /\b(kids?|cartoons?|toons?|junior|nick\w*|disney|baby|teen)\b/i],
  ["Faith", /\b(faith|church|gospel|bible|christian|catholic|3abn|ewtn|cbn|praise|worship|islam|quran|jewish|llbn|blessing)\b/i],
  ["Sports", /\b(sports?|espn|nfl|nba|mlb|nhl|golf|soccer|football|basketball|baseball|hockey|tennis|boxing|ufc|mma|wrestl\w*|racing|nascar|motogp|cycling|rugby|cricket|fight\w*|outdoors?|fish\w*|hunt\w*)\b/i],
  ["News", /\b(news\w*|cnn|msnbc|cnbc|bbc|weather|headlines?|politics?|c-?span)\b/i],
  ["Movies", /\b(cinema|cine|movies?|film[sz]?|flix|thriller|horror|western|sci-?fi|drama)\b/i],
  ["Music", /\b(music|mtv|vevo|radio|hits|country|rock|jazz|hip-?hop|rap|classical|karaoke|dance|cmt)\b/i],
  ["Lifestyle", /\b(food|cook\w*|travel|home|garden|fashion|beauty|health|fitness|auto|cars?|comedy|game ?show|reality|documentar\w*|history|science|nature|animals?|shop\w*)\b/i],
  ["Broadcast", /\b(cbs|nbc|abc|fox|pbs|telemundo|univision|ion|buzzr|mytv|cozi|metv)\b/i],
  ["Community", /\b(community|public|government|county|municipal|city|town|borough)\b|\bcan tv|\baccess\b/i],
];

/**
 * Best-guess category for a channel name, or "Other".
 *
 * Pure, so it tests without a tuner.
 */
export function classifyChannel(name: string): ChannelCategory {
  // Quality tags are on ~78% of names here ("Darcizzle Offshore (720p)") and
  // carry no genre, but "(4K)" would otherwise be read as a word.
  const cleaned = name.replace(/\((?:\d{3,4}p|4k|hd|sd|fhd|uhd)\)/gi, " ");
  for (const [category, pattern] of CATEGORY_PATTERNS) {
    if (pattern.test(cleaned)) return category;
  }
  return "Other";
}

/**
 * Asks Jellyfin to re-read its tuners now.
 *
 * A channel added in Dispatcharr does not appear in Jellyfin -- and therefore
 * not in Streamy -- until Jellyfin refreshes its guide, which on its own
 * schedule can be hours. Promoting a stream and then seeing nothing change is
 * indistinguishable from the promote having failed, and was reported as
 * exactly that.
 *
 * The task is looked up by name rather than by a hardcoded id: ids are
 * per-install, so one copied from this server would silently do nothing on any
 * other.
 *
 * Best effort. A promote that succeeded and a refresh that did not is still a
 * promote that succeeded, and the caller says "refreshing" either way because
 * Jellyfin will get there on its own schedule regardless.
 */
/**
 * Waits until Jellyfin's lineup has a channel by this name, polling, and
 * returns its Jellyfin id -- or null at the deadline.
 *
 * A channel added to Dispatcharr reaches Jellyfin on the guide refresh
 * refreshGuide starts. The game page used to wait a flat 8 seconds and hope;
 * asking is faster when the refresh is quick and right when it is slow.
 */
export async function waitForLineupChannel(name: string, timeoutMs = 15_000, everyMs = 1_000): Promise<string | null> {
  if (!isJellyfinConfiguredForLiveTv()) return null;
  // Jellyfin collapses doubled spaces in names, so compare loosely.
  const key = (n: string) => n.trim().replace(/\s+/g, " ").toLowerCase();
  const want = key(name);
  const params = new URLSearchParams({ EnableImages: "false", AddCurrentProgram: "false", Limit: String(MAX_CHANNELS) });
  if (JELLYFIN_USER_ID) params.set("userId", JELLYFIN_USER_ID);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const data = await liveTvFetch<{ Items?: { Id?: string; Name?: string }[] }>(`/LiveTv/Channels?${params.toString()}`);
      const hit = (data?.Items ?? []).find((c) => c.Id && c.Name && key(cleanText(c.Name)) === want);
      if (hit?.Id) return hit.Id;
    } catch {
      // Keep asking until the deadline.
    }
    if (Date.now() + everyMs > deadline) return null;
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

/**
 * Has Jellyfin re-read the lineup.
 *
 * `urgent` is for a channel someone is waiting to watch (a game page's found
 * feed). Jellyfin's "Refresh Guide" reads the lineup in its first ~3 s and
 * then spends about 3 minutes on guide data (23:12:30-23:15:34 on
 * 2026-11-09), so a channel added mid-run is not seen until the next run. An
 * urgent refresh stops the running one and starts over, and the new channel
 * is listed within seconds. Otherwise (a removal, the cleanup pass) a running
 * refresh is left to finish and one more runs after it.
 */
export async function refreshGuide(opts: { urgent?: boolean } = {}): Promise<boolean> {
  if (!isJellyfinConfiguredForLiveTv()) return false;
  try {
    const task = await guideTask();
    if (!task?.Id) return false;

    // Jellyfin ignores a start request for a task that is already running, and
    // a refresh already under way read the lineup before this change existed.
    // That is how the second of two back-to-back promotes went missing
    // (2026-10-04: 2245 appeared, 2246 did not, until a refresh by hand).
    if (task.State && task.State !== "Idle") {
      if (opts.urgent && (await restartGuideTask(task.Id))) return true;
      void refreshGuideAfterCurrent(task.Id);
      return true;
    }
    return await startGuideTask(task.Id);
  } catch {
    return false;
  }
}

/** How long a stopped refresh may take to wind down before the restart is given up on. */
const GUIDE_STOP_WAIT_MS = 20_000;
/** One restart at a time: a second urgent add waits, then restarts again so its channel is read too. */
let restartChain: Promise<unknown> = Promise.resolve();

/**
 * Stops the running guide refresh and starts a fresh one. False if it could
 * not be stopped in time; the caller then queues a follow-up instead.
 */
function restartGuideTask(id: string): Promise<boolean> {
  const run = restartChain.then(async () => {
    const current = await guideTask().catch(() => undefined);
    if (current && current.State && current.State !== "Idle") {
      const stopped = await fetch(`${JELLYFIN_URL}/ScheduledTasks/Running/${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: { "X-Emby-Token": JELLYFIN_API_KEY! },
        signal: AbortSignal.timeout(LIVE_TV_TIMEOUT_MS),
      }).catch(() => null);
      if (!stopped?.ok) return false;
      const deadline = Date.now() + GUIDE_STOP_WAIT_MS;
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        const task = await guideTask().catch(() => undefined);
        if (task && (!task.State || task.State === "Idle")) break;
        if (Date.now() > deadline) return false;
      }
    }
    console.log("[live-tv] restarted the guide refresh so a new channel is read now");
    return startGuideTask(id);
  });
  restartChain = run.catch(() => false);
  return run.catch(() => false);
}

type GuideTask = { Id?: string; Name?: string; Key?: string; State?: string };

async function guideTask(): Promise<GuideTask | undefined> {
  const tasks = await liveTvFetch<GuideTask[]>("/ScheduledTasks");
  return (tasks ?? []).find((t) => `${t.Name ?? ""}${t.Key ?? ""}`.toLowerCase().includes("guide"));
}

async function startGuideTask(id: string): Promise<boolean> {
  const res = await fetch(`${JELLYFIN_URL}/ScheduledTasks/Running/${encodeURIComponent(id)}`, {
    method: "POST",
    headers: { "X-Emby-Token": JELLYFIN_API_KEY! },
    signal: AbortSignal.timeout(LIVE_TV_TIMEOUT_MS),
  });
  return res.ok;
}

/**
 * How long to wait for a running guide refresh before starting the follow-up
 * anyway. A run takes about 3 minutes; the old 90 s ended just before one
 * finished, the start landed on a running task and was ignored, and a found
 * Sharks feed never reached Jellyfin (2026-11-09).
 */
const GUIDE_WAIT_MS = 6 * 60_000;
let followUpQueued = false;

/** Waits for the running refresh to finish, then starts one more. At most one queued. */
async function refreshGuideAfterCurrent(id: string): Promise<void> {
  if (followUpQueued) return;
  followUpQueued = true;
  try {
    const deadline = Date.now() + GUIDE_WAIT_MS;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      const task = await guideTask().catch(() => undefined);
      if (!task || task.State === "Idle") break;
    }
    await startGuideTask(id);
  } catch (err) {
    console.error("[live-tv] follow-up guide refresh failed:", err);
  } finally {
    followUpQueued = false;
  }
}

/** When each live session was last pinged, so a ping goes out at most every PING_EVERY_MS. */
const lastPing = new Map<string, number>();
const PING_EVERY_MS = 10_000;

/**
 * Tells Jellyfin a live transcode is still being watched.
 *
 * Jellyfin kills a transcode its kill timer thinks is abandoned, and on
 * 2026-10-16 it killed one a minute in while the player was fetching a
 * segment every second: the job ran with no PlaySessionId (the live route's
 * session id never reached Jellyfin, since fixed in streamProxy.ts), and
 * segment requests alone did not keep it alive. Called on every live HLS
 * request; pings at most every ten seconds per session, well inside the
 * one-minute timeout. Best effort -- a missed ping costs nothing by itself.
 */
export function keepLiveSessionAlive(playSessionId: string | null | undefined): void {
  if (!playSessionId || !isJellyfinConfiguredForLiveTv()) return;
  const now = Date.now();
  if (now - (lastPing.get(playSessionId) ?? 0) < PING_EVERY_MS) return;
  lastPing.set(playSessionId, now);
  if (lastPing.size > 500) {
    for (const [id, at] of lastPing) if (now - at > 10 * 60_000) lastPing.delete(id);
  }
  void fetch(`${JELLYFIN_URL}/Sessions/Playing/Ping?playSessionId=${encodeURIComponent(playSessionId)}`, {
    method: "POST",
    headers: { "X-Emby-Token": JELLYFIN_API_KEY! },
    signal: AbortSignal.timeout(LIVE_TV_TIMEOUT_MS),
  }).catch(() => {});
}

/** The longest a warm-up waits for Jellyfin's first live playlist: the probe (3 s wait + ~10 s) plus three segments. */
const WARM_TIMEOUT_MS = 40_000;

/**
 * Tunes a channel once, from here, and lets go.
 *
 * Jellyfin probes a live channel the first time it is opened -- a fixed 3 s
 * wait and a ~10 s ffprobe pull -- and only then: every later open reads a
 * cache in a millisecond (log of 2026-10-25: 14 opens, 2 probes, both of
 * just-added channels). So the one viewer who pays the probe is the first
 * to tune a channel the game page just added, inside their own tune. On
 * 2026-10-25 that probe's disconnect also knocked Dispatcharr's channel
 * over for a minute ("Channel is stopping"), and the page fell back to a
 * guess. Paying it here, while the page is still holding, leaves the viewer
 * a tune that starts in a couple of seconds. Mirrors a real tune (master,
 * then the live playlist) so what gets cached is what a tune needs; the
 * encode is closed straight after. Never throws.
 */
export async function warmLiveChannel(channelId: string): Promise<boolean> {
  if (!isJellyfinConfiguredForLiveTv()) return false;
  const handle = await openLiveStream(channelId);
  if (!handle) return false;
  const headers = { "X-Emby-Token": JELLYFIN_API_KEY! };
  let ok = false;
  try {
    const masterUrl = jellyfinHlsMasterUrl(channelId, handle.playSessionId, handle.mediaSourceId, undefined, true);
    const master = await fetch(masterUrl, { cache: "no-store", headers, signal: AbortSignal.timeout(LIVE_TV_TIMEOUT_MS) });
    if (!master.ok) return false;
    const variant = (await master.text())
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith("#"));
    if (!variant) return false;
    const live = await fetch(new URL(variant, masterUrl), { cache: "no-store", headers, signal: AbortSignal.timeout(WARM_TIMEOUT_MS) });
    await live.text().catch(() => "");
    ok = live.ok;
  } catch (err) {
    console.error(`[live-tv] warm-up of channel ${channelId} failed:`, err);
  } finally {
    await closeLiveStream(handle.playSessionId, handle.mediaSourceId);
  }
  return ok;
}

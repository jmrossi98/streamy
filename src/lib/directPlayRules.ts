/**
 * Whether a browser can direct-play a file's *container*, as opposed to its
 * codecs (those are needsForcedTranscode's AUDIO/VIDEO_CODECS_NEEDING_TRANSCODE).
 *
 * Only Chromium (Chrome, Edge, Opera, Brave) demuxes Matroska. Safari, every
 * iOS browser (all WebKit) and Firefox do not -- and Safari does not say so:
 * on 2026-10-15 a Mac on Safari 26 opened an H.264/AAC .mkv (Real Housewives
 * of Salt Lake City S07E05), raised no error, and just downloaded the file --
 * 1.3 GB per attempt -- with nothing on screen. With no error event the
 * direct-play -> transcode fallback in usePlayerEngine never fired, so the
 * same viewer who had played HEVC titles the day before (forced straight to
 * the transcode by codec) could not play this one at all. For such a file the
 * transcode is a remux -- the video is copied, not re-encoded -- so going
 * there directly costs Jellyfin next to nothing.
 *
 * Safari (and every iOS browser) gets no direct play at all since 2026-12-08:
 * Ale's Safari froze for about half a second, four to seven times every ten
 * minutes, through every directly played MP4 of Drag Race season 8 (118
 * freezes on Dec 7), while everything she watched through the HLS remux -- her
 * MKVs -- played clean. Moving those files' index to the front did not help.
 * For an H.264/AAC MP4 the HLS path is a remux too.
 *
 * Pure: the User-Agent is read by the caller.
 */

/** Containers every browser this site supports direct-plays. */
const UNIVERSAL_CONTAINERS = new Set(["mp4", "m4v", "mov"]);
/** What Chromium adds on top. */
const CHROMIUM_CONTAINERS = new Set(["mkv", "matroska", "webm"]);

/** iPhone/iPad/iPod: every browser there is WebKit, whatever it calls itself. */
function isIos(ua: string): boolean {
  return /\b(iPhone|iPad|iPod)\b/.test(ua);
}

/** Desktop or Android Chromium. Not iOS "Chrome" (CriOS), which is WebKit. */
export function isChromium(ua: string): boolean {
  return !isIos(ua) && /\b(Chrome|Chromium|Edg|OPR)\//.test(ua);
}

/** Safari on a Mac, or any browser on iOS (all WebKit). */
export function isSafariOrIos(ua: string): boolean {
  if (isIos(ua)) return true;
  return /\bVersion\/[\d.]+.*\bSafari\//.test(ua) && !isChromium(ua) && !/\b(Firefox|FxiOS)\//.test(ua);
}

/**
 * True when this browser should skip direct play of a file in this container
 * and go straight to the transcode. A missing User-Agent or container keeps
 * the old behaviour (try direct play) rather than guessing.
 *
 * `container` is Jellyfin's, which can be a comma list ("mov,mp4,m4a").
 */
export function containerBlocksDirectPlay(
  container: string | null | undefined,
  userAgent: string | null | undefined
): boolean {
  if (!userAgent) return false;
  // Every file, whatever the container: see the module comment (2026-12-08).
  if (isSafariOrIos(userAgent)) return true;
  if (!container) return false;
  const names = container.toLowerCase().split(",").map((c) => c.trim()).filter(Boolean);
  if (names.length === 0) return false;
  const playable = (c: string) =>
    UNIVERSAL_CONTAINERS.has(c) || (isChromium(userAgent) && CHROMIUM_CONTAINERS.has(c));
  return !names.some(playable);
}

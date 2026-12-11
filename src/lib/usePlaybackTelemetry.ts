"use client";

import { useCallback, useEffect, useRef, type RefObject } from "react";
import { SWITCHED_BEFORE_PICTURE, type PlaybackKind } from "./viewerActivityRules";
import { flushPresenceSoon, queuePlaybackEvent, setPlayingNow, takePreempted, updatePlayingState } from "./presenceClient";

/** How a player names what it plays in its events: "Live: ESPN", "Frieren S1E29". */
export function playbackMedia(kind: PlaybackKind, title: string): string {
  return `${kind === "live" ? "Live: " : ""}${title}`;
}

/** How often the frame counters are reported while playing. */
const FRAME_SAMPLE_MS = 5 * 60_000;

/**
 * Reports how a player is doing to the admin Viewers panel: when it started,
 * how long until the first picture, every stall and how long it lasted, any
 * error the viewer was shown, and when it stopped.
 *
 * Reads the video element's own events, so it works the same for every
 * player and delivery path (hls.js, Safari's native HLS, direct play).
 * `attempt` changes on each fresh tune of the same thing (LivePlayer's
 * retries), so every attempt is its own start.
 *
 * A start is counted from the first `play`, not from mounting: a movie page
 * on a phone waits for a tap, and browsing past it is not a failed start.
 * Live counts from mounting (`startOnMount`), because tuning is the wait.
 */
export function usePlaybackTelemetry(
  videoRef: RefObject<HTMLVideoElement | null>,
  opts: { kind: PlaybackKind; title: string; error: string | null; attempt?: number; active?: boolean; startOnMount?: boolean }
) {
  const { kind, title, error, attempt = 0, active = true, startOnMount = false } = opts;
  const media = playbackMedia(kind, title);
  const mediaRef = useRef(media);
  useEffect(() => {
    mediaRef.current = media;
  }, [media]);

  useEffect(() => {
    const v = videoRef.current;
    if (!v || !active) return;
    let startedAt = 0;
    let played = false;
    let stallAt: number | null = null;
    let stallFrom = 0;
    // The browser's own count of frames it decoded and of those it skipped
    // because it could not show them in time: choppy picture that never
    // stops to buffer, so no stall says so. Ale, 2026-12-11: "her streams
    // have still been choppy" with not one stall on record. Reported as
    // deltas; a new source starts the counters over, which a negative delta
    // shows.
    let seenDropped = 0;
    let seenTotal = 0;
    const reportFrames = () => {
      const q = typeof v.getVideoPlaybackQuality === "function" ? v.getVideoPlaybackQuality() : null;
      if (!q || !played) return;
      const dropped = q.droppedVideoFrames - seenDropped;
      const total = q.totalVideoFrames - seenTotal;
      if (dropped < 0 || total < 0) {
        seenDropped = q.droppedVideoFrames;
        seenTotal = q.totalVideoFrames;
        return;
      }
      if (total < 30) return;
      seenDropped = q.droppedVideoFrames;
      seenTotal = q.totalVideoFrames;
      queuePlaybackEvent("frames", media, `${dropped}/${total}`, dropped);
    };
    const frameTimer = setInterval(reportFrames, FRAME_SAMPLE_MS);
    const begin = () => {
      if (startedAt) return;
      startedAt = Date.now();
      setPlayingNow({ kind, title, state: "tuning", error: null, since: startedAt });
      queuePlaybackEvent("start", media);
    };
    if (startOnMount) begin();

    const onPlay = () => begin();
    const onPlaying = () => {
      begin();
      const now = Date.now();
      if (!played) {
        played = true;
        queuePlaybackEvent("playing", media, null, now - startedAt);
      } else if (stallAt != null) {
        queuePlaybackEvent("stall", media, null, now - stallAt);
      }
      stallAt = null;
      updatePlayingState("playing");
    };
    const onWaiting = () => {
      // A seek's wait is the seek, not a stall: LivePlayer jumps to the live
      // edge right after starting, and counting that read every healthy tune
      // as buffering (2026-10-18).
      if (!played || stallAt != null || v.seeking) return;
      stallAt = Date.now();
      stallFrom = v.currentTime;
      updatePlayingState("buffering");
    };
    // Chrome doesn't always fire `playing` after a wait resolves; the
    // playhead moving again is the surer sign.
    const onTimeUpdate = () => {
      if (stallAt != null && !v.paused && v.currentTime > stallFrom + 0.5) onPlaying();
    };
    const onPause = () => {
      if (played && !v.ended) updatePlayingState("paused");
    };
    const onError = () => {
      const msg = v.error ? `media error ${v.error.code}${v.error.message ? `: ${v.error.message}` : ""}` : "media error";
      queuePlaybackEvent("error", media, msg);
    };
    v.addEventListener("play", onPlay);
    v.addEventListener("playing", onPlaying);
    v.addEventListener("waiting", onWaiting);
    v.addEventListener("timeupdate", onTimeUpdate);
    v.addEventListener("pause", onPause);
    v.addEventListener("error", onError);
    return () => {
      v.removeEventListener("play", onPlay);
      v.removeEventListener("playing", onPlaying);
      v.removeEventListener("waiting", onWaiting);
      v.removeEventListener("timeupdate", onTimeUpdate);
      v.removeEventListener("pause", onPause);
      v.removeEventListener("error", onError);
      clearInterval(frameTimer);
      if (!startedAt) return;
      reportFrames();
      if (stallAt != null) queuePlaybackEvent("stall", media, "still stalled when stopped", Date.now() - stallAt);
      // Moved on by the page (notePreempted) is a switch; any other stop
      // before the picture may be a channel that wouldn't start. The note is
      // used up either way, so it can't mislabel a later stop.
      const switched = takePreempted(media);
      const detail = played ? null : switched ? SWITCHED_BEFORE_PICTURE : "stopped before the picture started";
      queuePlaybackEvent("stop", media, detail, Date.now() - startedAt);
      setPlayingNow(null);
      // Tell the server now, not at the next 20s beat: a tab that navigated
      // away or closed should stop showing as "playing" right away, which is
      // what left several dead "playing" sessions on the Viewers panel.
      flushPresenceSoon();
    };
    // media is derived from kind and title.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoRef, kind, title, attempt, active, startOnMount]);

  // The error the viewer actually sees, as the player words it.
  useEffect(() => {
    if (!active || !error) return;
    queuePlaybackEvent("error", mediaRef.current, error);
    updatePlayingState("error", error);
  }, [error, active]);

  /** For a player that re-tunes itself: say so, with why. */
  const reportRetry = useCallback((why: string) => queuePlaybackEvent("retry", mediaRef.current, why), []);
  return { reportRetry };
}

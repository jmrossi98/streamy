/**
 * Counts every media response Streamy's proxy streams -- direct play and HLS
 * segments -- and whether the browser took it to the end or abandoned it.
 *
 * 2026-12-08: Ale's Safari paused through every episode of Drag Race season
 * 8 for two days while her playback events showed nothing: no stall, no
 * error. The trouble was in the requests -- 450-2,500 abandoned per episode
 * (MP4s with their index at the end), visible only in Caddy's log on
 * Lightsail. Counted here, per minute, viewer and title, they reach the
 * stream reports (streamReportRules.ts) beside the player's own account.
 *
 * Kept in memory here -- this module stays free of the database, like the
 * proxy that calls it -- and written out once a minute by
 * streamRequestSamples.ts from the presence heartbeat. A restart costs at
 * most the last minute's counts. Never throws into a stream.
 */
import type { MeterTag } from "./streamMeter";

export type StreamRequestCounts = { at: number; userName: string; kind: string; ref: string; requests: number; cancelled: number };

const pending = new Map<string, StreamRequestCounts>();

function count(tag: MeterTag, cancelled: boolean, now = Date.now()): void {
  const at = Math.floor(now / 60_000) * 60_000;
  const key = `${at}\u0000${tag.user}\u0000${tag.kind}\u0000${tag.ref}`;
  const c = pending.get(key) ?? { at, userName: tag.user, kind: tag.kind, ref: tag.ref, requests: 0, cancelled: 0 };
  c.requests++;
  if (cancelled) c.cancelled++;
  pending.set(key, c);
}

/** Everything counted since the last call, emptied; streamRequestSamples.ts writes it out. */
export function takeStreamRequestCounts(): StreamRequestCounts[] {
  const rows = [...pending.values()];
  pending.clear();
  return rows;
}

/**
 * Passes a response body through unchanged, counting it as finished when it
 * ends and as abandoned when the browser cancels it first.
 */
export function trackStreamRequest<T extends ReadableStream<Uint8Array> | null>(body: T, tag: MeterTag | null | undefined): T {
  if (!body || !tag) return body;
  let settled = false;
  const settle = (cancelled: boolean) => {
    if (settled) return;
    settled = true;
    try {
      count(tag, cancelled);
    } catch {
      // Counting must never break a stream.
    }
  };
  // `cancel` is in the Streams spec and in Node 22 (checked on the server),
  // but not yet in TypeScript's Transformer type.
  const transformer: Transformer<Uint8Array, Uint8Array> & { cancel: (reason: unknown) => void } = {
    transform(chunk, controller) {
      controller.enqueue(chunk);
    },
    flush() {
      settle(false);
    },
    cancel() {
      settle(true);
    },
  };
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(transformer)) as T;
}

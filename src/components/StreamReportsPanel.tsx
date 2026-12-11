"use client";

import { useEffect, useState } from "react";
import { Badge, Button, SegmentedControl, type BadgeTone } from "@/components/ui";
import type { Ending, Grade, PlaybackMark, PlaybackReport } from "@/lib/streamReportRules";
import type { StreamReportsView } from "@/lib/streamReports";

const POLL_MS = 60_000;

/**
 * How every playback went: one card each, the player's side (first picture,
 * stalls, errors, re-tunes, how it ended) beside the feed's (which line, how
 * fast Dispatcharr pulled it, reconnects, bitrate), worst problems first.
 * Live TV by default -- Jake, 2026-12-01: "my main concern is that users are
 * able to stream live tv with the best performance possible."
 */
export function StreamReportsPanel() {
  const [days, setDays] = useState<"1" | "7">("1");
  const [scope, setScope] = useState<"live" | "all">("live");
  // Kept with the question it answers, so switching the window shows "Loading…" rather than the old answer.
  const query = `${days}:${scope}`;
  const [loaded, setLoaded] = useState<{ query: string; view: StreamReportsView } | null>(null);
  const data = loaded?.query === query ? loaded.view : null;
  const [failed, setFailed] = useState(false);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [limit, setLimit] = useState(25);

  useEffect(() => {
    let live = true;
    const load = () =>
      fetch(`/api/admin/stream-reports?days=${days}&live=${scope === "live" ? 1 : 0}`, { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : Promise.reject()))
        .then((d: StreamReportsView) => {
          if (!live) return;
          setLoaded({ query: `${days}:${scope}`, view: d });
          setFailed(false);
        })
        .catch(() => live && setFailed(true));
    void load();
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, POLL_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [days, scope]);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap gap-3">
        <SegmentedControl
          label="What to show"
          value={scope}
          onChange={setScope}
          options={[
            { value: "live", label: "Live TV" },
            { value: "all", label: "Everything" },
          ]}
          className="w-full sm:w-64"
        />
        <SegmentedControl
          label="How far back"
          value={days}
          onChange={setDays}
          options={[
            { value: "1", label: "Last 24 h" },
            { value: "7", label: "7 days" },
          ]}
          className="w-full sm:w-64"
        />
      </div>

      {!data ? (
        <p className="text-sm text-white/50">{failed ? "Couldn’t load the stream reports." : "Loading…"}</p>
      ) : (
        <>
          <Summary data={data} />
          {scope === "live" && (
            <p className="text-xs text-white/45">
              Each Live TV card has a <span className="text-white/70">Provider</span> row: the IPTV line that carried the
              feed, whether Dispatcharr pulled it as fast as live (1.00x), reconnects to the provider, and the bitrate,
              sampled every 30 s while someone watches in a Streamy tab
              {data.feedSince ? `, since ${day(data.feedSince)}` : ". Nothing recorded yet: it starts with the next Live TV stream"}
              . The bar: <span className="text-emerald-300">green</span> playing, <span className="text-red-300">red</span> a stall,{" "}
              <span className="text-fuchsia-300">purple</span> an error, <span className="text-amber-200">amber</span> a re-tune, amber underline the provider
              falling behind or reconnecting.
            </p>
          )}
          {data.reports.length === 0 ? (
            <p className="text-sm text-white/40">Nothing played {scope === "live" ? "on Live TV " : ""}in this window.</p>
          ) : (
            <ul className="space-y-3">
              {data.reports.slice(0, limit).map((r) => (
                <ReportCard key={r.key} r={r} feedSince={data.feedSince} open={openKey === r.key} onToggle={() => setOpenKey(openKey === r.key ? null : r.key)} />
              ))}
            </ul>
          )}
          {data.reports.length > limit && (
            <Button size="sm" variant="ghost" onClick={() => setLimit(limit + 25)}>
              Show more ({data.reports.length - limit} left)
            </Button>
          )}
        </>
      )}
    </div>
  );
}

function Summary({ data }: { data: StreamReportsView }) {
  const s = data.summary;
  const tiles: { label: string; value: string; sub?: string; tone?: "bad" | "warn" }[] = [
    { label: "Streams", value: String(s.playbacks), sub: `${dur(s.watchedMs)} watched` },
    {
      label: "Smooth",
      value: s.playbacks ? `${Math.round((s.byGrade.smooth / s.playbacks) * 100)}%` : "–",
      sub: `${s.byGrade.minor} minor · ${s.byGrade.rough} rough · ${s.byGrade.failed} failed`,
      tone: s.byGrade.failed > 0 || s.byGrade.rough > 0 ? "warn" : undefined,
    },
    {
      label: "Stalls",
      value: String(s.stallCount),
      sub: s.stallCount ? `${secs(s.stallMs)} · ${s.rebufferPct.toFixed(2)}% of the time` : "none",
      tone: s.rebufferPct >= 1 ? "warn" : undefined,
    },
    {
      label: "Stoppages",
      value: String(s.failed + s.gaveUp),
      sub: `${s.failed} never played or errored · ${s.gaveUp} ended after a stall`,
      tone: s.failed + s.gaveUp > 0 ? "bad" : undefined,
    },
    { label: "Median start", value: s.medianFirstPictureMs != null ? secs(s.medianFirstPictureMs) : "–", sub: "to the first picture" },
  ];
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
      {tiles.map((t) => (
        <div key={t.label} className="rounded-lg border border-white/10 bg-white/[0.03] p-3">
          <p className="text-xs text-white/45">{t.label}</p>
          <p className={`text-xl font-semibold ${t.tone === "bad" ? "text-red-300" : t.tone === "warn" ? "text-amber-300" : "text-white"}`}>{t.value}</p>
          {t.sub && <p className="mt-0.5 text-xs text-white/45">{t.sub}</p>}
        </div>
      ))}
    </div>
  );
}

const GRADE_TONE: Record<Grade, BadgeTone> = { smooth: "success", minor: "info", rough: "warning", failed: "danger" };
const GRADE_TEXT: Record<Grade, string> = { smooth: "Smooth", minor: "Minor issues", rough: "Rough", failed: "Failed" };
const ENDING_TEXT: Record<Ending, string> = {
  viewer: "stopped by the viewer",
  switched: "switched to something else",
  closed: "tab closed or went to sleep",
  error: "ended on an error",
  "never-started": "never showed a picture",
  playing: "still playing",
};

function ReportCard({ r, feedSince, open, onToggle }: { r: PlaybackReport; feedSince: number | null; open: boolean; onToggle: () => void }) {
  const title = r.channel ?? r.media;
  return (
    <li className={`rounded-lg border p-3 text-sm ${r.grade === "failed" ? "border-red-400/40 bg-red-500/[0.06]" : r.grade === "rough" ? "border-amber-400/30 bg-amber-500/[0.04]" : "border-white/10 bg-white/[0.03]"}`}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Badge tone={GRADE_TONE[r.grade]}>{GRADE_TEXT[r.grade]}</Badge>
        <span className="font-semibold text-white">{title}</span>
        <span className="text-white/60">{r.userName}</span>
        <span className="text-white/40">{r.device}</span>
        <span className="ml-auto tabular-nums text-xs text-white/50">
          {r.startKnown ? time(r.startedAt) : `before ${time(r.startedAt)}`}–{r.ending === "playing" ? "now" : time(r.endedAt)} · {dur(r.endedAt - r.startedAt)}
        </span>
      </div>

      {r.problems.length > 0 && (
        <ul className="mt-2 space-y-0.5">
          {r.problems.map((p, i) => (
            <li key={i} className={i === 0 && (r.grade === "failed" || r.grade === "rough") ? "text-amber-200" : "text-white/70"}>
              {p}
            </li>
          ))}
        </ul>
      )}

      <p className="mt-2 text-xs text-white/50">
        {r.firstPictureMs != null ? `First picture in ${secs(r.firstPictureMs)}` : r.pictureAt ? "Playing when the window began" : "No picture"}
        {r.watchedMs > 0 && ` · watched ${dur(r.watchedMs)}`}
        {r.blips > 0 && ` · ${r.blips} short freeze${r.blips === 1 ? "" : "s"} (<1 s)`}
        {r.frames && ` · ${((r.frames.dropped / r.frames.total) * 100).toFixed(1)}% frames dropped`}
        {r.requests && (
          <span title="Media requests Streamy's server streamed for this, and how many the browser abandoned before the end. Safari abandons many even when playback is fine.">
            {` · ${r.requests.total.toLocaleString()} request${r.requests.total === 1 ? "" : "s"}, ${r.requests.cancelled.toLocaleString()} abandoned`}
          </span>
        )}
        {` · ${ENDING_TEXT[r.ending]}`}
      </p>
      {r.live && <ProviderRow r={r} feedSince={feedSince} />}

      <Timeline r={r} />

      <button type="button" onClick={onToggle} className="mt-2 text-xs text-white/45 hover:text-white">
        {open ? "Hide details" : "Details"}
      </button>
      {open && <Details r={r} />}
    </li>
  );
}

/**
 * The provider's side of a live playback, as Dispatcharr saw it while it
 * played: its own labelled row, so it reads as a second opinion beside the
 * player's line above it rather than a footnote.
 */
function ProviderRow({ r, feedSince }: { r: PlaybackReport; feedSince: number | null }) {
  const f = r.feed;
  const why = !feedSince
    ? "not recorded yet: provider recording starts with the next Live TV stream"
    : r.endedAt < feedSince
      ? `not recorded: this stream was before provider recording began (${day(feedSince)})`
      : "no samples: watched where Streamy can't sample it (a Jellyfin app, or a tab in the background)";
  return (
    <div className="mt-1.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 rounded bg-white/[0.04] px-2 py-1 text-xs">
      <span className="font-semibold text-white/70">Provider</span>
      {f ? (
        <>
          <span className="text-white/80">{f.lines.join(" → ") || "line unknown"}</span>
          {f.minSpeed != null && (
            <span className={f.slowSamples > 0 ? "text-amber-300" : "text-white/55"} title="How fast Dispatcharr pulled the feed: 1.00x keeps up with live">
              {f.slowSamples > 0 ? `fell behind live (down to ${f.minSpeed.toFixed(2)}x)` : `kept up with live (≥ ${f.minSpeed.toFixed(2)}x)`}
            </span>
          )}
          <span className={f.reconnects > 0 ? "text-amber-300" : "text-white/55"}>
            {f.reconnects} reconnect{f.reconnects === 1 ? "" : "s"}
          </span>
          {f.avgKbps != null && (
            <span className="text-white/55">
              {(f.avgKbps / 1000).toFixed(1)} Mbps avg{f.minKbps != null && f.minKbps < f.avgKbps * 0.5 ? `, dipped to ${(f.minKbps / 1000).toFixed(1)}` : ""}
            </span>
          )}
          {f.notActive > 0 && <span className="text-amber-300">{f.notActive} sample{f.notActive === 1 ? "" : "s"} not streaming</span>}
          <span className="text-white/30">{f.samples} samples</span>
        </>
      ) : (
        <span className="text-white/40">{why}</span>
      )}
    </div>
  );
}

/** The playback as a bar: picture from first frame to the end, stalls in red, errors, re-tunes and feed trouble marked. */
function Timeline({ r }: { r: PlaybackReport }) {
  const span = Math.max(1, r.endedAt - r.startedAt);
  const x = (at: number) => `${Math.min(100, Math.max(0, ((at - r.startedAt) / span) * 100))}%`;
  const w = (ms: number | null) => `max(3px, ${Math.min(100, ((ms ?? 0) / span) * 100)}%)`;
  const marks: PlaybackMark[] = [...r.errors, ...r.retries, ...r.feedMarks];
  return (
    <div className="relative mt-2 h-3 w-full overflow-hidden rounded bg-white/5" aria-hidden>
      {r.pictureAt != null && (
        <div className="absolute inset-y-0 rounded bg-emerald-500/35" style={{ left: x(r.pictureAt), right: 0 }} />
      )}
      {r.stalls.map((s, i) => (
        <div key={`s${i}`} className="absolute inset-y-0 bg-red-500" style={{ left: x(s.at), width: w(s.ms) }} title={`stall ${secs(s.ms ?? 0)}`} />
      ))}
      {marks.map((m, i) => (
        <div
          key={`m${i}`}
          className={`absolute ${m.kind.startsWith("feed") ? "bottom-0 h-1 bg-amber-400" : m.kind === "error" ? "inset-y-0 bg-fuchsia-500" : "inset-y-0 bg-amber-300"}`}
          style={{ left: x(m.at), width: "3px" }}
          title={m.detail ?? m.kind}
        />
      ))}
    </div>
  );
}

function Details({ r }: { r: PlaybackReport }) {
  const rows: { at: number; text: string }[] = [
    ...(r.startKnown ? [{ at: r.startedAt, text: "Started" }] : []),
    ...(r.pictureAt != null && r.firstPictureMs != null ? [{ at: r.pictureAt, text: `First picture (${secs(r.firstPictureMs)})` }] : []),
    ...r.stalls.map((s) => ({ at: s.at, text: `Stalled ${secs(s.ms ?? 0)}${s.detail ? ` – ${s.detail}` : ""}` })),
    ...r.errors.map((e) => ({ at: e.at, text: `Error${e.detail ? `: ${e.detail}` : ""}` })),
    ...r.retries.map((e) => ({ at: e.at, text: `Re-tuned${e.detail ? `: ${e.detail}` : ""}` })),
    ...r.feedMarks.map((m) => ({ at: m.at, text: `Feed: ${m.detail ?? m.kind}` })),
    { at: r.endedAt, text: r.ending === "playing" ? "Still playing" : `Ended – ${ENDING_TEXT[r.ending]}` },
  ].sort((a, b) => a.at - b.at);
  return (
    <ul className="mt-2 space-y-0.5 border-t border-white/5 pt-2 text-xs text-white/60">
      {rows.map((row, i) => (
        <li key={i} className="flex gap-3">
          <span className="w-20 shrink-0 tabular-nums text-white/40">{time(row.at, true)}</span>
          <span>{row.text}</span>
        </li>
      ))}
    </ul>
  );
}

function day(at: number): string {
  return new Date(at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function time(at: number, seconds = false): string {
  return new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}) });
}

function secs(ms: number): string {
  return ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`;
}

function dur(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 1) return `${Math.max(1, Math.round(ms / 1000))} s`;
  if (m < 60) return `${m} m`;
  return `${Math.floor(m / 60)} h ${m % 60} m`;
}

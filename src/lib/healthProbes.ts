/**
 * Scheduled probes for failures the admin panel structurally cannot show.
 *
 * The panel already reads every integration, but only while someone has it
 * open, and only as "does this answer". See healthProbeRules.ts for why
 * freshness, stuck imports and search yield are the three things worth a
 * timer instead.
 *
 * Shaped after playbackCheck.ts deliberately: one row per run, a `notified`
 * flag so an alert that failed to send is visible rather than assumed, and a
 * panel that reads the history. Matching it means the panel and the email
 * come for free instead of being reinvented.
 */
import { prisma } from "./db";
import { isNotifyConfigured, notify } from "./notify";
import { servicesVerdict } from "./serviceWatchRules";
import {
  FRESHNESS_LIMITS_MINUTES,
  freshnessVerdict,
  quarantineVerdict,
  stuckJobVerdict,
  regrabVerdict,
  countGrabEvents,
  exitNodeVerdict,
  gpuDriverVerdict,
  type BoxVitalsDriverReport,
  downloadClientsVerdicts,
  type DownloadClientsReport,
  liveChannelsVerdict,
  providerReachabilityVerdict,
  type LiveChannelsReport,
  type VpnFailoverReport,
  pickAutomaticIndexers,
  type ExitNodeReport,
  searchVerdict,
  stuckImportVerdict,
  summarise,
  type ProbeResult,
} from "./healthProbeRules";

const TIMEOUT_MS = 12_000;

/**
 * Searching gets its own, much longer budget.
 *
 * Everything else here reads a small JSON file or a local API and is done in
 * milliseconds, so 12s is generous. A search is a different kind of operation:
 * Prowlarr fans the query out to every enabled indexer and waits for the
 * slowest. Measured 2026-09-26 against the live stack, with eight indexers
 * enabled: 19s and 22s for two titles, returning 344 and 295 releases.
 *
 * So the 12s budget meant this probe could never pass. It failed on every run
 * with "did not complete" while search was in fact working perfectly -- and
 * because a failing probe triggers remediation, every run also restarted
 * FlareSolverr and then Prowlarr. Healthy containers were being restarted four
 * times a day because the timeout was shorter than the operation.
 *
 * 60s is roughly three times the measured worst case and still well inside the
 * workflow's 150s curl budget.
 */
const SEARCH_TIMEOUT_MS = 60_000;

/**
 * Titles every indexer carries, so a zero-result search means search is
 * broken rather than the title being obscure. Picked at random per run: a
 * fixed title would eventually be cached or specially handled somewhere and
 * stop proving anything.
 */
const SEARCH_PROBE_TITLES = [
  "The Matrix",
  "Jurassic Park",
  "The Godfather",
  "Breaking Bad",
  "The Office",
  "Inception",
  "Forrest Gump",
  "The Simpsons",
];

async function getJson<T>(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs: number = TIMEOUT_MS
): Promise<T | null> {
  try {
    const res = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

/** Minutes since an ISO timestamp, tolerating both "Z" and "+00" suffixes. */
export function ageMinutes(iso: string | undefined | null, now = Date.now()): number | null {
  if (!iso) return null;
  // "+00" alone is not valid ISO 8601 for Date.parse in every runtime; the
  // publishers emit both that and "Z", so normalise before parsing rather
  // than have half the artifacts read as unparseable.
  const normalised = /[+-]\d{2}$/.test(iso) ? `${iso}:00` : iso;
  const t = Date.parse(normalised);
  if (Number.isNaN(t)) return null;
  return (now - t) / 60_000;
}

async function probeFreshness(): Promise<ProbeResult[]> {
  const base = process.env.FLASH_LIBRARY_URL?.replace(/\/$/, "");
  if (!base) {
    return Object.keys(FRESHNESS_LIMITS_MINUTES).map((a) => ({
      id: `freshness.${a}`,
      name: `${a} is current`,
      status: "skip" as const,
      detail: "FLASH_LIBRARY_URL not set",
    }));
  }
  return Promise.all(
    Object.keys(FRESHNESS_LIMITS_MINUTES).map(async (artifact) => {
      const body = await getJson<{ generatedAt?: string }>(`${base}/status/${artifact}`);
      return freshnessVerdict(artifact, ageMinutes(body?.generatedAt));
    })
  );
}

/**
 * Batch jobs the watchdog had to kill, and ROMs it has given up on.
 *
 * Both read the snapshots mediabox publishes rather than reaching into the box:
 * the probe runner has no shell there, and a published file is also what makes
 * "the job that watches jobs has itself stopped" detectable, via freshness.
 */
async function probeBatchJobs(): Promise<ProbeResult[]> {
  const base = process.env.FLASH_LIBRARY_URL?.replace(/\/$/, "");
  if (!base) {
    return [
      stuckJobVerdict(null),
      quarantineVerdict(null),
    ].map((r) => ({ ...r, status: "skip" as const, detail: "FLASH_LIBRARY_URL not set" }));
  }
  const [watchdog, rom] = await Promise.all([
    getJson<{ kills?: unknown[] }>(`${base}/status/job-watchdog.json`),
    getJson<{ quarantined?: unknown[] }>(`${base}/status/rom-compress.json`),
  ]);
  return [
    stuckJobVerdict((watchdog?.kills as Parameters<typeof stuckJobVerdict>[0]) ?? null),
    quarantineVerdict((rom?.quarantined as Parameters<typeof quarantineVerdict>[0]) ?? null),
  ];
}

/** The exit nodes, as mediabox's own end-to-end check last found them. */
async function probeExitNodes(): Promise<ProbeResult> {
  const base = process.env.FLASH_LIBRARY_URL?.replace(/\/$/, "");
  if (!base) return { ...exitNodeVerdict(null), detail: "FLASH_LIBRARY_URL not set" };
  return exitNodeVerdict(await getJson<ExitNodeReport>(`${base}/status/exit-nodes.json`));
}

/** mediabox's NVIDIA driver, as box-vitals.py last found it. */
async function probeGpuDriver(): Promise<ProbeResult> {
  const base = process.env.FLASH_LIBRARY_URL?.replace(/\/$/, "");
  if (!base) return { ...gpuDriverVerdict(null), detail: "FLASH_LIBRARY_URL not set" };
  return gpuDriverVerdict(await getJson<BoxVitalsDriverReport>(`${base}/status/box-vitals.json`));
}

/** The forwarded torrent port and usenet logins, as mediabox's own check last found them. */
async function probeDownloadClients(): Promise<ProbeResult[]> {
  const base = process.env.FLASH_LIBRARY_URL?.replace(/\/$/, "");
  if (!base) return downloadClientsVerdicts(null).map((r) => ({ ...r, detail: "FLASH_LIBRARY_URL not set" }));
  return downloadClientsVerdicts(await getJson<DownloadClientsReport>(`${base}/status/download-clients.json`));
}

/** Live TV as a whole: are most channels up, and can the providers be reached. */
async function probeLiveTv(): Promise<ProbeResult[]> {
  const base = process.env.FLASH_LIBRARY_URL?.replace(/\/$/, "");
  if (!base) {
    return [liveChannelsVerdict(null), providerReachabilityVerdict(null)].map((r) => ({
      ...r,
      detail: "FLASH_LIBRARY_URL not set",
    }));
  }
  const [channels, failover] = await Promise.all([
    getJson<LiveChannelsReport>(`${base}/status/live-channels.json`),
    getJson<VpnFailoverReport>(`${base}/status/vpn-failover-state.json`),
  ]);
  return [liveChannelsVerdict(channels), providerReachabilityVerdict(failover)];
}

type QueueRecord = {
  title?: string;
  added?: string;
  trackedDownloadState?: string;
  status?: string;
};

/** Queue entries that finished downloading and never became a library file. */
async function probeStuckImports(): Promise<ProbeResult> {
  const stuck: { title: string; ageMinutes: number }[] = [];

  for (const [base, key, version] of [
    [process.env.RADARR_URL, process.env.RADARR_API_KEY, "v3"],
    [process.env.SONARR_URL, process.env.SONARR_API_KEY, "v3"],
  ] as const) {
    if (!base || !key) continue;
    const q = await getJson<{ records?: QueueRecord[] }>(
      `${base.replace(/\/$/, "")}/api/${version}/queue?pageSize=100`,
      { "X-Api-Key": key }
    );
    for (const r of q?.records ?? []) {
      if (r.trackedDownloadState !== "importPending") continue;
      // `added` is when it entered the queue, which is the only age the queue
      // exposes. Good enough: anything that entered long ago and is still
      // waiting to import is the condition being looked for.
      const age = ageMinutes(r.added);
      stuck.push({ title: r.title ?? "(untitled)", ageMinutes: age ?? Number.MAX_SAFE_INTEGER });
    }
  }
  return stuckImportVerdict(stuck);
}

type HistoryRecord = { sourceTitle?: string; date?: string; eventType?: string };

/** The same release grabbed over and over: a healer loop, not retries. */
async function probeRegrabLoop(): Promise<ProbeResult> {
  const recent: HistoryRecord[] = [];

  for (const [base, key] of [
    [process.env.RADARR_URL, process.env.RADARR_API_KEY],
    [process.env.SONARR_URL, process.env.SONARR_API_KEY],
  ] as const) {
    if (!base || !key) continue;
    const h = await getJson<{ records?: HistoryRecord[] }>(
      `${base.replace(/\/$/, "")}/api/v3/history?pageSize=200&eventType=1&sortKey=date&sortDirection=descending`,
      { "X-Api-Key": key }
    );
    for (const r of h?.records ?? []) {
      const age = ageMinutes(r.date);
      if (age == null || age > 60) continue;
      recent.push(r);
    }
  }
  return regrabVerdict(countGrabEvents(recent));
}

/** Do the indexers still produce releases, not just answer requests? */
async function probeSearch(): Promise<ProbeResult> {
  const base = process.env.PROWLARR_URL?.replace(/\/$/, "");
  const key = process.env.PROWLARR_API_KEY;
  const title = SEARCH_PROBE_TITLES[Math.floor(Math.random() * SEARCH_PROBE_TITLES.length)];
  if (!base || !key) {
    return {
      id: "search.yields_results",
      name: "Search returns usable releases",
      status: "skip",
      detail: "Prowlarr not configured",
    };
  }
  // Prowlarr rather than Radarr/Sonarr: this must not add a movie, monitor
  // anything, or grab. It asks the indexers a question and counts answers.
  //
  // Only the indexers an ordinary search uses. With no ids Prowlarr asks every
  // enabled indexer, including the "interactive only" ones kept for the deep
  // search (Internet Archive alone takes ~37s) -- so adding those on
  // 2026-10-03 pushed this probe past its budget, and it failed, and restarted
  // FlareSolverr, while search itself was fine. Measured 2026-10-04: all
  // indexers 48.6s, the automatic set 1-6s.
  const ids = await automaticSearchIndexerIds(base, key);
  const scope = ids.map((id) => `&indexerIds=${id}`).join("");
  const results = await getJson<unknown[]>(
    `${base}/api/v1/search?query=${encodeURIComponent(title)}&type=search&limit=50${scope}`,
    { "X-Api-Key": key },
    SEARCH_TIMEOUT_MS
  );
  return searchVerdict(title, Array.isArray(results) ? results.length : null);
}

/**
 * The indexers a real, automatic search would ask: enabled, in an app profile
 * with automatic search on, and not currently benched by Prowlarr for
 * failing. Empty on any read failure, which searches everything -- the old
 * behaviour, and still a valid test.
 */
async function automaticSearchIndexerIds(base: string, key: string): Promise<number[]> {
  const headers = { "X-Api-Key": key };
  const [indexers, profiles, benched] = await Promise.all([
    getJson<{ id: number; enable?: boolean; appProfileId?: number }[]>(`${base}/api/v1/indexer`, headers),
    getJson<{ id: number; enableAutomaticSearch?: boolean }[]>(`${base}/api/v1/appprofile`, headers),
    getJson<{ indexerId: number }[]>(`${base}/api/v1/indexerstatus`, headers),
  ]);
  if (!indexers || !profiles) return [];
  return pickAutomaticIndexers(indexers, profiles, benched ?? []);
}

/** How long a service gets to come back before the probe calls it down. */
const SERVICES_RECHECK_MS = 20_000;

/**
 * Is every service the panel lists actually answering.
 *
 * The panel has always known; nothing scheduled ever asked it. Looked at
 * twice, twenty seconds apart, and only what is down both times fails: these
 * services restart themselves, and a VPN rotation restarts four of them on
 * purpose.
 */
async function probeServices(): Promise<ProbeResult> {
  try {
    const { getServiceStatuses } = await import("./serviceStatus");
    const first = await getServiceStatuses();
    const down = new Set(first.filter((s) => s.state === "down").map((s) => s.name));
    if (down.size === 0) return servicesVerdict([], first.length);
    await new Promise((resolve) => setTimeout(resolve, SERVICES_RECHECK_MS));
    const second = await getServiceStatuses();
    return servicesVerdict(
      second.filter((s) => s.state === "down" && down.has(s.name)),
      second.length
    );
  } catch {
    return servicesVerdict(null, 0);
  }
}

export type HealthProbeReport = {
  success: boolean;
  summary: string;
  detail: string;
  results: ProbeResult[];
  durationMs: number;
  remediated: string[];
};

export async function runHealthProbes(
  options: { remediate?: boolean } = {}
): Promise<HealthProbeReport> {
  const startedAt = Date.now();

  // In parallel: these touch different systems and one slow indexer should
  // not delay the freshness read that costs 30ms.
  const [freshness, stuckImports, regrab, search, batchJobs, exitNodes, liveTv, downloadClients, services, gpuDriver] = await Promise.all([
    probeFreshness(),
    probeStuckImports(),
    probeRegrabLoop(),
    probeSearch(),
    probeBatchJobs(),
    probeExitNodes(),
    probeLiveTv(),
    probeDownloadClients(),
    probeServices(),
    probeGpuDriver(),
  ]);

  const results = [services, ...freshness, stuckImports, regrab, search, ...batchJobs, exitNodes, gpuDriver, ...liveTv, ...downloadClients];
  const { success, summary } = summarise(results);
  const detail = results
    .map((r) => `${r.status.toUpperCase().padEnd(4)}  ${r.name}: ${r.detail}`)
    .join("\n");

  let remediated: string[] = [];
  if (!success && options.remediate) {
    const { remediateProbeFailures } = await import("./probeRemediation");
    remediated = await remediateProbeFailures(results);
  }

  const durationMs = Date.now() - startedAt;

  const run = await prisma.healthProbeRun.create({
    data: {
      success,
      summary,
      detail,
      durationMs,
      notified: false,
      remediated: remediated.length > 0 ? remediated.join("\n") : null,
    },
  });

  if (!success && isNotifyConfigured()) {
    const body =
      `${detail}\n\n` +
      (remediated.length > 0
        ? `Attempted automatically:\n${remediated.join("\n")}\n\n`
        : "No automatic action was taken.\n\n") +
      `Ran in ${Math.round(durationMs / 1000)}s.`;
    const sent = await notify(`Health probes failed: ${summary}`, body);
    if (sent) {
      await prisma.healthProbeRun.update({ where: { id: run.id }, data: { notified: true } });
    }
  }

  return { success, summary, detail, results, durationMs, remediated };
}

export type HealthProbeRunRow = {
  id: string;
  ranAt: Date;
  success: boolean;
  summary: string;
  detail: string;
  durationMs: number | null;
  notified: boolean;
  remediated: string | null;
};

export async function getHealthProbeHistory(limit = 10): Promise<HealthProbeRunRow[]> {
  try {
    return await prisma.healthProbeRun.findMany({ orderBy: { ranAt: "desc" }, take: limit });
  } catch {
    return [];
  }
}

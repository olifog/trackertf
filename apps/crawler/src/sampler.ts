/**
 * Match sampler: continuously tracks a fixed-size set of the SAME populated
 * Valve casual servers, building per-player-name score trajectories
 * (match_segments / match_participants).
 *
 * DISCOVERY (rebuilt 2026-12 on player PRESENCE; docs/data-sources.md #1):
 * Valve's official matchmaking servers vanished from GetServerList on
 * 2026-09-23 (ValveSoftware/Source-1-Games#8292), which emptied the old pool.
 * They are still reachable another way: GetPlayerSummaries reports
 * `gameserverip` for public players who are in TF2, and casual players show a
 * hidden SDR FakeIP (169.254.x.x:port) that QueryByFakeIP still answers. So:
 *   1. When the tracked set is below TARGET_SERVERS, summaries are fetched for
 *      a random sample of recently-active public players (sampled in SQL), and
 *      recent crawler-written presence rows (player_presence) are read for free.
 *   2. Each new FakeIP is verified with A2S_INFO: only servers that identify as
 *      Valve matchmaking (gametype tags `hidden` + `valve`, or the "Valve
 *      Matchmaking Server" name) with >= MIN_PLAYERS humans are tracked.
 *   3. Discovery is budgeted separately (SAMPLER_DISCOVERY_CALLS_PER_DAY,
 *      default 2000 summaries calls) and backs off when it keeps finding
 *      nothing (Valve could close this route the same way).
 * Every presence sighting the sampler sees is also stored (player_presence).
 *
 * OBSERVATION (unchanged design): one ROUND every ~5 min. Each tracked server
 * gets an A2S_PLAYERS query every round. A2S_INFO (map + player count) is
 * queried when a segment opens, right after a detected score reset, and every
 * INFO_EVERY_ROUNDS rounds otherwise. That replaces the old per-round
 * GetServerList map check at a third of the cost. A casual map change resets
 * the scoreboard, so it is normally caught as score_reset in the same round,
 * and the immediate INFO query then labels the new segment with the new map.
 *
 * A segment closes on a real MATCH BOUNDARY:
 *   - score_reset: a clear majority of RETURNING players' scores dropped
 *     between two observations (casual score is monotonic within a match).
 *   - map_change: A2S_INFO reports a different map.
 * server_gone (no reply / emptied) is ambiguous and stamped too, but excluded
 * from duration aggregates.
 *
 * Region: segments carry the SDR datacenter (A2S sdr_popid → "atl", "vie"…)
 * and the Valve region code derived from the pop's geo, from
 * ISteamApps/GetSDRConfig (refreshed daily into sdr_pops).
 *
 * SAMPLER_DRY_RUN=1: discovery + polling run for real (Steam calls still go
 * through the shared budget broker), but nothing is written to match_segments,
 * match_participants, player_presence, sdr_pops or api_metrics. It logs what
 * it would write.
 */
import { createDbFromEnv, schema } from "@trackertf/db";
import {
  decodeSdrPopId,
  type FakeIpInfo,
  type FakeIpPlayer,
  isFakeIpAddr,
  regionFromGeo,
} from "@trackertf/steam";
import { eq, sql } from "drizzle-orm";
import { flushMetrics } from "./metrics.ts";
import { createBudgetedSteamClient } from "./steamBudget.ts";

const db = createDbFromEnv();
const steam = createBudgetedSteamClient(db, "sampler");
const DRY_RUN = process.env["SAMPLER_DRY_RUN"] === "1";

/** how many servers to track concurrently (the sample width) */
const TARGET_SERVERS = 40;
/** min human players to START tracking a server (excludes 6-player MvM) */
const MIN_PLAYERS = 12;
/** below this human count a tracked server is dropped so the slot can refill */
const MIN_KEEP = 4;
/** reset detection: min returning players needed to trust the score signal */
const RESET_MIN_OVERLAP = 4;
/** ...and the fraction of them whose score must have dropped */
const RESET_DROP_FRACTION = 0.6;
/** A2S_INFO (map check) on a steady segment every this many rounds */
const INFO_EVERY_ROUNDS = 3;
/** never sample a single server faster than this, whatever the budget allows */
const MIN_ROUND_MS = 60_000;
/** CCU-adaptive pacing (see adaptiveIntervalMs) */
const REF_CCU = 90_000;
const CCU_SCALE_MIN = 0.6;
const CCU_SCALE_MAX = 2.0;

/** budget for per-server polling (players + info + verification) */
const CALLS_PER_DAY = positiveEnv("SAMPLER_CALLS_PER_DAY", 15_000);
/** separate cap for discovery GetPlayerSummaries calls */
const DISCOVERY_CALLS_PER_DAY = positiveEnv("SAMPLER_DISCOVERY_CALLS_PER_DAY", 2_000);
/** at most this many summaries calls in one round */
const DISCOVERY_MAX_CALLS_PER_ROUND = 6;
/** expected official servers found per summaries call (measured ~2.1) */
const DISCOVERY_YIELD_PER_CALL = 1.5;
/** at most this many A2S_INFO verifications of new candidates per round */
const MAX_VERIFY_PER_ROUND = 20;
/** players eligible for a discovery sample: >= this many minutes in 2 weeks */
const DISCOVERY_MIN_2WK_MINUTES = 600;
/** don't re-verify a rejected candidate for this long */
const REJECT_TTL_MS = 20 * 60_000;
/** discovery rounds in a row finding nothing → back off */
const DISCOVERY_DRY_STREAK_LIMIT = 12;
const DISCOVERY_BACKOFF_MAX_MS = 60 * 60_000;
/** presence rows kept this long */
const PRESENCE_RETENTION_DAYS = 30;
const DAY_MS = 86_400_000;

const EXPECTED_CALLS_PER_ROUND =
  TARGET_SERVERS + TARGET_SERVERS / INFO_EVERY_ROUNDS + MAX_VERIFY_PER_ROUND / 4;
const ROUND_INTERVAL_MS = Math.max(
  MIN_ROUND_MS,
  Math.ceil((DAY_MS * EXPECTED_CALLS_PER_ROUND) / CALLS_PER_DAY),
);

function positiveEnv(name: string, fallback: number): number {
  const v = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(v) || v <= 0) throw new Error(`${name} must be a positive number`);
  return v;
}

type CloseReason = "score_reset" | "map_change" | "server_gone";

interface Segment {
  /** match_segments.id, assigned on the first persisted observation */
  id: number | undefined;
  serverSteamid: string;
  /** FakeIP "169.254.x.x:port" the server is queried on */
  addr: string;
  map: string;
  region: number;
  sdrPop: string | undefined;
  startedAt: Date;
  observations: number;
  /** rounds since the last A2S_INFO */
  roundsSinceInfo: number;
  /** last observation's per-name score, for reset detection */
  lastScores: Map<string, number>;
}

/** open segments, keyed by server steamid; persists across rounds */
const tracked = new Map<string, Segment>();
/** candidates rejected recently (not official / too empty / no reply) → expiry */
const rejected = new Map<string, number>();
/** SDR pop code → { region, description }, from GetSDRConfig */
const pops = new Map<string, { region: number; description: string | undefined }>();

/** per-day call accounting for discovery + a dry-run report */
const stats = {
  dayStart: Date.now(),
  discoveryCallsToday: 0,
  calls: { summaries: 0, info: 0, players: 0, sdr: 0 },
  wouldOpen: 0,
  wouldClose: { score_reset: 0, map_change: 0, server_gone: 0 } as Record<CloseReason, number>,
  wouldWriteObservations: 0,
  wouldWritePresence: 0,
  playersObserved: 0,
  candidatesSeen: 0,
  verifiedOfficial: 0,
  verifiedRejected: 0,
};
let discoveryDryStreak = 0;
let discoveryResumeAt = 0;
let lastSdrRefresh = 0;
let lastRetention = 0;

function normalizeMap(map: string): string {
  return map.toLowerCase().slice(0, 64);
}

/** A presence-discovered address is only sampled if A2S_INFO says it's a
 * Valve matchmaking server; never assume. */
function isOfficial(info: FakeIpInfo): boolean {
  const tags = info.gametype.split(",");
  return (
    (tags.includes("valve") && tags.includes("hidden")) ||
    info.server_name.startsWith("Valve Matchmaking Server")
  );
}

function humans(info: FakeIpInfo): number {
  return info.num_players - info.num_bots;
}

function regionOf(info: FakeIpInfo): { region: number; sdrPop: string | undefined } {
  const sdrPop = decodeSdrPopId(info.sdr_popid);
  const region = sdrPop === undefined ? undefined : pops.get(sdrPop)?.region;
  return { region: region ?? 255, sdrPop };
}

function makeSegment(serverSteamid: string, addr: string, info: FakeIpInfo): Segment {
  const { region, sdrPop } = regionOf(info);
  return {
    id: undefined,
    serverSteamid,
    addr,
    map: normalizeMap(info.map),
    region,
    sdrPop,
    startedAt: new Date(),
    observations: 0,
    roundsSinceInfo: 0,
    lastScores: new Map(),
  };
}

/** Steam occasionally reports score/time_played as 4294967295 (uint32 -1
 * sentinel) for broken entries; that overflows the int4 columns and aborted
 * the whole participants batch insert (~10 rounds/day). Anything outside a
 * plausible casual range is junk, so zero it rather than lose the round. */
function sanitizeCounter(v: number): number {
  return Number.isFinite(v) && v >= 0 && v < 100_000_000 ? Math.floor(v) : 0;
}

/**
 * Duplicate names WITHIN one observation: keep the entry with the higher
 * time_played (the longer-connected client is the "real" one; the other is
 * usually a reconnect ghost). Names stay raw unicode, trimmed to 64 chars.
 * Score/time counters are sanitized here so every downstream consumer
 * (reset detection, lastScores, the DB rows) sees int4-safe values.
 */
function dedupPlayers(players: FakeIpPlayer[]): Map<string, FakeIpPlayer> {
  const dedup = new Map<string, FakeIpPlayer>();
  for (const p of players) {
    const name = p.name.slice(0, 64);
    if (!name) continue;
    const clean = {
      ...p,
      score: sanitizeCounter(p.score),
      time_played: sanitizeCounter(p.time_played),
    };
    const prev = dedup.get(name);
    if (!prev || clean.time_played > prev.time_played) dedup.set(name, clean);
  }
  return dedup;
}

/**
 * A scoreboard reset (new match on the same server) shows up as a simultaneous
 * score DROP for the players who stayed. During normal play casual score only
 * increases, so a clear majority of returning players dropping their score is
 * an unambiguous reset. Conservative: requires enough returning players and a
 * strong majority, so churn (players leaving/joining) never false-triggers.
 */
function isReset(prev: Map<string, number>, cur: Map<string, FakeIpPlayer>): boolean {
  let overlap = 0;
  let dropped = 0;
  for (const [name, p] of cur) {
    const ps = prev.get(name);
    if (ps === undefined) continue;
    overlap += 1;
    if (p.score < ps) dropped += 1;
  }
  return overlap >= RESET_MIN_OVERLAP && dropped / overlap >= RESET_DROP_FRACTION;
}

/** Stamp reason_closed on a persisted segment so duration stats can trust it. */
async function closeSegment(seg: Segment, reason: CloseReason): Promise<void> {
  if (seg.observations > 0) stats.wouldClose[reason] += 1;
  if (DRY_RUN || seg.id === undefined) return; // never persisted (server died before obs)
  await db
    .update(schema.matchSegments)
    .set({ reasonClosed: reason })
    .where(eq(schema.matchSegments.id, seg.id));
}

/**
 * Persist one round of A2S player data for an open segment: insert the segment
 * row on its first observation, then upsert participant endpoints and refresh
 * the segment's lastScores for the next round's reset check.
 */
async function recordObservation(
  seg: Segment,
  now: Date,
  players: Map<string, FakeIpPlayer>,
): Promise<void> {
  seg.observations += 1;
  seg.lastScores = new Map([...players].map(([name, p]) => [name, p.score]));
  stats.wouldWriteObservations += 1;
  stats.playersObserved += players.size;
  if (seg.observations === 1) stats.wouldOpen += 1;
  if (DRY_RUN) return;

  if (seg.id === undefined) {
    const [inserted] = await db
      .insert(schema.matchSegments)
      .values({
        serverSteamid: seg.serverSteamid,
        map: seg.map,
        region: seg.region,
        sdrPop: seg.sdrPop ?? null,
        startedAt: seg.startedAt,
        endedAt: now,
        observations: seg.observations,
      })
      .returning({ id: schema.matchSegments.id });
    if (!inserted) throw new Error("match_segments insert returned no row");
    seg.id = inserted.id;
  } else {
    await db
      .update(schema.matchSegments)
      .set({ endedAt: now, observations: seg.observations })
      .where(eq(schema.matchSegments.id, seg.id));
  }

  const rows = [...players.entries()].map(([name, p]) => ({
    segmentId: seg.id as number,
    name,
    firstSeen: now,
    lastSeen: now,
    firstScore: p.score,
    lastScore: p.score,
    maxScore: p.score,
    firstTimePlayed: p.time_played,
    lastTimePlayed: p.time_played,
    observations: 1,
  }));
  // A name already seen in this segment (PK conflict) keeps its first_*
  // endpoints; only last_*/max/observations advance.
  await db
    .insert(schema.matchParticipants)
    .values(rows)
    .onConflictDoUpdate({
      target: [schema.matchParticipants.segmentId, schema.matchParticipants.name],
      set: {
        lastSeen: sql`excluded.last_seen`,
        lastScore: sql`excluded.last_score`,
        maxScore: sql`greatest(${schema.matchParticipants.maxScore}, excluded.max_score)`,
        lastTimePlayed: sql`excluded.last_time_played`,
        observations: sql`${schema.matchParticipants.observations} + 1`,
      },
    });
}

/** GetSDRConfig → pops (memory) + sdr_pops (DB), at most once a day. Seeds the
 * in-memory map from sdr_pops first, so a restart doesn't need the API. */
async function refreshSdrConfig(): Promise<void> {
  if (Date.now() - lastSdrRefresh < DAY_MS) return;
  if (pops.size === 0) {
    try {
      const rows = await db.select().from(schema.sdrPops);
      for (const r of rows)
        pops.set(r.code, { region: r.region, description: r.description ?? undefined });
    } catch (err) {
      console.warn("sdr config: sdr_pops read failed (migration pending?):", err);
    }
  }
  stats.calls.sdr += 1;
  const res = await steam.getSdrConfig();
  if (res.kind !== "ok") {
    console.warn(`sdr config: GetSDRConfig ${res.kind}; keeping ${pops.size} cached pops`);
    // retry in an hour rather than every round
    lastSdrRefresh = Date.now() - DAY_MS + 60 * 60_000;
    return;
  }
  lastSdrRefresh = Date.now();
  const rows = [...res.data.entries()].map(([code, p]) => ({
    code,
    description: p.desc ?? null,
    lon: p.geo?.[0] ?? null,
    lat: p.geo?.[1] ?? null,
    region: regionFromGeo(p.geo?.[0], p.geo?.[1]),
  }));
  for (const r of rows)
    pops.set(r.code, { region: r.region, description: r.description ?? undefined });
  console.log(`sdr config: ${rows.length} pops`);
  if (DRY_RUN || rows.length === 0) return;
  await db
    .insert(schema.sdrPops)
    .values(rows)
    .onConflictDoUpdate({
      target: schema.sdrPops.code,
      set: {
        description: sql`excluded.description`,
        lon: sql`excluded.lon`,
        lat: sql`excluded.lat`,
        region: sql`excluded.region`,
        updatedAt: sql`now()`,
      },
    });
}

/** Daily: drop presence rows past retention. */
async function presenceRetention(): Promise<void> {
  if (DRY_RUN || Date.now() - lastRetention < DAY_MS) return;
  lastRetention = Date.now();
  await db.execute(sql`
    delete from player_presence
    where observed_at < now() - make_interval(days => ${PRESENCE_RETENTION_DAYS})
  `);
}

interface Candidate {
  serverSteamid: string;
  addr: string;
}

/**
 * Collect FakeIP server candidates from presence: free crawler-written rows
 * from the last 10 minutes, plus up to `calls` fresh summaries sweeps over a
 * random sample of recently-active public players (sampled in SQL, so no
 * candidate list is held in JS).
 */
async function collectCandidates(calls: number): Promise<Map<string, Candidate>> {
  const found = new Map<string, Candidate>();
  const add = (serverSteamid: string | null | undefined, addr: string | undefined) => {
    if (!serverSteamid || !isFakeIpAddr(addr) || tracked.has(serverSteamid)) return;
    if ((rejected.get(serverSteamid) ?? 0) > Date.now()) return;
    found.set(serverSteamid, { serverSteamid, addr });
  };

  try {
    const recent = (await db.execute(sql`
      select distinct on (server_steamid) server_steamid, server_addr
      from player_presence
      where observed_at > now() - interval '10 minutes'
        and server_addr like '169.254.%' and server_steamid is not null
      order by server_steamid, observed_at desc
      limit 200
    `)) as unknown as { server_steamid: string; server_addr: string }[];
    for (const r of recent) add(r.server_steamid, r.server_addr);
  } catch (err) {
    // free input only; summaries sweeps below still work without it
    console.warn("discovery: player_presence read failed (migration pending?):", err);
  }

  for (let i = 0; i < calls; i++) {
    const sample = (await db.execute(sql`
      select steamid from players
      where visibility = 3 and stats_status = 'ok'
        and tf2_minutes_2wk >= ${DISCOVERY_MIN_2WK_MINUTES}
      order by random()
      limit 100
    `)) as unknown as { steamid: string }[];
    if (sample.length === 0) break;
    stats.calls.summaries += 1;
    stats.discoveryCallsToday += 1;
    const res = await steam.getPlayerSummaries(sample.map((r) => r.steamid));
    if (res.kind !== "ok") {
      console.warn(`discovery: GetPlayerSummaries ${res.kind}`);
      continue;
    }
    const presence = res.data
      .filter((p) => p.gameid === "440" && p.gameserverip)
      .map((p) => ({
        steamid: p.steamid,
        serverAddr: p.gameserverip as string,
        serverSteamid: p.gameserversteamid ?? null,
        source: "sampler",
      }));
    for (const p of presence) add(p.serverSteamid, p.serverAddr);
    stats.wouldWritePresence += presence.length;
    if (!DRY_RUN && presence.length > 0) {
      await db.insert(schema.playerPresence).values(presence);
    }
  }
  stats.candidatesSeen += found.size;
  return found;
}

/**
 * Top the tracked set up toward TARGET_SERVERS from presence. Adaptive: only
 * runs while under target, sizes its summaries sweep to the deficit, respects
 * a per-day cap, and backs off (loudly) when it keeps finding nothing.
 */
async function discover(): Promise<{ added: number; calls: number }> {
  const deficit = TARGET_SERVERS - tracked.size;
  if (deficit <= 0 || Date.now() < discoveryResumeAt) return { added: 0, calls: 0 };

  if (Date.now() - stats.dayStart >= DAY_MS) {
    stats.dayStart = Date.now();
    stats.discoveryCallsToday = 0;
  }
  const remaining = Math.max(0, DISCOVERY_CALLS_PER_DAY - stats.discoveryCallsToday);
  const calls = Math.min(
    DISCOVERY_MAX_CALLS_PER_ROUND,
    Math.ceil(deficit / DISCOVERY_YIELD_PER_CALL),
    remaining,
  );
  if (remaining === 0 && stats.discoveryCallsToday === DISCOVERY_CALLS_PER_DAY) {
    stats.discoveryCallsToday += 1; // log once per day, not every round
    console.warn(`discovery: daily cap of ${DISCOVERY_CALLS_PER_DAY} summaries calls reached`);
  }

  const candidates = await collectCandidates(calls);
  let added = 0;
  let verified = 0;
  for (const c of candidates.values()) {
    if (tracked.size >= TARGET_SERVERS || verified >= MAX_VERIFY_PER_ROUND) break;
    verified += 1;
    stats.calls.info += 1;
    const info = await steam.queryFakeIpInfo(c.addr);
    if (info.kind !== "ok" || !isOfficial(info.data) || humans(info.data) < MIN_PLAYERS) {
      rejected.set(c.serverSteamid, Date.now() + REJECT_TTL_MS);
      stats.verifiedRejected += 1;
      continue;
    }
    stats.verifiedOfficial += 1;
    tracked.set(c.serverSteamid, makeSegment(c.serverSteamid, c.addr, info.data));
    added += 1;
  }

  if (added === 0) {
    discoveryDryStreak += 1;
    if (discoveryDryStreak >= DISCOVERY_DRY_STREAK_LIMIT) {
      const backoff = Math.min(
        DISCOVERY_BACKOFF_MAX_MS,
        ROUND_INTERVAL_MS * 2 ** (discoveryDryStreak - DISCOVERY_DRY_STREAK_LIMIT + 1),
      );
      discoveryResumeAt = Date.now() + backoff;
      console.error(
        `!!! presence discovery found no official servers for ${discoveryDryStreak} rounds ` +
          `(${candidates.size} candidates this round); backing off ${Math.round(backoff / 60_000)} min. ` +
          "Valve may have hidden presence too; see docs/data-sources.md",
      );
    }
  } else {
    discoveryDryStreak = 0;
  }
  for (const [id, until] of rejected) if (until <= Date.now()) rejected.delete(id);
  return { added, calls };
}

async function round(): Promise<void> {
  await refreshSdrConfig().catch((err: unknown) => console.warn("sdr config refresh failed:", err));
  await presenceRetention().catch((err: unknown) =>
    console.warn("presence retention failed:", err),
  );

  let closed = 0;
  let observed = 0;
  // snapshot keys: the loop mutates `tracked` (drops + boundary re-opens), so
  // iterating the live view would be unsafe; the spread is deliberate.
  // eslint-disable-next-line unicorn/no-useless-spread
  for (const steamid of [...tracked.keys()]) {
    let seg = tracked.get(steamid);
    if (!seg) continue;

    stats.calls.players += 1;
    const res = await steam.queryFakeIpPlayers(seg.addr);
    if (res.kind !== "ok") {
      await closeSegment(seg, "server_gone");
      tracked.delete(steamid);
      closed += 1;
      continue;
    }
    const players = dedupPlayers(res.data);
    if (players.size < MIN_KEEP) {
      // match effectively over / server draining → free the slot
      await closeSegment(seg, "server_gone");
      tracked.delete(steamid);
      closed += 1;
      continue;
    }

    const reset = seg.observations > 0 && isReset(seg.lastScores, players);
    seg.roundsSinceInfo += 1;
    let info: FakeIpInfo | undefined;
    if (reset || seg.roundsSinceInfo >= INFO_EVERY_ROUNDS) {
      stats.calls.info += 1;
      const r = await steam.queryFakeIpInfo(seg.addr);
      if (r.kind === "ok") {
        info = r.data;
        seg.roundsSinceInfo = 0;
      }
    }
    const mapChanged = info !== undefined && normalizeMap(info.map) !== seg.map;
    const boundary: CloseReason | null = mapChanged ? "map_change" : reset ? "score_reset" : null;
    if (boundary) {
      await closeSegment(seg, boundary);
      closed += 1;
      // continue sampling the server's next match; without fresh info (the
      // INFO query failed) keep the last known map
      seg = info
        ? makeSegment(steamid, seg.addr, info)
        : { ...seg, id: undefined, startedAt: new Date(), observations: 0, lastScores: new Map() };
      tracked.set(steamid, seg);
    }

    await recordObservation(seg, new Date(), players);
    observed += 1;
  }

  const { added, calls } = await discover();
  console.log(
    `round: ${observed} observed, ${closed} closed, ${added} added via presence ` +
      `(${calls} summaries calls), ${tracked.size}/${TARGET_SERVERS} tracked` +
      (DRY_RUN ? ` [dry run] ${JSON.stringify({ ...stats, dayStart: undefined })}` : ""),
  );
}

/**
 * The base round interval scaled by live TF2 population: busy → shorter (down
 * to MIN_ROUND_MS), quiet → longer. Falls back to the base interval if no CCU
 * reading is available. The shared budget broker still enforces the hard rate
 * ceiling, so this only shifts WHEN the sampler spends its allowance.
 */
async function adaptiveIntervalMs(): Promise<number> {
  let ccu = REF_CCU;
  try {
    const [row] = (await db
      .select({ n: schema.populationSnapshots.currentPlayers })
      .from(schema.populationSnapshots)
      .orderBy(sql`scanned_at desc`)
      .limit(1)) as unknown as [{ n: number } | undefined];
    if (row?.n && row.n > 0) ccu = row.n;
  } catch (err) {
    console.warn("adaptiveIntervalMs: CCU read failed, using base interval:", err);
  }
  const scale = Math.min(CCU_SCALE_MAX, Math.max(CCU_SCALE_MIN, REF_CCU / ccu));
  const ms = Math.round(ROUND_INTERVAL_MS * scale);
  return Number.isFinite(ms) ? Math.max(MIN_ROUND_MS, ms) : ROUND_INTERVAL_MS;
}

console.log(
  `sampler started${DRY_RUN ? " (DRY RUN: no DB writes)" : ""}: presence discovery, ` +
    `${TARGET_SERVERS} servers, base round every ${(ROUND_INTERVAL_MS / 60_000).toFixed(1)} min ` +
    `(polling budget ${CALLS_PER_DAY}/day, discovery cap ${DISCOVERY_CALLS_PER_DAY} summaries/day), CCU-adaptive`,
);
for (;;) {
  const start = Date.now();
  try {
    await round();
  } catch (err) {
    console.error("round failed:", err);
  }
  if (!DRY_RUN) {
    try {
      await flushMetrics(db);
    } catch (err) {
      console.error("flushMetrics failed:", err);
    }
  }
  const interval = await adaptiveIntervalMs();
  // always sleep at least MIN_ROUND_MS / 4 even when a round overran, so no
  // failure mode can turn this into a busy loop (the Sep-4 wedge)
  await Bun.sleep(Math.max(MIN_ROUND_MS / 4, interval - (Date.now() - start)));
}

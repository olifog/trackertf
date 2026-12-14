/**
 * Attribution service (Postgres-only, no Steam API calls). Runs every cycle and
 * builds three derived tables from the sampler's name-based observations plus the
 * crawler's stat snapshots:
 *
 *  1. segment_attributions — FORWARD attribution. Each sampled participant NAME
 *     (match_participants) is resolved to a real steamid using the EXACT same
 *     evidence-weighted scoring as the on-demand resolver in
 *     apps/web/src/server/matches.ts (resolveParticipant). Only matches with
 *     confidence >= 0.9 are written, so a row asserts an identity.
 *
 *  2. stat_windows — delta windows between consecutive stat snapshots of the
 *     attributed players, flagged reset / upload-lag / pure-map / pure-class.
 *     A window is pure-map when the player's attributed segments across it
 *     covered exactly one map; pure-class when exactly one class's playtime moved.
 *
 *  3. map_class_playtime — per-class playtime delta summed over pure-map windows
 *     and attributed to that map ("how much <class> time happens on <map>").
 *
 * Everything is idempotent (upsert / delete+insert) and scoped to a trailing
 * window so it self-heals as attributions improve and snapshots accrue. Bounds
 * are logged so truncation is never silent.
 *
 * INCREMENTAL (Dec 2026): a window is a pure function of its two endpoint
 * snapshots (immutable: the crawler inserts with on-conflict-do-nothing) and
 * the player's attributed segments (insert-only: attributeParticipants only
 * scores participants WITHOUT an attribution). So a player's windows can only
 * change when (a) they gain a snapshot newer than their latest window, or (b)
 * they gain an attribution. Each pass recomputes exactly those players (all of
 * their pairs, same code as before); a full recompute still runs on start and
 * every FULL_RECOMPUTE_EVERY_MS as a safety net. Writes skip unchanged rows.
 * Previously every pass recomputed ~17k players / ~97k windows, of which
 * ~99.8% were byte-identical rewrites.
 */
import { createDbFromEnv, schema } from "@trackertf/db";
import { SQL as BunSQL } from "bun";
import { type SQL, sql } from "drizzle-orm";
import { type ClassStatsRow, parseClassStats } from "./parse.ts";

const db = createDbFromEnv();
const INTERVAL_MS = 15 * 60_000;
/**
 * Bulk snapshot reads use Bun's native SQL client, NOT postgres.js: under Bun,
 * postgres.js 3.x retains every result row (~90MB per 1M rows, see syncer.ts).
 * A full recompute reads ~115k snapshots (~1GB of jsonb); through postgres.js
 * that is the likely source of the attributor's ~4.8GB RSS.
 */
const DATABASE_URL = process.env["DATABASE_URL"];
if (!DATABASE_URL) throw new Error("DATABASE_URL is not set");
const bulk = new BunSQL(DATABASE_URL, { prepare: false, max: 2 });
/** recompute every eligible player's windows this often regardless of changes */
const FULL_RECOMPUTE_EVERY_MS = 24 * 60 * 60_000;
/** players whose snapshots + segments are fetched per read round trip */
const PLAYERS_PER_READ = 200;
/** stat_windows rows per write statement (13 params/row, well under 65535) */
const ROWS_PER_WRITE = 1000;
/** compute + compare only, never write (verification): ATTRIBUTOR_DRY_RUN=1 */
const DRY_RUN = process.env["ATTRIBUTOR_DRY_RUN"] === "1";
/** dry-run only: passes to run through the REAL pass() control flow (pass 1
 * full, then incremental off the in-memory watermark), then exit */
const DRY_RUN_PASSES = Math.max(1, Number(process.env["ATTRIBUTOR_DRY_RUN_PASSES"] ?? 1));
/** dry-run only: sleep between passes (stands in for INTERVAL_MS) */
const DRY_RUN_SLEEP_MS = Number(process.env["ATTRIBUTOR_DRY_RUN_SLEEP_MS"] ?? 120_000);
/** safety margin on the attribution watermark (JS vs DB clock, in-flight tx) */
const ATTRIBUTION_WATERMARK_MARGIN_MS = 5 * 60_000;

/** only attribute participants from segments started within this window */
const ATTRIBUTE_LOOKBACK_DAYS = 14;
/** cap participants scored per pass (self-heals across passes; logged) */
const MAX_ATTRIBUTE_PER_PASS = 6000;
/** a participant scored before its segment is this old gets ONE re-score after
 * (active players' snapshots arrive on the ~8h recrawl cadence, so by now the
 * delta-corroboration evidence for the segment is as complete as it will get) */
const RESCORE_AFTER_HOURS = 24;
/** confidence at/above which a name→steamid attribution is asserted */
const ATTRIBUTION_THRESHOLD = 0.9;
/** build stat windows from snapshots within this trailing window */
const WINDOW_LOOKBACK_DAYS = 21;

/** lowercase, trim, collapse internal whitespace, strip zero-width/control junk.
 * Mirrors normalizeName in apps/web/src/server/matches.ts. */
function normalizeName(raw: string): string {
  return raw
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

const clamp01 = (n: number): number => Math.max(0, Math.min(1, n));
const num = (v: unknown): number => (v == null ? 0 : Number(v));

interface Scored {
  steamid: string;
  similarity: number;
  exactName: boolean;
  recentlyActive: boolean;
  deltaCorroborated: boolean;
  confidence: number;
  strong: boolean;
}

/**
 * Resolve one participant NAME to its best profile candidate, replicating
 * resolveParticipant's scoring 1:1 (see matches.ts). Reads only Postgres.
 * Returns null when there is no candidate at all.
 */
async function scoreParticipant(name: string, startedAt: Date): Promise<Scored | null> {
  const norm = normalizeName(name);
  if (norm.length === 0) return null;

  // Candidate profiles by name — GIN pg_trgm index on lower(personaname) serves
  // the `%` fuzzy predicate; exact normalized matches always pass it.
  // reads go through Bun SQL (`bulk`), not postgres.js: with the presence
  // sampler live this runs ~2-6k times a pass, and postgres.js under Bun
  // retains result rows (memory note bun-postgres-row-leak)
  const candRows = (await bulk.unsafe(
    `select steamid, tf2_minutes_2wk,
       similarity(lower(personaname), $1) as sim,
       (regexp_replace(lower(btrim(personaname)), '\\s+', ' ', 'g') = $1) as exact
     from players
     where personaname is not null
       and lower(personaname) % $1
     order by exact desc, sim desc
     limit 50`,
    [norm],
  )) as Record<string, unknown>[];
  if (candRows.length === 0) return null;

  const steamids = candRows.map((r) => String(r["steamid"]));
  const exactCount = candRows.filter((r) => r["exact"] === true).length;

  // Stat-delta corroboration: did a snapshot pair bracketing the segment START
  // show lifetime playtime (tf2_minutes) increase? Proves they were playing TF2
  // through the window the name was seen. Identical query to matches.ts.
  const corroborated = new Set<string>();
  const startIso = startedAt.toISOString();
  const deltaRows = (await bulk.unsafe(
    `with snaps as (
       select steamid, fetched_at, tf2_minutes,
         lead(tf2_minutes) over w as next_min,
         lead(fetched_at) over w as next_at
       from player_stat_snapshots
       where steamid in (select value from jsonb_array_elements_text($1::jsonb))
       window w as (partition by steamid order by fetched_at)
     )
     select distinct steamid
     from snaps
     where fetched_at <= $2::timestamptz
       and next_at >= $2::timestamptz
       and tf2_minutes is not null and next_min is not null
       and next_min > tf2_minutes`,
    [JSON.stringify(steamids), startIso],
  )) as Record<string, unknown>[];
  for (const r of deltaRows) corroborated.add(String(r["steamid"]));

  let best: Scored | null = null;
  for (const r of candRows) {
    const steamid = String(r["steamid"]);
    const similarity = clamp01(num(r["sim"]));
    const exactName = r["exact"] === true;
    const recentlyActive = num(r["tf2_minutes_2wk"]) > 0;
    const deltaCorroborated = corroborated.has(steamid);

    const confidence = clamp01(
      0.45 * similarity +
        (exactName ? 0.15 : 0) +
        (recentlyActive ? 0.15 : 0) +
        (deltaCorroborated ? 0.35 : 0) +
        (exactName && exactCount === 1 ? 0.15 : 0) +
        (candRows.length > 20 ? -0.1 : 0),
    );
    const strong = deltaCorroborated && confidence >= 0.7;

    if (
      !best ||
      confidence > best.confidence ||
      (confidence === best.confidence && similarity > best.similarity)
    ) {
      best = {
        steamid,
        similarity,
        exactName,
        recentlyActive,
        deltaCorroborated,
        confidence,
        strong,
      };
    }
  }
  return best;
}

/**
 * Attribute recent, not-yet-attributed participants; write >= 0.9 matches.
 *
 * Every scored participant — matched or not — is stamped with
 * attribution_checked_at so sub-threshold names aren't re-scored forever
 * (they used to be, which meant the pass only ever ground over the newest
 * 4k names and the backlog grew without bound). A participant first scored
 * while its segment was younger than RESCORE_AFTER_HOURS gets exactly one
 * later re-score, once the snapshot evidence for its window is complete.
 */
async function attributeParticipants(): Promise<void> {
  const pending = (await bulk.unsafe(`
    select mp.segment_id, mp.name, ms.started_at
    from match_participants mp
    join match_segments ms on ms.id = mp.segment_id
    left join segment_attributions sa
      on sa.segment_id = mp.segment_id and sa.name = mp.name
    where ms.started_at > now() - make_interval(days => ${ATTRIBUTE_LOOKBACK_DAYS})
      and sa.segment_id is null
      and (mp.attribution_checked_at is null
        or (mp.attribution_checked_at < ms.started_at + make_interval(hours => ${RESCORE_AFTER_HOURS})
          and now() > ms.started_at + make_interval(hours => ${RESCORE_AFTER_HOURS})))
    order by (mp.attribution_checked_at is null) desc, ms.started_at desc
    limit ${MAX_ATTRIBUTE_PER_PASS}
  `)) as { segment_id: string | number; name: string; started_at: string | Date }[];

  let written = 0;
  const checked: { segment_id: number; name: string }[] = [];
  for (const p of pending) {
    const segmentId = Number(p.segment_id);
    const startedAt = new Date(p.started_at);
    // stamp errors too: a name that reliably throws must not poison every pass
    checked.push({ segment_id: segmentId, name: p.name });
    let scored: Scored | null;
    try {
      scored = await scoreParticipant(p.name, startedAt);
    } catch (err) {
      console.error(`attribute failed for segment ${segmentId} name "${p.name}":`, err);
      continue;
    }
    if (!scored || scored.confidence < ATTRIBUTION_THRESHOLD) continue;

    await db
      .insert(schema.segmentAttributions)
      .values({
        segmentId,
        name: p.name,
        steamid: scored.steamid,
        confidence: scored.confidence,
        similarity: scored.similarity,
        exactName: scored.exactName,
        recentlyActive: scored.recentlyActive,
        deltaCorroborated: scored.deltaCorroborated,
        strong: scored.strong,
      })
      .onConflictDoUpdate({
        target: [schema.segmentAttributions.segmentId, schema.segmentAttributions.name],
        set: {
          steamid: scored.steamid,
          confidence: scored.confidence,
          similarity: scored.similarity,
          exactName: scored.exactName,
          recentlyActive: scored.recentlyActive,
          deltaCorroborated: scored.deltaCorroborated,
          strong: scored.strong,
          computedAt: new Date(),
        },
      });
    written += 1;
  }
  // one batched stamp for the whole pass (composite PK, so no `= any(...)`;
  // see the drizzle array-param gotcha — jsonb_to_recordset instead)
  if (checked.length > 0) {
    await db.execute(sql`
      update match_participants mp
      set attribution_checked_at = now()
      from jsonb_to_recordset(${JSON.stringify(checked)}::jsonb)
        as k(segment_id bigint, name text)
      where mp.segment_id = k.segment_id and mp.name = k.name
    `);
  }
  const capped = pending.length === MAX_ATTRIBUTE_PER_PASS;
  console.log(
    `attributor: scored ${pending.length} pending participants, wrote ${written} (>= ${ATTRIBUTION_THRESHOLD})` +
      (capped
        ? ` — HIT per-pass cap ${MAX_ATTRIBUTE_PER_PASS}, backlog remains for next pass`
        : ""),
  );
}

/** an equipped-loadout triple [defindex, classNum, slot] as stored on a snapshot */
type Triple = [number, number, number];

interface Snap {
  fetchedAt: Date;
  classStats: Map<number, ClassStatsRow>;
  /** the equipped loadout at this instant, or null when not captured */
  loadout: Triple[] | null;
}
interface AttrSeg {
  startedAt: number;
  endedAt: number;
  map: string;
}

/** payload (jsonb name→value) → per-class accum stats via parseClassStats. */
function classStatsFromPayload(payload: unknown): Map<number, ClassStatsRow> {
  const stats = new Map<string, number>();
  for (const [k, v] of Object.entries((payload ?? {}) as Record<string, unknown>)) {
    stats.set(k, Number(v));
  }
  const out = new Map<number, ClassStatsRow>();
  for (const row of parseClassStats(stats)) out.set(row.classNum, row);
  return out;
}

/** loadout jsonb ([[defindex,class,slot],...]) → typed triples, null when absent. */
function parseLoadout(raw: unknown): Triple[] | null {
  if (!Array.isArray(raw)) return null;
  const out: Triple[] = [];
  for (const t of raw) {
    if (Array.isArray(t)) out.push([num(t[0]), num(t[1]), num(t[2])]);
  }
  return out;
}

/** slot<=6 weapon triples equipped by one class, as "defindex:slot" keys. */
function weaponSlotKeys(loadout: Triple[], classNum: number): Set<string> {
  const keys = new Set<string>();
  for (const [defindex, cls, slot] of loadout) {
    if (cls === classNum && slot <= 6) keys.add(`${defindex}:${slot}`);
  }
  return keys;
}

const setsEqual = (a: Set<string>, b: Set<string>): boolean =>
  a.size === b.size && [...a].every((v) => b.has(v));

/** positive-only delta between two accum values (per-stat reset guard). */
const posDelta = (cur: number | undefined, prev: number | undefined): number =>
  Math.max(0, (cur ?? 0) - (prev ?? 0));

interface WindowRow {
  steamid: string;
  /** epoch ms */
  startedAt: number;
  /** epoch ms */
  endedAt: number;
  playtimeDeltaSec: number;
  reset: boolean;
  uploadLag: boolean;
  pureMap: boolean;
  pureClass: boolean;
  map: string | null;
  classDeltas: Record<string, number>;
  statDeltas: Record<string, Record<string, number>>;
  loadout: Triple[] | null;
  loadoutStable: boolean;
}

/**
 * Every consecutive-snapshot window for one player (snaps ascending). Pure;
 * identical logic to the pre-incremental per-row upsert loop.
 */
function windowsForPlayer(steamid: string, snaps: Snap[], segs: AttrSeg[]): WindowRow[] {
  const out: WindowRow[] = [];
  for (let i = 1; i < snaps.length; i++) {
    const prev = snaps[i - 1];
    const cur = snaps[i];
    if (!prev || !cur) continue;

    const classDeltas: Record<string, number> = {};
    const statDeltas: Record<string, Record<string, number>> = {};
    let reset = false;
    let positiveClasses = 0;
    let playtimeDeltaSec = 0;
    // loadout is "stable" only if both endpoints captured it AND every moved
    // class ran the same slot<=6 weapons at both ends
    let loadoutStable = prev.loadout !== null && cur.loadout !== null;
    for (let cn = 1; cn <= 9; cn++) {
      const prevStats = prev.classStats.get(cn);
      const curStats = cur.classStats.get(cn);
      const delta = (curStats?.playtimeSeconds ?? 0) - (prevStats?.playtimeSeconds ?? 0);
      if (delta < 0) reset = true;
      if (delta > 0) {
        classDeltas[String(cn)] = delta;
        positiveClasses += 1;
        playtimeDeltaSec += delta;
        // other accum stats gained by this moved class (positive-only guard)
        statDeltas[String(cn)] = {
          kills: posDelta(curStats?.kills, prevStats?.kills),
          assists: posDelta(curStats?.killAssists, prevStats?.killAssists),
          damage: posDelta(curStats?.damageDealt, prevStats?.damageDealt),
          points: posDelta(curStats?.pointsScored, prevStats?.pointsScored),
          dominations: posDelta(curStats?.dominations, prevStats?.dominations),
          captures: posDelta(curStats?.captures, prevStats?.captures),
          defenses: posDelta(curStats?.defenses, prevStats?.defenses),
        };
        if (loadoutStable && prev.loadout && cur.loadout) {
          const a = weaponSlotKeys(prev.loadout, cn);
          const b = weaponSlotKeys(cur.loadout, cn);
          if (!setsEqual(a, b)) loadoutStable = false;
        }
      }
    }
    // END snapshot's loadout, null unless both endpoints captured one
    const loadout = prev.loadout !== null && cur.loadout !== null ? cur.loadout : null;

    // pure-map: attributed segments overlapping [prev, cur) span exactly one map
    const winStart = prev.fetchedAt.getTime() / 1000;
    const winEnd = cur.fetchedAt.getTime() / 1000;
    const maps = new Set<string>();
    for (const sg of segs) {
      if (sg.startedAt < winEnd && sg.endedAt > winStart) maps.add(sg.map);
    }
    const pureMap = maps.size === 1;
    const map = pureMap ? [...maps][0]! : null;

    out.push({
      steamid,
      startedAt: prev.fetchedAt.getTime(),
      endedAt: cur.fetchedAt.getTime(),
      playtimeDeltaSec,
      reset,
      uploadLag: !reset && playtimeDeltaSec === 0,
      pureMap,
      pureClass: positiveClasses === 1,
      map,
      classDeltas,
      statDeltas,
      loadout,
      loadoutStable,
    });
  }
  return out;
}

/** jsonb may arrive parsed or as text depending on the driver */
const asJson = (v: unknown): unknown => (typeof v === "string" ? JSON.parse(v) : v);

/** comma-joined steamids for `in (select unnest(string_to_array($1, ',')))`;
 * steamids are digit strings, so no escaping is needed */
const idList = (ids: string[]): string => ids.join(",");

/** snapshots (ascending) + attributed segments for a group of players */
async function loadPlayers(
  ids: string[],
): Promise<{ snaps: Map<string, Snap[]>; segs: Map<string, AttrSeg[]> }> {
  const snapRows = (await bulk.unsafe(
    `select steamid, (extract(epoch from fetched_at) * 1000)::float8 as ms, payload, loadout
     from player_stat_snapshots
     where steamid in (select unnest(string_to_array($1, ',')))
       and fetched_at > now() - make_interval(days => ${WINDOW_LOOKBACK_DAYS})
     order by steamid, fetched_at asc`,
    [idList(ids)],
  )) as { steamid: string; ms: number | string; payload: unknown; loadout: unknown }[];
  const snaps = new Map<string, Snap[]>();
  for (const r of snapRows) {
    let list = snaps.get(r.steamid);
    if (!list) {
      list = [];
      snaps.set(r.steamid, list);
    }
    list.push({
      fetchedAt: new Date(Number(r.ms)),
      classStats: classStatsFromPayload(asJson(r.payload)),
      loadout: parseLoadout(asJson(r.loadout)),
    });
  }

  const segRows = (await bulk.unsafe(
    `select sa.steamid, extract(epoch from ms.started_at)::float8 as s,
            extract(epoch from ms.ended_at)::float8 as e, ms.map
     from segment_attributions sa
     join match_segments ms on ms.id = sa.segment_id
     where sa.steamid in (select unnest(string_to_array($1, ',')))`,
    [idList(ids)],
  )) as { steamid: string; s: number | string; e: number | string; map: string }[];
  const segs = new Map<string, AttrSeg[]>();
  for (const r of segRows) {
    let list = segs.get(r.steamid);
    if (!list) {
      list = [];
      segs.set(r.steamid, list);
    }
    list.push({ startedAt: num(r.s), endedAt: num(r.e), map: String(r.map) });
  }
  return { snaps, segs };
}

/** VALUES list for a batch of window rows (explicit casts fix the types) */
function valuesSql(rows: WindowRow[]): SQL {
  return sql.join(
    rows.map(
      (r) => sql`(${r.steamid}::text,
        to_timestamp(${r.startedAt}::float8 / 1000), to_timestamp(${r.endedAt}::float8 / 1000),
        ${r.playtimeDeltaSec}::int, ${r.reset}::boolean, ${r.uploadLag}::boolean,
        ${r.pureMap}::boolean, ${r.pureClass}::boolean, ${r.map}::text,
        ${JSON.stringify(r.classDeltas)}::jsonb, ${JSON.stringify(r.statDeltas)}::jsonb,
        ${r.loadout === null ? null : JSON.stringify(r.loadout)}::jsonb, ${r.loadoutStable}::boolean)`,
    ),
    sql`, `,
  );
}

const V_COLS = sql`v(steamid, started_at, ended_at, playtime_delta_sec, reset, upload_lag,
  pure_map, pure_class, map, class_deltas, stat_deltas, loadout, loadout_stable)`;

/** content columns compared to decide whether a row actually changed */
const W_CONTENT = sql`(w.playtime_delta_sec, w.reset, w.upload_lag, w.pure_map, w.pure_class,
  w.map, w.class_deltas, w.stat_deltas, w.loadout, w.loadout_stable)`;
const V_CONTENT = sql`(v.playtime_delta_sec, v.reset, v.upload_lag, v.pure_map, v.pure_class,
  v.map, v.class_deltas, v.stat_deltas, v.loadout, v.loadout_stable)`;

interface WriteResult {
  inserted: number;
  updated: number;
  /** a written row can move map_class_playtime: a new pure-map row, or an
   * update (which may have changed a previously pure-map row) */
  affectsMap: boolean;
}

/**
 * Upsert one batch, rewriting only rows whose content changed. In DRY_RUN the
 * same VALUES are compared against stat_windows instead (read-only).
 */
async function writeWindows(rows: WindowRow[]): Promise<WriteResult> {
  if (rows.length === 0) return { inserted: 0, updated: 0, affectsMap: false };
  if (DRY_RUN) {
    const [r] = (await db.execute(sql`
      select count(*) filter (where w.id is null)::int as inserted,
             count(*) filter (where w.id is not null
               and ${W_CONTENT} is distinct from ${V_CONTENT})::int as updated,
             coalesce(bool_or((w.id is null and v.pure_map)
               or (w.id is not null and ${W_CONTENT} is distinct from ${V_CONTENT})), false)
               as affects_map
      from (values ${valuesSql(rows)}) as ${V_COLS}
      left join stat_windows w
        on w.steamid = v.steamid and w.started_at = v.started_at and w.ended_at = v.ended_at
    `)) as unknown as { inserted: number; updated: number; affects_map: boolean }[];
    return {
      inserted: Number(r?.inserted ?? 0),
      updated: Number(r?.updated ?? 0),
      affectsMap: r?.affects_map === true,
    };
  }
  const ret = (await db.execute(sql`
    insert into stat_windows
      (steamid, started_at, ended_at, playtime_delta_sec, reset, upload_lag, pure_map,
       pure_class, map, class_deltas, stat_deltas, loadout, loadout_stable, computed_at)
    select v.*, now() from (values ${valuesSql(rows)}) as ${V_COLS}
    on conflict (steamid, started_at, ended_at) do update set
      playtime_delta_sec = excluded.playtime_delta_sec, reset = excluded.reset,
      upload_lag = excluded.upload_lag, pure_map = excluded.pure_map,
      pure_class = excluded.pure_class, map = excluded.map,
      class_deltas = excluded.class_deltas, stat_deltas = excluded.stat_deltas,
      loadout = excluded.loadout, loadout_stable = excluded.loadout_stable,
      computed_at = excluded.computed_at
    where (stat_windows.playtime_delta_sec, stat_windows.reset, stat_windows.upload_lag,
           stat_windows.pure_map, stat_windows.pure_class, stat_windows.map,
           stat_windows.class_deltas, stat_windows.stat_deltas, stat_windows.loadout,
           stat_windows.loadout_stable)
      is distinct from
          (excluded.playtime_delta_sec, excluded.reset, excluded.upload_lag,
           excluded.pure_map, excluded.pure_class, excluded.map,
           excluded.class_deltas, excluded.stat_deltas, excluded.loadout,
           excluded.loadout_stable)
    returning (xmax = 0) as inserted, pure_map
  `)) as unknown as { inserted: boolean; pure_map: boolean }[];
  let inserted = 0;
  let affectsMap = false;
  for (const r of ret) {
    if (r.inserted) inserted += 1;
    if (r.pure_map || !r.inserted) affectsMap = true;
  }
  return { inserted, updated: ret.length - inserted, affectsMap };
}

/** players with >=2 snapshots in the lookback (the old every-pass set) */
async function allEligiblePlayers(): Promise<string[]> {
  const rows = (await bulk.unsafe(`
    select steamid
    from player_stat_snapshots
    where fetched_at > now() - make_interval(days => ${WINDOW_LOOKBACK_DAYS})
    group by steamid
    having count(*) >= 2
  `)) as { steamid: string }[];
  return rows.map((r) => r.steamid);
}

/**
 * Players whose windows can have changed: a snapshot newer than their latest
 * stat window (data-derived, so restart-safe and immune to fetched_at-vs-commit
 * races), or an attribution written since `attributedSince`.
 */
async function changedPlayers(attributedSince: Date): Promise<string[]> {
  const rows = (await bulk.unsafe(
    `
    select t.steamid
    from (
      select steamid, max(fetched_at) as mf
      from player_stat_snapshots
      where fetched_at > now() - make_interval(days => ${WINDOW_LOOKBACK_DAYS})
      group by steamid
      having count(*) >= 2
    ) t
    left join lateral (
      select max(w.ended_at) as me from stat_windows w where w.steamid = t.steamid
    ) w on true
    where w.me is null or t.mf > w.me
    union
    select distinct sa.steamid
    from segment_attributions sa
    where sa.computed_at > $1::timestamptz
  `,
    [attributedSince.toISOString()],
  )) as { steamid: string }[];
  return rows.map((r) => r.steamid);
}

interface BuildResult {
  players: number;
  windows: number;
  inserted: number;
  updated: number;
}

/**
 * Build/refresh stat_windows over the trailing WINDOW_LOOKBACK_DAYS for the
 * given players. A full pass covers ALL active players (not just attributed
 * ones) so window_perf covers the corpus; an un-attributed player's window just
 * carries no map. Each player's windows go out in ONE statement, so a player is
 * never half-written, which keeps the "newer than latest window" test exact.
 */
async function buildStatWindows(steamids: string[], label: string): Promise<BuildResult> {
  const res: BuildResult = { players: steamids.length, windows: 0, inserted: 0, updated: 0 };
  let batch: WindowRow[] = [];
  const flush = async () => {
    const w = await writeWindows(batch);
    res.inserted += w.inserted;
    res.updated += w.updated;
    // set immediately so a later failure in this pass still forces a rebuild
    if (w.affectsMap) mapDirty = true;
    batch = [];
  };
  for (let i = 0; i < steamids.length; i += PLAYERS_PER_READ) {
    const ids = steamids.slice(i, i + PLAYERS_PER_READ);
    const { snaps, segs } = await loadPlayers(ids);
    for (const steamid of ids) {
      const ps = snaps.get(steamid);
      if (!ps || ps.length < 2) continue;
      const rows = windowsForPlayer(steamid, ps, segs.get(steamid) ?? []);
      // flush BEFORE a player that would overflow the batch: players never split
      if (batch.length > 0 && batch.length + rows.length > ROWS_PER_WRITE) await flush();
      batch.push(...rows);
      res.windows += rows.length;
    }
  }
  await flush();
  console.log(
    `attributor: ${label} stat windows: ${res.players} players, ${res.windows} windows computed, ` +
      `${res.inserted} inserted, ${res.updated} updated` +
      (DRY_RUN ? " (DRY RUN: would-write counts, nothing written)" : ""),
  );
  return res;
}

/**
 * Rebuild map_class_playtime from pure-map, non-reset windows: sum each class's
 * playtime delta into (map, class). Delete+insert in one transaction so a reader
 * never sees a half-rebuilt table (mirrors weapon_class_stats).
 */
async function rebuildMapClassPlaytime(): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`delete from map_class_playtime`);
    await tx.execute(sql`
      insert into map_class_playtime (map, class_num, playtime_seconds, windows, players, computed_at)
      select w.map,
        (kv.key)::smallint as class_num,
        sum((kv.value)::bigint)::bigint as playtime_seconds,
        count(*)::int as windows,
        count(distinct w.steamid)::int as players,
        now()
      from stat_windows w
      cross join lateral jsonb_each_text(w.class_deltas) kv
      where w.pure_map = true and w.reset = false and w.map is not null
        and (kv.value)::bigint > 0
      group by w.map, class_num
    `);
  });
  console.log("attributor: map_class_playtime rebuilt");
}

/** map_class_playtime only depends on stat_windows: rebuild when a pass wrote a
 * row that can move it (and once on start) */
let mapDirty = true;
let lastFullAt = 0;
/** DB time at the start of the last pass whose windows were built OK */
let lastPassStartedAt: Date | null = null;

async function dbNow(): Promise<Date> {
  const [r] = (await db.execute(sql`select now() as now`)) as unknown as { now: string | Date }[];
  return new Date(r!.now);
}

const rssMb = (): number => Math.round(process.memoryUsage().rss / 1e6);

/**
 * One attributor pass. DRY_RUN runs this same control flow (full on the first
 * pass, incremental afterwards off the in-memory watermark); only the writes are
 * swapped for read-only comparisons, and attribution scoring is skipped.
 * TODO(presence): player_presence (migration 0018) can corroborate attribution
 * and pure-map windows once the presence sampler has history; not wired in yet.
 */
async function pass(): Promise<void> {
  const passStartedAt = await dbNow();
  if (!DRY_RUN) await attributeParticipants();

  const full = lastPassStartedAt === null || Date.now() - lastFullAt >= FULL_RECOMPUTE_EVERY_MS;
  const t0 = Date.now();
  if (full) {
    await buildStatWindows(await allEligiblePlayers(), "full");
    lastFullAt = Date.now();
  } else {
    const since = new Date(lastPassStartedAt!.getTime() - ATTRIBUTION_WATERMARK_MARGIN_MS);
    await buildStatWindows(await changedPlayers(since), "incremental");
  }
  console.log(
    `attributor: ${full ? "full" : "incremental"} window build took ${Date.now() - t0}ms (rss ${rssMb()}MB)`,
  );
  lastPassStartedAt = passStartedAt;

  if (mapDirty) {
    if (DRY_RUN) console.log("attributor: map_class_playtime WOULD rebuild (dry run)");
    else await rebuildMapClassPlaytime();
    mapDirty = false;
  } else {
    console.log("attributor: map_class_playtime inputs unchanged, rebuild skipped");
  }
}

async function main(): Promise<void> {
  console.log(
    `attributor started${DRY_RUN ? " (DRY RUN: computes + compares, writes nothing)" : ""}`,
  );
  for (let n = 1; ; n++) {
    const start = Date.now();
    try {
      await pass();
      console.log(`attributor pass ${n} done in ${Date.now() - start}ms (rss ${rssMb()}MB)`);
    } catch (err) {
      console.error("attributor run failed:", err);
    }
    if (DRY_RUN) {
      if (n >= DRY_RUN_PASSES) break;
      await Bun.sleep(DRY_RUN_SLEEP_MS);
      continue;
    }
    await Bun.sleep(INTERVAL_MS);
  }
  if (DRY_RUN) process.exit(0);
}

await main();

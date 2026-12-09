import { infiniteQueryOptions } from "@tanstack/react-query";
import { createServerFn } from "@tanstack/react-start";
import { chQuery, PERF_MIN_PLAYTIME_SECONDS } from "@trackertf/clickhouse";
import { schema } from "@trackertf/db";
import { inArray } from "drizzle-orm";
import { z } from "zod";
import { getCh } from "./ch.ts";
import { getDb } from "./db.ts";

/** min lifetime-minutes stops the experience slider snaps to (0 = everyone) */
export const HOURS_BUCKETS = [0, 6_000, 30_000, 60_000, 120_000, 240_000] as const;

/** snap an arbitrary URL value onto the nearest slider stop */
const snapTo = (buckets: readonly number[]) => (v: number) =>
  buckets.reduce((best, b) => (Math.abs(b - v) < Math.abs(best - v) ? b : best));

/**
 * Metric whitelist. `expr` is raw SQL over the joined `player_class` row `p`
 * (fixed strings, never user input) so it is safe to inline. Formulas mirror
 * the crawler's recomputeWeaponStats (`::real * 60 / playtime_seconds` etc.),
 * extended with the per-hour variants.
 *
 * `cap` is a hard per-player sanity ceiling for the rate — a backstop against
 * farming servers (idle/bot servers push lifetime kills/hr into the tens of
 * thousands, e.g. an observed 28,062 kills/hr). Any single player whose rate
 * exceeds `cap` is dropped from the sample entirely. The caps are set an order
 * of magnitude above what a real elite casual player sustains over their whole
 * lifetime, so legitimate outliers survive and only physically-impossible farm
 * values are cut. The primary robustness comes from aggregating with the MEDIAN
 * rather than the mean (see queryItems/queryCombos) — the cap only guards the
 * degenerate case of a weapon equipped predominantly by farmers.
 */
export const METRICS = {
  points_hr: {
    label: "Points/hr",
    unit: "pts/hr",
    expr: "toFloat64(p.points_scored) * 3600 / p.playtime_seconds",
    sessionExpr: "toFloat64(w.points) * 3600 / w.playtime_sec",
    cap: 5_000,
  },
  points_min: {
    label: "Points/min",
    unit: "pts/min",
    expr: "toFloat64(p.points_scored) * 60 / p.playtime_seconds",
    sessionExpr: "toFloat64(w.points) * 60 / w.playtime_sec",
    cap: 100,
  },
  kills_hr: {
    label: "Kills/hr",
    unit: "kills/hr",
    expr: "toFloat64(p.kills) * 3600 / p.playtime_seconds",
    sessionExpr: "toFloat64(w.kills) * 3600 / w.playtime_sec",
    cap: 500,
  },
  damage_min: {
    label: "Damage/min",
    unit: "dmg/min",
    expr: "toFloat64(p.damage_dealt) * 60 / p.playtime_seconds",
    sessionExpr: "toFloat64(w.damage) * 60 / w.playtime_sec",
    cap: 10_000,
  },
  assists_hr: {
    label: "Assists/hr",
    unit: "ast/hr",
    expr: "toFloat64(p.kill_assists) * 3600 / p.playtime_seconds",
    sessionExpr: "toFloat64(w.assists) * 3600 / w.playtime_sec",
    cap: 500,
  },
  captures_hr: {
    label: "Captures/hr",
    unit: "caps/hr",
    expr: "toFloat64(p.captures) * 3600 / p.playtime_seconds",
    sessionExpr: "toFloat64(w.captures) * 3600 / w.playtime_sec",
    cap: 500,
  },
  dominations_hr: {
    label: "Dominations/hr",
    unit: "doms/hr",
    expr: "toFloat64(p.dominations) * 3600 / p.playtime_seconds",
    sessionExpr: "toFloat64(w.dominations) * 3600 / w.playtime_sec",
    cap: 500,
  },
} as const;

export type MetricKey = keyof typeof METRICS;
const METRIC_KEYS = Object.keys(METRICS) as [MetricKey, ...MetricKey[]];

export const SUBJECTS = ["items", "combo2", "combo3"] as const;
export type Subject = (typeof SUBJECTS)[number];

export const SOURCES = ["lifetime", "session"] as const;
export type Source = (typeof SOURCES)[number];

/** Every performance-page filter lives in the URL — this schema is the contract. */
export const performanceFiltersSchema = z.object({
  /** items = single weapon group; combo2/combo3 = 2/3-weapon loadouts */
  subject: z.enum(SUBJECTS).catch("items").default("items"),
  /**
   * lifetime = correlational, over a player's whole-career per-class rates (the
   * styletf model). session = causal-leaning, over window_perf deltas measured
   * while the weapon set was equipped (forward-accruing, thin until data builds).
   */
  source: z.enum(SOURCES).catch("lifetime").default("lifetime"),
  /** which averaged metric to rank by */
  metric: z.enum(METRIC_KEYS).catch("points_hr").default("points_hr"),
  /** -1 = overall (all classes), 1-9 = Web API class number */
  class: z.number().int().min(-1).max(9).catch(-1).default(-1),
  /**
   * -1 = all weapon slots; 0=Primary 1=Secondary 2=Melee 6=Watch (spy sapper
   * folds into Secondary).
   * (3/5 are PDA/builder — already excluded — so aren't offered.) Applies only
   * to subject:items; combos span slots and ignore it.
   */
  slot: z.number().int().min(-1).max(6).catch(-1).default(-1),
  /** min lifetime minutes played, snapped to HOURS_BUCKETS */
  minutes: z.number().int().nonnegative().catch(0).default(0).transform(snapTo(HOURS_BUCKETS)),
  /**
   * combine reskins (default) folds cosmetic variants into one weapon group via
   * cgid; false splits them out per real defindex. Only affects `subject:items`
   * — combos always merge (un-merging needs a per-weapon-defindex CH column).
   */
  reskins: z.boolean().catch(true).default(true),
});
export type PerformanceFilters = z.infer<typeof performanceFiltersSchema>;

const performancePageSchema = performanceFiltersSchema.extend({
  offset: z.number().int().nonnegative().catch(0).default(0),
});

export interface PerfItemInfo {
  defindex: number;
  name: string | null;
  itemName: string | null;
  imageUrl: string | null;
  slot: string | null;
}

export interface PerfRow {
  /** stable react key: the member cgids joined */
  key: string;
  /** resolved item info per combo member (1 for items, 2-3 for combos) */
  members: PerfItemInfo[];
  /** averaged metric value over the equippers */
  value: number;
  /** distinct players in the sample */
  players: number;
  /** their mean playtime on the class, in hours */
  avgHours: number;
}

export interface PerfPage {
  rows: PerfRow[];
  /** offset of the next page, or null when this was the last one */
  nextOffset: number | null;
}

const PAGE_SIZE = 50;
/** noise floor: >= 10h on the class (baked into the CH *_perf tables — see
 * PERF_MIN_PLAYTIME_SECONDS), >= 5 equippers per group */
const MIN_PLAYTIME_SECONDS = PERF_MIN_PLAYTIME_SECONDS;
const MIN_PLAYERS = 5;
/** session mode: a window must span >= 10 min of class playtime to carry signal,
 * and a weapon group needs >= 10h of measured window time across >= 5 players */
const MIN_WINDOW_SECONDS = 600;
const SESSION_MIN_PLAYTIME_SECONDS = 36_000;

/**
 * PDA/builder pseudo-items (~every player of a class "equips" them). Excluded
 * from both item and combo performance — the same set the usage page hides by
 * default — identified by schema name, not slot.
 */
const PDA_NAMES = [
  "TF_WEAPON_PDA_ENGINEER_BUILD",
  "TF_WEAPON_PDA_ENGINEER_DESTROY",
  "TF_WEAPON_PDA_SPY",
  "TF_WEAPON_BUILDER",
  "TF_WEAPON_BUILDER_SPY",
] as const;

let pdaGidsCache: Promise<number[]> | undefined;
/** Group ids (reskin_group ?? defindex, i.e. the cgid the CH tables store) of
 * every PDA/builder item, so they can be filtered out before aggregation.
 * Cached for the process; empty result is safe (`x NOT IN []` is always true). */
function fetchPdaGids(): Promise<number[]> {
  pdaGidsCache ??= getDb()
    .select({
      defindex: schema.itemSchema.defindex,
      reskinGroup: schema.itemSchema.reskinGroup,
    })
    .from(schema.itemSchema)
    .where(inArray(schema.itemSchema.name, [...PDA_NAMES]))
    .then((rows) => [...new Set(rows.map((r) => r.reskinGroup ?? r.defindex))]);
  return pdaGidsCache;
}

interface RawItemRow {
  /** grouping key: cgid when reskins merge, real defindex when split */
  id: number;
  value: number;
  players: number;
  avg_hours: number;
}

interface ComboAgg {
  members: number[];
  value: number;
  players: number;
  avg_hours: number;
}

/** placeholder info for a defindex missing from item_schema */
const fallbackInfo = (d: number): PerfItemInfo => ({
  defindex: d,
  name: null,
  itemName: null,
  imageUrl: null,
  slot: null,
});

/** class filter is a fixed integer once validated — bound as a CH param */
function classClause(cls: number, col: string): string {
  return cls === -1 ? "" : `and ${col} = {class:UInt8}`;
}

function baseParams(
  filters: PerformanceFilters,
  offset: number,
  pdaGids: number[],
): Record<string, unknown> {
  return {
    minPlaytime: MIN_PLAYTIME_SECONDS,
    minMinutes: filters.minutes,
    minPlayers: MIN_PLAYERS,
    // session-only floors (harmless extra params for the lifetime queries)
    minWindowSec: MIN_WINDOW_SECONDS,
    minWindowPlaytime: SESSION_MIN_PLAYTIME_SECONDS,
    cap: METRICS[filters.metric].cap,
    limit: PAGE_SIZE + 1,
    offset,
    pdas: pdaGids,
    ...(filters.class === -1 ? {} : { class: filters.class }),
    ...(filters.slot === -1 ? {} : { slot: filters.slot }),
  };
}

/**
 * ITEM PERFORMANCE: for each weapon group on the selected class(es), the MEDIAN
 * of the chosen metric over the players who equip it. Median (not mean) is the
 * outlier defense — a handful of farming-server players can't drag it, whereas
 * they wrecked the old mean. A hard per-player `cap` additionally drops
 * physically-impossible farm rates before aggregation (see METRICS).
 *
 * Grouping key is `cgid` when reskins are combined (default) — cgid already
 * folds the pan family into per-class stock melees in the syncer — or the real
 * `defindex` when the user splits reskins out.
 */
async function queryItems(
  filters: PerformanceFilters,
  offset: number,
  pdaGids: number[],
): Promise<ComboAgg[]> {
  const metric = METRICS[filters.metric].expr;
  const params = baseParams(filters, offset, pdaGids);
  // fast: equipped_perf already carries the owner's player_class stats (`p`)
  // legacy: the original per-request equipped x player_class join
  const build = (from: string, e: string) => {
    const groupCol = filters.reskins ? `${e}.cgid` : `${e}.defindex`;
    return `select
       ${groupCol} as id,
       quantileExact(0.5)(${metric}) as value,
       toUInt32(count(distinct ${e}.steamid)) as players,
       avg(p.playtime_seconds) / 3600 as avg_hours
     from ${from}
     where ${filters.slot === -1 ? `${e}.slot <= 6` : `${e}.slot = {slot:Int8}`}
       and ${groupCol} not in {pdas:Array(UInt32)}
       and p.playtime_seconds >= {minPlaytime:UInt32}
       and p.lifetime_min >= {minMinutes:UInt32}
       and (${metric}) <= {cap:Float64}
       ${classClause(filters.class, `${e}.class_num`)}
     group by ${groupCol}
     having players >= {minPlayers:UInt32}
     order by value desc, id asc
     limit {limit:UInt32} offset {offset:UInt32}`;
  };
  const rows = await perfFactsOrLegacy(
    () => chQuery<RawItemRow>(getCh(), build("equipped_perf p", "p"), params),
    () =>
      chQuery<RawItemRow>(
        getCh(),
        build(
          "equipped e inner join player_class p on p.steamid = e.steamid and p.class_num = e.class_num",
          "e",
        ),
        params,
      ),
    offset,
  );
  return rows.map((r) => ({
    members: [r.id],
    value: r.value,
    players: r.players,
    avg_hours: r.avg_hours,
  }));
}

/**
 * Run a lifetime-performance query against the pre-joined *_perf tables,
 * falling back to the legacy per-request join when they're missing (web
 * deployed before the syncer that builds them) or still empty (syncer started
 * but its first pass hasn't filled them). An empty FIRST page is the only
 * ambiguous case; a genuinely empty result just costs one slower query.
 */
async function perfFactsOrLegacy<T>(
  fast: () => Promise<T[]>,
  legacy: () => Promise<T[]>,
  offset: number,
): Promise<T[]> {
  try {
    const rows = await fast();
    if (rows.length > 0 || offset > 0) return rows;
  } catch (err) {
    // @clickhouse/client's ClickHouseError carries code "60" / type
    // "UNKNOWN_TABLE"; the message reads "Unknown table expression identifier"
    const e = err as { code?: unknown; type?: unknown; message?: unknown };
    const missing =
      e?.code === "60" ||
      e?.type === "UNKNOWN_TABLE" ||
      /unknown table|UNKNOWN_TABLE|doesn't exist|does not exist/i.test(String(e?.message ?? err));
    if (!missing) throw err;
  }
  return legacy();
}

/**
 * COMBO PERFORMANCE: ARRAY JOIN a player's weapon_gids against itself to form
 * every 2- or 3-weapon combo they run, join to player_class, take the MEDIAN of
 * the metric over players who run that whole combo (same farm-proofing as
 * queryItems — median + per-player cap). The `a < b (< c)` guard keeps each
 * unordered combo once.
 *
 * Combos always reskin-merge: weapon_gids is a group-id array with no raw
 * defindexes, so there is nothing to split on.
 * TODO(reskin-unmerge combos): needs a weapon_defindex Array on the CH loadout
 * table (+ syncer populate + re-sync) before a split view is possible.
 */
async function queryCombos(
  filters: PerformanceFilters,
  offset: number,
  size: 2 | 3,
  pdaGids: number[],
): Promise<ComboAgg[]> {
  const metric = METRICS[filters.metric].expr;
  const members = size === 3 ? "[a, b, c]" : "[a, b]";
  const groupCols = size === 3 ? "a, b, c" : "a, b";
  // strict-ascending guard + drop combos formed out of a PDA/builder slot
  const letters = size === 3 ? ["a", "b", "c"] : ["a", "b"];
  const pdaFilter = letters.map((l) => `${l} not in {pdas:Array(UInt32)}`).join(" and ");
  const guard = `${size === 3 ? "a < b and b < c" : "a < b"} and ${pdaFilter}`;
  const orderCols = size === 3 ? "value desc, a asc, b asc, c asc" : "value desc, a asc, b asc";
  const params = baseParams(filters, offset, pdaGids);
  // `l` = the loadout rows; fast path is loadout_perf (stats pre-joined, so l
  // and p are the same row), legacy joins loadout x player_class
  const build = (from: string, l: string, join: string) => `select
       ${members} as members,
       quantileExact(0.5)(${metric}) as value,
       toUInt32(count(distinct ${l}.steamid)) as players,
       avg(p.playtime_seconds) / 3600 as avg_hours
     from ${from}
     ${letters.map((x) => `array join ${l}.weapon_gids as ${x}`).join("\n     ")}
     ${join}
     where ${guard}
       and p.playtime_seconds >= {minPlaytime:UInt32}
       and p.lifetime_min >= {minMinutes:UInt32}
       and (${metric}) <= {cap:Float64}
       ${classClause(filters.class, `${l}.class_num`)}
     group by ${groupCols}
     having players >= {minPlayers:UInt32}
     order by ${orderCols}
     limit {limit:UInt32} offset {offset:UInt32}`;
  return perfFactsOrLegacy(
    () => chQuery<ComboAgg>(getCh(), build("loadout_perf p", "p", ""), params),
    () =>
      chQuery<ComboAgg>(
        getCh(),
        build(
          "loadout l",
          "l",
          "inner join player_class p on p.steamid = l.steamid and p.class_num = l.class_num",
        ),
        params,
      ),
    offset,
  );
}

/**
 * SESSION PERFORMANCE: instead of a player's whole-career rate, aggregate over
 * window_perf — the per-stat deltas a player accrued while a STABLE weapon set
 * was equipped (loadout_stable = 1). ARRAY JOINs weapon_gids exactly like the
 * combo machinery (size 1 = single weapon = items; 2/3 = combos), takes the
 * MEDIAN of the per-window rate over windows (never sums raw counts across
 * windows — thin windows would dominate), with the same per-window metric cap.
 *
 * Extra gates vs lifetime: each window must span >= {minWindowSec} of class
 * playtime, and a group needs >= {minWindowPlaytime} of measured window seconds
 * across >= {minPlayers} distinct players. Forward-accruing: sparse until the
 * crawler has revisited players across changing loadouts. Slot/reskin filters
 * don't apply (weapon_gids are already slot<=6 cgids).
 */
async function querySession(
  filters: PerformanceFilters,
  offset: number,
  size: 1 | 2 | 3,
  pdaGids: number[],
): Promise<ComboAgg[]> {
  const metric = METRICS[filters.metric].sessionExpr;
  const letters = size === 3 ? ["a", "b", "c"] : size === 2 ? ["a", "b"] : ["a"];
  const joins = letters.map((l) => `array join w.weapon_gids as ${l}`).join("\n     ");
  const members = `[${letters.join(", ")}]`;
  const groupCols = letters.join(", ");
  // strict-ascending guard (multi-weapon only) + drop combos formed from a PDA
  const pdaFilter = letters.map((l) => `${l} not in {pdas:Array(UInt32)}`).join(" and ");
  const asc = size === 3 ? "a < b and b < c" : size === 2 ? "a < b" : null;
  const guard = [asc, pdaFilter].filter(Boolean).join(" and ");
  const orderCols = `value desc, ${letters.map((l) => `${l} asc`).join(", ")}`;
  const rows = await chQuery<ComboAgg>(
    getCh(),
    `select
       ${members} as members,
       quantileExact(0.5)(${metric}) as value,
       toUInt32(count(distinct w.steamid)) as players,
       sum(w.playtime_sec) / 3600 / toFloat64(count(distinct w.steamid)) as avg_hours
     from window_perf w
     ${joins}
     where ${guard}
       and w.loadout_stable = 1
       and w.playtime_sec >= {minWindowSec:UInt32}
       and w.lifetime_min >= {minMinutes:UInt32}
       and (${metric}) <= {cap:Float64}
       ${classClause(filters.class, "w.class_num")}
     group by ${groupCols}
     having sum(w.playtime_sec) >= {minWindowPlaytime:UInt64}
       and toUInt32(count(distinct w.steamid)) >= {minPlayers:UInt32}
     order by ${orderCols}
     limit {limit:UInt32} offset {offset:UInt32}`,
    baseParams(filters, offset, pdaGids),
  );
  return rows;
}

/** resolve cgid representative defindexes to item names/icons via Postgres */
async function resolveItems(defindexes: number[]): Promise<Map<number, PerfItemInfo>> {
  const map = new Map<number, PerfItemInfo>();
  if (defindexes.length === 0) return map;
  const rows = await getDb()
    .select({
      defindex: schema.itemSchema.defindex,
      name: schema.itemSchema.name,
      itemName: schema.itemSchema.itemName,
      imageUrl: schema.itemSchema.imageUrl,
      slot: schema.itemSchema.slot,
    })
    .from(schema.itemSchema)
    .where(inArray(schema.itemSchema.defindex, defindexes));
  for (const r of rows) map.set(r.defindex, r);
  return map;
}

export const fetchPerformance = createServerFn({ method: "GET" })
  .validator(performancePageSchema)
  .handler(async ({ data }): Promise<PerfPage> => {
    const { offset, ...filters } = data;
    const pdaGids = await fetchPdaGids();
    const size = filters.subject === "combo3" ? 3 : filters.subject === "combo2" ? 2 : 1;
    // over-fetch one row to learn whether another page exists
    const raw =
      filters.source === "session"
        ? await querySession(filters, offset, size, pdaGids)
        : filters.subject === "items"
          ? await queryItems(filters, offset, pdaGids)
          : await queryCombos(filters, offset, size === 3 ? 3 : 2, pdaGids);
    const page = raw.slice(0, PAGE_SIZE);

    const ids = [...new Set(page.flatMap((r) => r.members))];
    const info = await resolveItems(ids);

    const rows: PerfRow[] = page.map((r) => ({
      key: r.members.join("-"),
      members: r.members.map((d) => info.get(d) ?? fallbackInfo(d)),
      value: r.value,
      players: r.players,
      avgHours: r.avg_hours,
    }));

    return {
      rows,
      nextOffset: raw.length > PAGE_SIZE ? offset + PAGE_SIZE : null,
    };
  });

export const performanceInfiniteQueryOptions = (filters: PerformanceFilters) =>
  infiniteQueryOptions({
    queryKey: ["performance", filters],
    queryFn: ({ pageParam }) => fetchPerformance({ data: { ...filters, offset: pageParam } }),
    initialPageParam: 0,
    getNextPageParam: (last) => last.nextOffset,
  });

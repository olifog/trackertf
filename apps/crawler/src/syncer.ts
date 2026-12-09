/**
 * PG -> ClickHouse ETL. Every INTERVAL, rebuilds the analytics tables (equipped,
 * loadout, player_class, match_obs, window_perf) from Postgres into staging tables, then
 * atomically EXCHANGEs them into place. Postgres stays the source of truth;
 * ClickHouse serves the heavy analytical reads (usage, combos, deltas,
 * performance) with arbitrary experience thresholds at query time.
 *
 * MEMORY — read before touching. The syncer must never hold a table in JS:
 *  - The original full-load of equipped_items (~10M rows then, 28M+ now) hit
 *    10.6GB RSS on 2026-09-03, thrashed the whole box for 17h and got
 *    OOM-killed (see docker-compose mem_limit).
 *  - postgres.js 3.x (3.4.9 and 3.4.10) under Bun 1.3.14 RETAINS result rows:
 *    ~85-140MB per 1M rows streamed, with cursors AND with plain paged
 *    queries, even after Bun.gc(true) (measured on the box 2026-12-07). Fine
 *    for services that read a few rows; fatal here. So this file uses Bun's
 *    native SQL client, which held flat at ~150MB RSS over 32M rows.
 *  - Rows are pulled in key-range chunks (index-backed, ~4000 players or
 *    ~2000 segments per chunk) and flushed to ClickHouse per chunk. Peak JS
 *    memory is one chunk. Loadouts are folded inside ClickHouse.
 */
import { applySchema, createChFromEnv } from "@trackertf/clickhouse";
import { CH_SCHEMA, PERF_MIN_PLAYTIME_SECONDS } from "@trackertf/clickhouse/schema";
import { SQL } from "bun";

const DATABASE_URL = process.env["DATABASE_URL"];
if (!DATABASE_URL) throw new Error("DATABASE_URL is not set");
const pg = new SQL(DATABASE_URL, { prepare: false, max: 2 });
const ch = createChFromEnv();
const INTERVAL_MS = 15 * 60_000;
/** keys per chunk: players for steamid-keyed tables, segments for match_obs */
const PLAYERS_PER_CHUNK = 4000;
const SEGMENTS_PER_CHUNK = 2000;
/** buffered rows that trigger a ClickHouse insert */
const INSERT_ROWS = 100_000;

const rssMb = () => Math.round(process.memoryUsage().rss / 1e6);
const DEBUG = process.env["SYNC_DEBUG"] === "1";

/** class-aware pan-family remap → each class's stock melee (mirrors analyser) */
const PAN_REMAP = `case e.class_num
  when 1 then 0 when 4 then 1 when 7 then 2 when 2 then 3 when 8 then 4
  when 6 then 5 when 3 then 6 when 9 then 7 when 5 then 8
  else coalesce(s.reskin_group, e.defindex) end`;

/** cgid: reskin group, with the all-class pan family folded into class melee.
 * Expects equipped-like `e` (defindex, class_num) and item_schema `s`. */
const CGID = `case when coalesce(s.reskin_group, e.defindex)
              = (select coalesce(reskin_group, 264) from item_schema where defindex = 264)
         then ${PAN_REMAP}
         else coalesce(s.reskin_group, e.defindex) end`;

async function swap(name: string, fill: (staging: string) => Promise<unknown>): Promise<void> {
  const staging = `${name}_staging`;
  const def = CH_SCHEMA[name];
  if (!def) throw new Error(`no CH schema for ${name}`);
  await ch.command({ query: `DROP TABLE IF EXISTS ${staging}` });
  await ch.command({ query: `CREATE TABLE ${staging} ${def}` });
  await fill(staging);
  await ch.command({ query: `EXCHANGE TABLES ${name} AND ${staging}` });
  await ch.command({ query: `DROP TABLE IF EXISTS ${staging}` });
}

type Row = Record<string, unknown>;

/**
 * Bulk inserts go straight to ClickHouse's HTTP interface with Bun's native
 * fetch (one JSONEachRow body per flush). DDL/EXCHANGE and the in-CH loadout
 * fold use @clickhouse/client — they move no row data through JS.
 */
const CH_HTTP = (() => {
  const raw = process.env["CLICKHOUSE_URL"];
  if (!raw) throw new Error("CLICKHOUSE_URL is not set");
  const u = new URL(raw);
  const database = u.pathname.replace(/^\//, "") || "default";
  const auth = `Basic ${btoa(`${decodeURIComponent(u.username) || "default"}:${decodeURIComponent(u.password)}`)}`;
  return { base: `${u.protocol}//${u.host}/`, database, auth };
})();

async function chInsertJsonEachRow(table: string, rows: Row[]): Promise<void> {
  const params = new URLSearchParams({
    database: CH_HTTP.database,
    query: `INSERT INTO ${table} FORMAT JSONEachRow`,
  });
  let body = "";
  for (const r of rows) body += `${JSON.stringify(r)}\n`;
  const res = await fetch(`${CH_HTTP.base}?${params}`, {
    method: "POST",
    headers: { Authorization: CH_HTTP.auth },
    body,
  });
  const text = await res.text();
  if (!res.ok)
    throw new Error(
      `clickhouse insert into ${table} failed (${res.status}): ${text.slice(0, 500)}`,
    );
}

/**
 * Run one idempotent read/insert step, retrying transient failures. A sync is
 * ~10 minutes and ~1000 statements; on 2026-12-08/09 Bun's SQL client
 * occasionally saw ERR_POSTGRES_CONNECTION_CLOSED mid-sync, which used to throw
 * away the whole pass. Each chunk read and each ClickHouse flush can safely
 * re-run on its own: reads are pure, and a failed insert wrote nothing (one
 * HTTP request = one atomic insert).
 */
async function withRetry<T>(what: string, fn: () => Promise<T>, attempts = 4): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= attempts) throw err;
      const waitMs = 2000 * 2 ** (attempt - 1);
      const msg = err instanceof Error ? err.message.split("\n")[0] : String(err);
      console.warn(`  ${what}: attempt ${attempt} failed (${msg}); retrying in ${waitMs}ms`);
      await Bun.sleep(waitMs);
    }
  }
}

/**
 * Chunk boundaries: every `every`-th value of `col` in `table`, in index order
 * (as text so steamids and bigint ids travel the same way). Chunk i covers
 * [bounds[i], bounds[i+1]); the last chunk is open-ended. bounds[0] is the
 * minimum key, so nothing falls before it.
 */
async function boundaries(table: string, col: string, every: number): Promise<string[]> {
  const rows = (await withRetry(`boundaries ${table}`, () =>
    pg.unsafe(`
    select k from (
      select ${col}::text as k, row_number() over (order by ${col}) as rn from ${table}
    ) t where rn % ${every} = 1 order by rn`),
  )) as { k: string }[];
  return rows.map((r) => r.k);
}

/** builds the key predicate for one chunk; every keyed column gets the range so
 * the planner can drive each side of a join from its index */
type Range = (col: string) => string;

/**
 * Copy a chunked Postgres query into a ClickHouse table. `query(range)` must
 * apply range(col) to its key column(s); `$1`/`$2` are the chunk bounds, cast
 * to `keyType`.
 */
async function copyChunked(
  table: string,
  bounds: string[],
  keyType: "text" | "bigint",
  query: (range: Range) => string,
  mapRow: (r: Row) => Row = (r) => r,
): Promise<number> {
  const bounded = query((c) => `${c} >= $1::${keyType} and ${c} < $2::${keyType}`);
  const openEnded = query((c) => `${c} >= $1::${keyType}`);
  let buf: Row[] = [];
  let total = 0;
  const flush = async () => {
    if (buf.length === 0) return;
    const rows = buf;
    await withRetry(`insert ${table}`, () => chInsertJsonEachRow(table, rows));
    total += buf.length;
    buf = [];
  };
  for (let i = 0; i < bounds.length; i++) {
    const lo = bounds[i];
    const hi = bounds[i + 1];
    const rows = (await withRetry(`${table} chunk ${i}`, () =>
      hi === undefined ? pg.unsafe(openEnded, [lo]) : pg.unsafe(bounded, [lo, hi]),
    )) as Row[];
    for (const r of rows) buf.push(mapRow(r));
    if (buf.length >= INSERT_ROWS) await flush();
    if (DEBUG && i % 20 === 0)
      console.log(`  ${table}: chunk ${i}/${bounds.length}, ${total} rows, rss ${rssMb()}MB`);
  }
  await flush();
  console.log(`  ${table.replace(/_staging$/, "")}: ${total} rows (rss ${rssMb()}MB)`);
  return total;
}

async function syncEquipped(playerBounds: string[]): Promise<void> {
  await swap("equipped", (staging) =>
    copyChunked(
      staging,
      playerBounds,
      "text",
      (range) => `
  select e.steamid::text as steamid, e.class_num, e.slot, e.defindex,
         coalesce(s.reskin_group, e.defindex) as gid,
         ${CGID} as cgid,
         e.quality, e.strange_kills, e.renamed,
         coalesce(p.tf2_minutes, 0) as lifetime_min,
         coalesce(p.tf2_minutes_2wk, 0) as active_2wk_min
  from equipped_items e
  join players p on p.steamid = e.steamid and p.items_status = 'ok'
    and coalesce(p.botness, 0) < 0.5
  left join item_schema s on s.defindex = e.defindex
  where ${range("e.steamid")} and ${range("p.steamid")}`,
      // pg boolean → CH UInt8 (JSONEachRow accepts true/false for UInt8, but be explicit)
      (r) => ({ ...r, renamed: r["renamed"] ? 1 : 0 }),
    ),
  );

  // per-(player,class) loadout arrays for combo queries, folded from the fresh
  // `equipped` inside ClickHouse (was a JS Map over every row)
  await swap("loadout", async (staging) => {
    await ch.command({
      query: `
        INSERT INTO ${staging}
          (steamid, class_num, weapon_gids, all_gids, lifetime_min, active_2wk_min)
        SELECT steamid, class_num,
               arraySort(groupUniqArrayIf(cgid, slot <= 6)),
               arraySort(groupUniqArrayIf(cgid, slot <= 7)),
               any(lifetime_min), any(active_2wk_min)
        FROM equipped
        GROUP BY steamid, class_num`,
      // 1.76GB peak on 31M rows (2026-12-07); clickhouse has a 4g mem_limit, so
      // spill the aggregation to disk past 1GB rather than fail as data grows
      clickhouse_settings: { max_bytes_before_external_group_by: "1000000000" },
    });
  });
}

async function syncPlayerClass(playerBounds: string[]): Promise<void> {
  await swap("player_class", (staging) =>
    copyChunked(
      staging,
      playerBounds,
      "text",
      (range) => `
    select c.steamid::text as steamid, c.class_num, c.playtime_seconds, c.kills,
           c.kill_assists, c.damage_dealt, c.points_scored, c.dominations,
           c.captures, c.defenses,
           coalesce(p.tf2_minutes, 0) as lifetime_min,
           coalesce(p.tf2_minutes_2wk, 0) as active_2wk_min
    from player_class_stats c
    join players p on p.steamid = c.steamid and p.stats_status = 'ok'
      and coalesce(p.botness, 0) < 0.5
    where ${range("c.steamid")} and ${range("p.steamid")}
  `,
    ),
  );
}

/** per-class lifetime stat columns carried onto the perf fact tables */
const PERF_STAT_COLS =
  "lifetime_min, playtime_seconds, kills, kill_assists, damage_dealt, points_scored, dominations, captures";

/**
 * Pre-joined /performance facts (see CH_SCHEMA.equipped_perf), built inside
 * ClickHouse from the just-swapped `equipped`/`loadout` + `player_class`, so the
 * web's median queries are single-table scans instead of a 31M x 3.25M join per
 * request. Right side is pre-filtered to the playtime floor (~1/3 of rows).
 */
async function syncPerfFacts(): Promise<void> {
  const pc = `(SELECT steamid, class_num, ${PERF_STAT_COLS} FROM player_class
               WHERE playtime_seconds >= ${PERF_MIN_PLAYTIME_SECONDS})`;
  const statSelect = PERF_STAT_COLS.split(", ")
    .map((c) => `p.${c}`)
    .join(", ");
  await swap("equipped_perf", async (staging) => {
    await ch.command({
      query: `
        INSERT INTO ${staging}
          (steamid, class_num, slot, defindex, cgid, ${PERF_STAT_COLS})
        SELECT e.steamid, e.class_num, e.slot, e.defindex, e.cgid, ${statSelect}
        FROM equipped e
        INNER JOIN ${pc} p ON p.steamid = e.steamid AND p.class_num = e.class_num
        WHERE e.slot <= 6`,
    });
  });
  await swap("loadout_perf", async (staging) => {
    await ch.command({
      query: `
        INSERT INTO ${staging} (steamid, class_num, weapon_gids, ${PERF_STAT_COLS})
        SELECT l.steamid, l.class_num, l.weapon_gids, ${statSelect}
        FROM loadout l
        INNER JOIN ${pc} p ON p.steamid = l.steamid AND p.class_num = l.class_num`,
    });
  });
}

async function syncMatchObs(): Promise<void> {
  const segmentBounds = await boundaries("match_segments", "id", SEGMENTS_PER_CHUNK);
  await swap("match_obs", (staging) =>
    copyChunked(
      staging,
      segmentBounds,
      "bigint",
      (range) => `
    select mp.segment_id::text as segment_id, ms.server_steamid::text as server_steamid,
           ms.map, ms.region, extract(epoch from ms.started_at)::bigint as started_at,
           mp.name,
           extract(epoch from mp.first_seen)::bigint as first_seen,
           extract(epoch from mp.last_seen)::bigint as last_seen,
           mp.first_score, mp.last_score, mp.max_score,
           mp.first_time_played, mp.last_time_played, mp.observations
    from match_participants mp
    join match_segments ms on ms.id = mp.segment_id
    where ${range("mp.segment_id")} and ${range("ms.id")}
  `,
    ),
  );
}

/**
 * Session performance facts: explode stat_windows' statDeltas per moved class,
 * fold the stored END loadout's slot<=6 weapons for that class into weapon_gids
 * (same PAN_REMAP/reskin_group cgid mapping as equipped), and carry the
 * per-window playtime (from class_deltas) + flags. Full rebuild each pass.
 */
async function syncWindowPerf(playerBounds: string[]): Promise<void> {
  await swap("window_perf", (staging) =>
    copyChunked(
      staging,
      playerBounds,
      "text",
      (range) => `
    select sw.steamid::text as steamid,
           (sd.key)::smallint as class_num,
           extract(epoch from sw.ended_at)::bigint as ended_at,
           coalesce((sw.class_deltas ->> sd.key)::int, 0) as playtime_sec,
           coalesce((sd.value ->> 'kills')::int, 0) as kills,
           coalesce((sd.value ->> 'assists')::int, 0) as assists,
           coalesce((sd.value ->> 'damage')::bigint, 0) as damage,
           coalesce((sd.value ->> 'points')::int, 0) as points,
           coalesce((sd.value ->> 'dominations')::int, 0) as dominations,
           coalesce((sd.value ->> 'captures')::int, 0) as captures,
           coalesce((sd.value ->> 'defenses')::int, 0) as defenses,
           coalesce(wg.weapon_gids, '{}'::int[]) as weapon_gids,
           case when sw.loadout_stable then 1 else 0 end as loadout_stable,
           case when sw.pure_class then 1 else 0 end as pure_class,
           case when sw.pure_map then 1 else 0 end as pure_map,
           coalesce(sw.map, '') as map,
           coalesce(p.tf2_minutes, 0) as lifetime_min,
           coalesce(p.tf2_minutes_2wk, 0) as active_2wk_min
    from stat_windows sw
    cross join lateral jsonb_each(sw.stat_deltas) as sd
    join players p on p.steamid = sw.steamid and coalesce(p.botness, 0) < 0.5
    left join lateral (
      select array_agg(distinct ${CGID} order by ${CGID}) as weapon_gids
      from jsonb_array_elements(sw.loadout) as tri
      cross join lateral (
        select (tri.value ->> 0)::int as defindex,
               (tri.value ->> 1)::int as class_num,
               (tri.value ->> 2)::int as slot
      ) e
      left join item_schema s on s.defindex = e.defindex
      where e.slot <= 6 and e.class_num = (sd.key)::int
    ) wg on true
    where sw.reset = false and sw.stat_deltas <> '{}'::jsonb and ${range("sw.steamid")} and ${range("p.steamid")}
  `,
      (r) => ({ ...r, weapon_gids: r["weapon_gids"] ?? [] }),
    ),
  );
}

async function syncAll(): Promise<void> {
  // one boundary scan over players (PK index) shared by the steamid-keyed copies
  const playerBounds = await boundaries("players", "steamid", PLAYERS_PER_CHUNK);
  await syncEquipped(playerBounds);
  await syncPlayerClass(playerBounds);
  await syncPerfFacts();
  await syncMatchObs();
  await syncWindowPerf(playerBounds);
}

async function main(): Promise<void> {
  console.log("syncer started");
  await applySchema(ch);
  for (;;) {
    const start = Date.now();
    try {
      await syncAll();
      console.log(`clickhouse sync complete in ${Date.now() - start}ms`);
    } catch (err) {
      console.error("syncer run failed:", err);
    }
    await Bun.sleep(INTERVAL_MS);
  }
}

await main();

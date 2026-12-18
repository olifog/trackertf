/**
 * Recomputes usage_stats from equipped_items for every filter combination:
 * 20 populations (total-hours × 2-week-activity buckets) × all class/slot
 * rollups × merge modes. Replaces styletf's 400-combo Mongo cartesian product
 * with one SQL pass per population.
 */
import { createDbFromEnv } from "@trackertf/db";
import {
  BOARD_MAP,
  LEADERBOARD_SIZE,
  leaderboardCushionFailSql,
  leaderboardFallbackSql,
  leaderboardMetaSelectSql,
  leaderboardRankedSql,
  rankMetaSelectSql,
  rankPopSelectSql,
} from "@trackertf/db/boards";
import { sql } from "drizzle-orm";
import { usageStatsStatements } from "./usageSql.ts";

const db = createDbFromEnv();
/**
 * Sleep between passes (the pass itself is ~18 min on the Nov 2026 corpus, so
 * a cycle is pass + this). 60 min, not 15: data freshness is bounded by crawl
 * recency anyway (~2% of the corpus recrawled per day), and at 15 min the
 * analyser alone kept RDS busy ~54% of the time.
 */
const INTERVAL_MS = 60 * 60_000;

/**
 * work_mem for the analyser's heavy aggregates/sorts, set per transaction
 * (`set local`) so nothing else on the connection inherits it. RDS default is
 * 4MB, at which nearly every step spilled to disk (1-2GB temp per step). The
 * analyser runs one statement at a time with <=2 parallel workers, so peak is
 * a few hundred MB of a db.m6g.large's 8GB.
 */
const ANALYSER_WORK_MEM = "192MB";
const setWorkMem = sql.raw(`set local work_mem = '${ANALYSER_WORK_MEM}'`);

/**
 * Per-player "botness" float in [0,1] written to players.botness, recomputed
 * every pass from player_class_stats (rates, playtime, hack markers) and
 * equipped_items (zero-effort loadout tell). Excludes junk accounts — idle
 * bots, stat-hackers, corrupted profiles — from usage aggregates and
 * leaderboards. Full derivation + measured thresholds in docs/botness-signals.md.
 *
 * Runs BEFORE recompute()/recomputeWeaponStats()/recomputeLeaderboards() so
 * those passes read this run's freshly-written scores (same-pass consistency).
 * Only players with class stats are scored; players without stay NULL = included
 * (absence of evidence is not a flag).
 *
 * Signals: (1) impossible per-class rates, (2) hack-marker saturation values,
 * (3) impossible playtime ceilings, (4) idle shape (points-based, so real
 * medics aren't flagged), (5) all-stock weapon loadout across engaged classes
 * (fraction of weapon slots left on the default item, gated on real per-class
 * playtime), (6) idle-engagement: high lifetime hours but little actual class
 * playtime (the classic idle-server / afk-farm tell). Hard flags (1/2/3 at their
 * impossible caps) force 1.0; the rest are graded sub-scores combined via a
 * weighted noisy-OR (w: rate .9, time .8, idle .9, stock .6, engage .6). Cutoff
 * for exclusion is botness >= 0.5 — a near-total stock loadout, or a low-effort
 * loadout paired with any idle signal, now clears it.
 */
async function recomputeBotness(): Promise<void> {
  // NO raised work_mem here: measured in both orders (2026-12-09), the botness
  // scorer takes 109-122s at 192MB vs 64s at the 4MB default, so the bigger
  // budget picks a worse plan for this query. The other steps keep it.
  await db.transaction(async (tx) => {
    await tx.execute(sql`
    with class_agg as (
      select
        c.steamid,
        max(coalesce(pp.tf2_minutes, 0)) as lifetime_min,
        sum(c.playtime_seconds) as total_secs,
        max(c.playtime_seconds) as max_class_secs,
        -- hack-marker saturation: INT32 max (2^31-1) or the ~1e9 offset
        max(case when c.kills >= 1000000000 or c.kills = 2147483647
                   or c.points_scored >= 1000000000 or c.points_scored = 2147483647
                   or c.damage_dealt >= 1000000000 or c.damage_dealt = 2147483647
                   or c.kill_assists >= 1000000000 or c.kill_assists = 2147483647
              then 1 else 0 end) as hack,
        -- physically-impossible per-class rate (>= 1h denominator)
        max(case when c.playtime_seconds >= 3600 and (
                   c.kills::float8 * 3600 / c.playtime_seconds > 1500
                or c.damage_dealt::float8 * 60 / c.playtime_seconds > 3000
                or c.points_scored::float8 * 60 / c.playtime_seconds > 30)
              then 1 else 0 end) as rate_hard,
        -- graded rate suspicion: max over classes of the per-metric ramp from
        -- ~p99 up to the hard cap (kph 600->1500, dpm 700->3000, ppm 6->30)
        max(case when c.playtime_seconds >= 3600 then greatest(
                 least(greatest((c.kills::float8 * 3600 / c.playtime_seconds - 600) / 900, 0), 1),
                 least(greatest((c.damage_dealt::float8 * 60 / c.playtime_seconds - 700) / 2300, 0), 1),
                 least(greatest((c.points_scored::float8 * 60 / c.playtime_seconds - 6) / 24, 0), 1))
              else 0 end) as s_rate,
        -- idle shape: lowest points/hr among the player's 100h+ classes
        min(case when c.playtime_seconds >= 360000
              then c.points_scored::float8 * 3600 / c.playtime_seconds end) as min_pph_100h
      from player_class_stats c
      join players pp on pp.steamid = c.steamid
      group by c.steamid
    ),
    -- zero-effort loadout tell: fraction of WEAPON slots (primary/secondary/melee,
    -- slot 0/1/2) left on the stock item across classes the player has actually
    -- played (>=10h). Raw defindex, not gid — a reskin is still a deliberate
    -- choice. Stock weapon defindexes mirror parse.ts STOCK_ITEMS.
    stock_agg as (
      select e.steamid,
        count(distinct e.class_num) filter (where pcs.playtime_seconds >= 36000)::int as played_classes,
        count(*) filter (where pcs.playtime_seconds >= 36000)::int as weapon_slots,
        count(*) filter (where pcs.playtime_seconds >= 36000 and e.defindex in
          (0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,29,30,735))::int as stock_slots
      from equipped_items e
      join player_class_stats pcs on pcs.steamid = e.steamid and pcs.class_num = e.class_num
      where e.slot in (0, 1, 2)
      group by e.steamid
    )
    update players p set botness = sub.botness
    from (
      select ca.steamid,
        case
          when ca.hack = 1 or ca.rate_hard = 1
            or ca.total_secs > 30000 * 3600 or ca.max_class_secs > 30000 * 3600
            -- class-hours vs Steam-hours impossibility: class playtime only
            -- accrues while the game is running, so summed class stats can't
            -- exceed Steam's wall-clock playtime — unless the stats were
            -- inflated (idle/achievement-server plugins). Slack of 1.5x+2000h
            -- covers pre-2009 accounts whose class stats predate Steam hours
            -- tracking, and lifetime_min > 0 skips hidden-playtime profiles.
            or (ca.lifetime_min > 0
              and ca.total_secs > ca.lifetime_min * 60 * 1.5 + 2000 * 3600)
          then 1.0
          else 1 - (
            (1 - 0.9 * coalesce(ca.s_rate, 0))
            * (1 - 0.8 * least(greatest((ca.total_secs / 3600.0 - 15000) / 15000, 0), 1))
            * (1 - 0.9 * case when ca.min_pph_100h is not null
                 then least(greatest((5 - ca.min_pph_100h) / 3.0, 0), 1) else 0 end)
            -- (5) near-total stock loadout across 2+ engaged classes with real
            -- investment (>=300h). Fraction of weapon slots on default items.
            * (1 - 0.6 * case when ca.total_secs >= 300 * 3600
                 and coalesce(sa.played_classes, 0) >= 2 and coalesce(sa.weapon_slots, 0) > 0
                 then sa.stock_slots::float8 / sa.weapon_slots else 0 end)
            -- (6) idle-engagement: at 2000h+ lifetime, ramp on how little of that
            -- time shows up as actual class playtime (ratio 0.4 -> 0, 0.1 -> 1)
            * (1 - 0.6 * case when ca.lifetime_min >= 120000 and ca.total_secs > 0
                 and ca.lifetime_min * 60 > ca.total_secs
                 then least(greatest(
                   (0.4 - ca.total_secs::float8 / (ca.lifetime_min * 60)) / 0.3, 0), 1)
                 else 0 end)
          )
        end as botness
      from class_agg ca
      left join stock_agg sa on sa.steamid = ca.steamid
    ) sub
    where p.steamid = sub.steamid
      -- only write scores that changed. Compare AFTER the real cast the
      -- column applies (sub.botness is float8), or every row looks changed.
      -- Rewriting all ~370k scored players each pass was ~1B row updates
      -- since Aug (71% non-HOT, each touching the trigram GIN index).
      and p.botness is distinct from sub.botness::real
  `);

    // (7) zero-gameplay idlers — the trade-bot signature the pass above can't
    // see. The class_agg scorer only scores players WITH class stats, so a
    // 24/7 trading bot (50k lifetime hours, stats readable but EMPTY, botness
    // NULL = included) sailed straight onto the hours leaderboard; the top ~25
    // hours entries were all "Witch's Bot 25/8"-style traders. If we could READ
    // their stats (status ok/empty — NOT private, which proves nothing) and no
    // class shows a single second of playtime, then 100h+ of tf2_minutes is
    // pure idling: playing even one match uploads class stats. Runs AFTER the
    // main update so all-zero-playtime rows (which class_agg scores ~0) are
    // overwritten with the hard flag.
    await tx.execute(sql`
    update players p set botness = 1.0
    where coalesce(p.tf2_minutes, 0) >= 6000
      and p.botness is distinct from 1
      and p.stats_status in ('ok', 'empty')
      and not exists (
        select 1 from player_class_stats c
        where c.steamid = p.steamid and c.playtime_seconds > 0
      )
  `);
  });
}

/** usage_stats for all 20 populations from ONE scan of equipped_items
 * (usageSql.ts); delete+insert in one tx so readers keep the previous
 * snapshot until commit */
async function recompute(): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(setWorkMem);
    await tx.execute(sql`delete from usage_stats`);
    for (const stmt of usageStatsStatements("usage_stats")) {
      await tx.execute(sql.raw(stmt));
    }
  });
}

/**
 * Snapshot the default headline usage view (Any class · Any slot · all players ·
 * merged) into usage_stats_history, one row per group keyed on today's UTC date.
 * Runs every cycle and upserts, so the day's row holds its latest value; this
 * powers the /usage delta-compare feature. Additive — no backfill, history
 * accrues from first deploy. Only the headline slice is retained, so the table
 * stays ~one row per item per day rather than mirroring the full usage cube.
 */
async function recordUsageHistory(): Promise<void> {
  await db.execute(sql`
    insert into usage_stats_history (defindex, day, usage, count, sample_size)
    select defindex, timezone('UTC', now())::date, usage, count, sample_size
    from usage_stats
    where class_num = -1 and slot = -1 and active_minutes_2wk = 0
      and minutes_threshold = 0 and merge_reskins = true
    on conflict (defindex, day) do update
      set usage = excluded.usage,
          count = excluded.count,
          sample_size = excluded.sample_size
  `);
}

/** MEDIAN points/min, kills/hr, dmg/min of players equipping each weapon group
 * per class (10h+ on the class, weapons slots only, class-aware merge ids).
 * Median, not mean: a handful of farm/idle-server outliers drag a mean way up,
 * so the item page's per-class numbers were inflated and inconsistent with
 * /performance (which already uses a median). The DB columns keep their legacy
 * `avg_*` names but now hold medians (single writer here, single reader in
 * apps/web item.ts; the UI labels them "median"). */
async function recomputeWeaponStats(): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(setWorkMem);
    await tx.execute(sql`delete from weapon_class_stats`);
    await tx.execute(sql`
      insert into weapon_class_stats
        (defindex, class_num, players, avg_points_per_min, avg_kills_per_hour,
         avg_damage_per_min, computed_at)
      select
        case when coalesce(s.reskin_group, e.defindex) =
                  (select coalesce(reskin_group, 264) from item_schema where defindex = 264)
          then case e.class_num
            when 1 then 0 when 4 then 1 when 7 then 2 when 2 then 3 when 8 then 4
            when 6 then 5 when 3 then 6 when 9 then 7 when 5 then 8
            else coalesce(s.reskin_group, e.defindex) end
          else coalesce(s.reskin_group, e.defindex) end as gid,
        e.class_num,
        count(distinct e.steamid)::int,
        percentile_cont(0.5) within group (order by p.points_scored::real * 60 / p.playtime_seconds),
        percentile_cont(0.5) within group (order by p.kills::real * 3600 / p.playtime_seconds),
        percentile_cont(0.5) within group (order by p.damage_dealt::real * 60 / p.playtime_seconds),
        now()
      from equipped_items e
      join player_class_stats p on p.steamid = e.steamid and p.class_num = e.class_num
      join players pl on pl.steamid = e.steamid
      left join item_schema s on s.defindex = e.defindex
      where e.slot <= 6 and p.playtime_seconds >= 36000
        and coalesce(pl.botness, 0) < 0.5
      group by 1, 2
      having count(distinct e.steamid) >= 3
    `);
  });
}

/**
 * Equip counts per (defindex, quality) for the item page's variant panel —
 * one parallel seq scan here instead of a 15s+ aggregate per page view.
 * delete+insert in one tx so readers keep the previous snapshot until commit.
 */
async function recomputeItemQualityCounts(): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`delete from item_quality_counts`);
    await tx.execute(sql`
      insert into item_quality_counts (defindex, quality, count, computed_at)
      select defindex, quality, count(*)::int, now()
      from equipped_items
      group by defindex, quality
    `);
  });
}

/**
 * top-100 per board + per-board participant counts (percentile denominators),
 * DERIVED from the freshly built rank_pop_next/rank_meta_next instead of ~361
 * per-board scans of player_class_stats ⋈ players (see the exactness note
 * above leaderboardRankedSql in boards.ts). Boards whose rank cushion can't
 * prove the real-cast top 100 are recomputed exactly from rank_pop_next.
 */
async function recomputeLeaderboards(popTable: string, metaTable: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(setWorkMem);
    await tx.execute(
      sql.raw(`create temp table _lb_ranked on commit drop as ${leaderboardRankedSql(popTable)}`),
    );
    const failed = (
      (await tx.execute(sql.raw(leaderboardCushionFailSql("_lb_ranked")))) as unknown as {
        board_key: string;
      }[]
    ).map((r) => r.board_key);
    await tx.execute(sql`delete from leaderboard_entries`);
    await tx.execute(sql`delete from leaderboard_meta`);
    await tx.execute(sql`
      insert into leaderboard_entries (board_key, rank, steamid, value)
      select board_key, rn, steamid, v from _lb_ranked
      where rn <= ${LEADERBOARD_SIZE}
        and board_key <> all(${`{${failed.join(",")}}`}::text[])
    `);
    for (const key of failed) {
      const board = BOARD_MAP.get(key);
      if (!board) continue;
      await tx.execute(sql`
        insert into leaderboard_entries (board_key, rank, steamid, value)
        select ${key}, row_number() over (order by t.value desc, t.steamid), t.steamid, t.value
        from (${sql.raw(leaderboardFallbackSql(popTable, board))}) t
      `);
    }
    if (failed.length > 0) console.log(`leaderboards: ${failed.length} boards via exact fallback`);
    await tx.execute(
      sql.raw(
        `insert into leaderboard_meta (board_key, participants) ${leaderboardMetaSelectSql(metaTable)}`,
      ),
    );
  });
}

/**
 * Materializes per-player board ranks into rank_pop + rank_meta (see
 * rankPopSelectSql in boards.ts for the layout and the why). The build runs
 * against _next staging tables so readers never see a partial state; the swap
 * is a single transaction of renames. web_ro's SELECT grant is re-applied
 * inside the swap because the tables are recreated from scratch each pass.
 *
 * This is the heavy end of the pass (~36 window sorts over ~600k rows) — it
 * replaces the old per-page-view live rank query on the web side, which grew
 * linearly with the corpus and saturated the DB under crawler traffic.
 */
async function recomputeRankPop(): Promise<void> {
  await db.execute(sql.raw("drop table if exists rank_pop_next, rank_meta_next"));
  await db.transaction(async (tx) => {
    // the window sorts thrash temp files at the default work_mem; give this
    // build (and nothing else) room to sort in memory
    await tx.execute(sql.raw("set local work_mem = '256MB'"));
    await tx.execute(sql.raw(`create table rank_pop_next as ${rankPopSelectSql()}`));
  });
  await db.execute(sql.raw("create index on rank_pop_next (steamid)"));
  await db.execute(sql.raw(`create table rank_meta_next as ${rankMetaSelectSql("rank_pop_next")}`));
  await db.execute(sql.raw("analyze rank_pop_next"));
  // leaderboards come straight out of the staging tables, same snapshot
  await recomputeLeaderboards("rank_pop_next", "rank_meta_next");
  await db.transaction(async (tx) => {
    await tx.execute(sql.raw("drop table if exists rank_pop, rank_meta"));
    await tx.execute(sql.raw("alter table rank_pop_next rename to rank_pop"));
    await tx.execute(sql.raw("alter table rank_meta_next rename to rank_meta"));
    await tx.execute(sql.raw("grant select on rank_pop, rank_meta to web_ro"));
  });
}

async function main(): Promise<void> {
  console.log("analyser started");
  for (;;) {
    const start = Date.now();
    try {
      await recomputeBotness();
      await recompute();
      await recordUsageHistory();
      await recomputeWeaponStats();
      await recomputeItemQualityCounts();
      // also rebuilds leaderboard_entries/meta from the new rank tables
      await recomputeRankPop();
      console.log(
        `botness + usage_stats (+ history) + weapon_class_stats + item_quality_counts + leaderboard_entries + rank_pop recomputed in ${Date.now() - start}ms`,
      );
    } catch (err) {
      console.error("analyser run failed:", err);
    }
    await Bun.sleep(INTERVAL_MS);
  }
}

await main();

/**
 * SQL for the usage_stats recompute (analyser.ts), kept side-effect free so
 * it can be exercised against TEMP tables for equivalence testing.
 *
 * usage_stats has 20 populations (lifetime-hours bucket × 2-week-activity
 * bucket). The populations are NESTED thresholds, so instead of joining
 * equipped_items ⋈ players once per population (20 × 31M rows on the Dec 2026
 * corpus, ~250s), each eligible player is tagged once with the highest bucket
 * index they reach on each axis, equipped_items is scanned ONCE and grouped
 * by (hours bucket, active bucket, class, slot, defindex), and each population
 * then sums the buckets at or above its thresholds. Output is identical to the
 * per-population query (same rollups, same denominators, same usage %),
 * EXCEPT `count` on class = Any rows, which is now DISTINCT players (DIST_T).
 */

/** min lifetime minutes: everyone / 500h / 1000h / 2000h / 4000h */
export const HOURS_BUCKETS = [0, 30_000, 60_000, 120_000, 240_000] as const;
/** min minutes played in the last 2 weeks: everyone / played / 5h / 15h */
export const ACTIVE_2WK_BUCKETS = [0, 1, 300, 900] as const;

export const POPULATIONS = HOURS_BUCKETS.flatMap((minutes, hi) =>
  ACTIVE_2WK_BUCKETS.map((active2wk, ai) => ({ minutes, active2wk, hi, ai })),
);

/** highest bucket index whose threshold `expr` reaches (-1 = none: excluded
 * from every population, matching the per-population `>=` filters) */
function bucketIndex(expr: string, thresholds: readonly number[]): string {
  const arms = thresholds
    .map((t, i) => ({ t, i }))
    .toReversed()
    .map(({ t, i }) => `when ${expr} >= ${t} then ${i}`)
    .join(" ");
  return `(case ${arms} else -1 end)::smallint`;
}

/** temp-table names used by the statements below (dropped on commit) */
const PLAYERS_T = "_usage_players";
const EQ_T = "_usage_eq";
const MULTI_T = "_usage_multi";
const DIST_T = "_usage_dist";

/**
 * Statements to run IN ORDER inside one transaction. The last one inserts
 * every population's rows into `target` (usage_stats or a same-shaped table).
 */
export function usageStatsStatements(target: string): string[] {
  const pops = POPULATIONS.map(
    (p, pi) => `(${pi}, ${p.minutes}, ${p.active2wk}, ${p.hi}, ${p.ai})`,
  ).join(", ");
  return [
    // every player any population can contain, tagged with bucket indices
    `create temp table ${PLAYERS_T} on commit drop as
      select p.steamid, p.steamid::bigint as sid,
        ${bucketIndex("coalesce(p.tf2_minutes, 0)", HOURS_BUCKETS)} as hb,
        ${bucketIndex("coalesce(p.tf2_minutes_2wk, 0)", ACTIVE_2WK_BUCKETS)} as ab
      from players p
      where p.items_status = 'ok'
        and coalesce(p.botness, 0) < 0.5`,
    `analyze ${PLAYERS_T}`,
    // the ONE scan of equipped_items
    `create temp table ${EQ_T} on commit drop as
      select up.hb, up.ab, e.class_num, e.slot, e.defindex as raw_defindex, count(*)::int as c
      from equipped_items e
      join ${PLAYERS_T} up using (steamid)
      group by 1, 2, 3, 4, 5`,
    `analyze ${EQ_T}`,
    // ---- distinct players for class = Any rows --------------------------
    // Those rows' `count` used to be a SUM of per-class counts, so a player who
    // runs one item on several classes (pistol, shotgun, all-class cosmetics
    // and taunts) was counted once per class: Pistol showed 712k players with
    // n = 579k. Usage % keeps the summed equip count (it divides by per-class
    // opportunities); only the displayed `count` becomes distinct players.
    //
    // Only multi-class items (or reskin groups) can double count, and no item
    // occupies two slots on one class (item_class_slots), so per-class rows
    // are already distinct. So: take only multi-class rows, group each player's
    // copies of an item (raw defindex, and reskin gid) into a SLOT bitmask, and
    // count players per (cell, key, mask). Per-slot and any-slot distinct counts
    // then fall out of the mask bits, and cells (disjoint player sets) add up
    // across the threshold grid.
    //
    // Verified on one snapshot against the exact per-player GROUPING SETS version
    // (559s): identical on all 1,087,722 rows except 12 counts off by +1. Those
    // are single-class items (Sandman, Dead Ringer) that one player's data has in
    // two slots on the same class, which item_class_slots says can't happen. That
    // anomaly keeps the old summed count; it isn't worth a second scan.
    //
    // Cost (Dec 2026, 35M equipped rows): ~35-45s. The two levers that took it from
    // 120-240s: a SEQUENTIAL scan (the defindex index made a bitmap heap scan
    // that read 336k blocks randomly) and integer steamid keys (sorting text
    // steamids with collation spilled for ~70s).
    `create temp table ${MULTI_T} on commit drop as
      with g as (
        select coalesce(s.reskin_group, s.defindex) gid,
               bool_or(cardinality(coalesce(s.used_by_classes, '{}')) <> 1) member_multi,
               count(distinct c.c) ncls
        from item_schema s left join lateral unnest(s.used_by_classes) c(c) on true
        group by 1
      )
      select s.defindex, coalesce(s.reskin_group, s.defindex) gid,
             cardinality(coalesce(s.used_by_classes, '{}')) <> 1 as raw_multi,
             (g.member_multi or g.ncls <> 1) as gid_multi
      from item_schema s join g on g.gid = coalesce(s.reskin_group, s.defindex)`,
    `analyze ${MULTI_T}`,
    "set local enable_bitmapscan = off",
    "set local enable_indexscan = off",
    "set local enable_indexonlyscan = off",
    // ~14M (player, item) rows sorted on integer keys fit in memory at 512MB
    // (spills, and roughly doubles, at the analyser's 192MB)
    "set local work_mem = '512MB'",
    `create temp table ${DIST_T} on commit drop as
      with per as (
        select e.steamid::bigint sid,
               grouping(e.defindex) = 1 as merged,
               coalesce(e.defindex, coalesce(m.gid, e.defindex)) k,
               bit_or(1 << e.slot)::int sm
        from equipped_items e
        -- unknown items (not in item_schema) are treated as multi-class: safe,
        -- since a distinct count never exceeds the sum it replaces
        left join ${MULTI_T} m using (defindex)
        where coalesce(m.raw_multi, true) or coalesce(m.gid_multi, true)
        group by grouping sets (
          (e.steamid::bigint, e.defindex),
          (e.steamid::bigint, coalesce(m.gid, e.defindex))
        )
      )
      select up.hb, up.ab, per.merged, per.k as d, per.sm, count(*)::int n
      from per join ${PLAYERS_T} up on up.sid = per.sid
      group by 1, 2, 3, 4, 5`,
    "set local enable_bitmapscan = on",
    "set local enable_indexscan = on",
    "set local enable_indexonlyscan = on",
    "set local work_mem = '192MB'",
    `analyze ${DIST_T}`,
    `insert into ${target}
        (defindex, class_num, slot, active_minutes_2wk, minutes_threshold, merge_reskins,
         usage, count, sample_size, computed_at)
      with pops(pi, minutes, active2wk, hi, ai) as (values ${pops}),
      pl as (select hb, ab, count(*)::int n from ${PLAYERS_T} group by 1, 2),
      total as (
        select pp.pi, sum(pl.n)::int n
        from pops pp join pl on pl.hb >= pp.hi and pl.ab >= pp.ai
        group by pp.pi
      ),
      pan_group as (
        -- the all-class stock-stat melee family (Frying Pan et al.)
        select coalesce(reskin_group, 264) gid from item_schema where defindex = 264
      ),
      eqb as (
        select e.hb, e.ab, e.class_num, e.slot, e.raw_defindex, e.c,
               coalesce(s.reskin_group, e.raw_defindex) as gid,
               -- class-specific merge id: pan-family folds into the class's
               -- stock melee (for a scout, a Pan IS a Bat). Any-class rollups
               -- keep the family separate to avoid cross-class collapse.
               case when coalesce(s.reskin_group, e.raw_defindex) = (select gid from pan_group)
                 then case e.class_num
                   when 1 then 0 when 4 then 1 when 7 then 2 when 2 then 3 when 8 then 4
                   when 6 then 5 when 3 then 6 when 9 then 7 when 5 then 8
                   else coalesce(s.reskin_group, e.raw_defindex) end
                 else coalesce(s.reskin_group, e.raw_defindex) end as cgid
        from ${EQ_T} e
        left join item_schema s on s.defindex = e.raw_defindex
      ),
      -- each population = every bucket at or above its thresholds
      eq as (
        select pp.pi, b.class_num, b.slot, b.raw_defindex, b.gid, b.cgid, b.c
        from pops pp join eqb b on b.hb >= pp.hi and b.ab >= pp.ai
      ),
      counts_raw as (
        select pi, class_num, slot, raw_defindex d, sum(c)::int c from eq group by 1, 2, 3, 4
      ),
      counts_global as (select pi, class_num, slot, gid d, sum(c)::int c from eq group by 1, 2, 3, 4),
      counts_class as (select pi, class_num, slot, cgid d, sum(c)::int c from eq group by 1, 2, 3, 4),
      rollups as (
        select pi, false merged, class_num, slot, d as defindex, c from counts_raw
        union all
        select pi, false, -1, slot, d, sum(c)::int from counts_raw group by pi, slot, d
        union all
        select pi, false, class_num, -1, d, sum(c)::int from counts_raw group by pi, class_num, d
        union all
        select pi, false, -1, -1, d, sum(c)::int from counts_raw group by pi, d
        union all
        select pi, true, class_num, slot, d, c from counts_class
        union all
        select pi, true, class_num, -1, d, sum(c)::int from counts_class group by pi, class_num, d
        union all
        select pi, true, -1, slot, d, sum(c)::int from counts_global group by pi, slot, d
        union all
        select pi, true, -1, -1, d, sum(c)::int from counts_global group by pi, d
      ),
      -- class=Any denominators: per-item class count, and for merged groups
      -- the UNION of classes across members (engineer+spy builders etc.)
      own_classes as (
        select s.defindex, greatest(count(distinct c.c), 1)::int n
        from item_schema s cross join lateral unnest(s.used_by_classes) c(c)
        group by s.defindex
      ),
      group_classes as (
        select coalesce(s.reskin_group, s.defindex) gid, greatest(count(distinct c.c), 1)::int n
        from item_schema s cross join lateral unnest(s.used_by_classes) c(c)
        group by 1
      ),
      -- slot-specific denominators: Panic Attack in the primary slot is an
      -- engineer-only opportunity even though 4 classes own the item
      own_slot as (
        select defindex, slot, count(*)::int n from item_class_slots group by 1, 2
      ),
      group_slot as (
        select coalesce(s.reskin_group, ics.defindex) gid, ics.slot,
               count(distinct ics.class_num)::int n
        from item_class_slots ics
        join item_schema s on s.defindex = ics.defindex
        group by 1, 2
      ),
      -- distinct players per population for class = Any rows (see DIST_T):
      -- any slot = every mask; a specific slot = masks with that bit set
      dist_any as (
        select pp.pi, d.merged, d.d, sum(d.n)::int n
        from pops pp join ${DIST_T} d on d.hb >= pp.hi and d.ab >= pp.ai
        group by 1, 2, 3
      ),
      dist_slot as (
        select pp.pi, d.merged, sl.s as slot, d.d, sum(d.n)::int n
        from pops pp join ${DIST_T} d on d.hb >= pp.hi and d.ab >= pp.ai
        join generate_series(0, 15) sl(s) on (d.sm & (1 << sl.s)) <> 0
        group by 1, 2, 3, 4
      )
      select
        r.defindex, r.class_num, r.slot, pp.active2wk, pp.minutes, r.merged,
        -- class=Any divides by per-class equip opportunities (old styletf
        -- semantics); slot-specific rows use slot-specific class counts
        r.c::real / (t.n * case
          when r.class_num <> -1 then 1
          when r.slot = -1 then coalesce(case when r.merged then g.n else o.n end, 9)
          else coalesce(
            case when r.merged then gs.n else os.n end,
            case when r.merged then g.n else o.n end, 9) end),
        -- displayed player count: distinct players on class = Any rows (the
        -- summed r.c above stays the usage numerator); items with no DIST_T
        -- row are single-class, where the sum already is distinct
        case when r.class_num = -1
          then coalesce(case when r.slot = -1 then da.n else ds.n end, r.c)
          else r.c end,
        t.n, now()
      from rollups r
      join total t on t.pi = r.pi
      join pops pp on pp.pi = r.pi
      left join dist_any da on r.class_num = -1 and r.slot = -1
        and da.pi = r.pi and da.merged = r.merged and da.d = r.defindex
      left join dist_slot ds on r.class_num = -1 and r.slot <> -1
        and ds.pi = r.pi and ds.merged = r.merged and ds.slot = r.slot and ds.d = r.defindex
      left join own_classes o on o.defindex = r.defindex
      left join group_classes g on g.gid = r.defindex
      left join own_slot os on os.defindex = r.defindex and os.slot = r.slot
      left join group_slot gs on gs.gid = r.defindex and gs.slot = r.slot
      where t.n > 0`,
  ];
}

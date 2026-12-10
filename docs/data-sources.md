# TF2 data sources: catalogue (probed 2026-12-10)

This is a survey of the routes Valve exposes for TF2 data, beyond the servers we
already list and the endpoints the crawler already uses (`packages/steam/src`:
GetPlayerSummaries, GetPlayerBans, GetOwnedGames, GetPlayerItems,
GetUserStatsForGame, GetFriendList, ResolveVanityURL, GetNumberOfCurrentPlayers,
GetServerList, QueryByFakeIP).

The probes were 64 Steam Web API calls made from the EC2 box with our key,
spread out to stay inside the shared daily budget. Steam Community endpoints were
hit a handful of times without the key. Addresses, steamids and the key are
redacted throughout.

## Headline: casual-match data can be revived

Valve's official (white-flagged) servers vanished from `GetServerList` on
2026-09-23 ([Source-1-Games#8292](https://github.com/ValveSoftware/Source-1-Games/issues/8292)).
The issue is still open, with no Valve comment and no workaround posted. The
servers are still reachable another way:

1. **`ISteamUser/GetPlayerSummaries` still reports where in-game players are.**
   For a public profile that's in TF2, the response carries `gameserverip` and
   `gameserversteamid`. For players in casual, that's a `169.254.x.x` FakeIP that
   is not in the public server list.
2. **`IGameServersService/QueryByFakeIP` still answers for those addresses**, using
   the same path the sampler already used. Every server that replied named
   itself `Valve Matchmaking Server (<City> srcdsNNNN-<pop> #N)` with tags
   `hidden,…,valve`. It returned the full player list (name, score,
   time_played), 187 rules, and an `sdr_popid`.
3. **`sdr_popid` decodes to the SDR datacenter code**: `7567716` → `syd`,
   `7823735` → `waw`, `7563120` → `sgp`. These match the 37 pops returned by
   `ISteamApps/GetSDRConfig`, so every match gets a datacenter and region for
   free.

The yield is high enough to run the sampler:

- In a sample of 1,000 random public players with at least 5 h of TF2 in the
  last two weeks, 35 were in TF2 at the moment of the call.
  - 27 of those 35 were on a server.
  - **22 of them were on 21 distinct hidden FakeIP servers.**
  - 1 was on a listed community SDR server, and 4 were on public-IP community
    servers.
- That's **about 2.1 distinct official servers discovered per 100-id summaries
  call**.
- Of 11 discovered servers queried, 10 answered as Valve Matchmaking Servers. The
  11th didn't reply, most likely because its match had just ended.
- The servers were in Atlanta, Stockholm, Frankfurt, Vienna, Sydney, Warsaw and
  Singapore, playing casual cp, payload and ctf as well as MvM.
- Cost: the old sampler tracked 40 servers. Matches last about 30 minutes, so
  keeping that pool full takes about 80 discoveries an hour. That's **about 40
  summaries calls an hour, or about 1k calls a day**, which is well under the old
  sampler allowance of 15k a day. QueryByFakeIP polling costs the same as before.

There's also a bonus. Presence ties a **known steamid** to a specific server and
match directly. Today the attributor fuzzy-matches A2S names to players; this
would give exact identities for every public-profile player we see.

Caveats:

- Presence only covers players whose profile and game details are public.
  Private players are invisible to discovery, though they still appear by name in
  the A2S roster.
- The Sep-23 backend change shows Valve can close routes without warning. This
  one works as of 2026-12-10, so build it to fail soft.

## Ranked catalogue

Value and effort are judged for tracker.tf specifically. "Budget" means the
shared Steam Web API key budget (about 100k calls a day under the ToS, mostly
spent by the crawler).

| # | Route | What data | How | Auth | Rate / cost | ToS / ban risk | Evidence (2026-12-10) | Value | Effort |
|---|---|---|---|---|---|---|---|---|---|
| 1 | **Presence → hidden Valve MM servers → QueryByFakeIP** | Live casual and MvM matches: map, roster (name/score/time), rules, datacenter. Revives /matches, map durations, recapture estimate, sightings. | `GetPlayerSummaries` on active public players, keep `gameid=440` + `gameserverip` 169.254.x.x not in the public list, then `QueryByFakeIP` query_type 1/2/3 | API key | ~1k summaries calls/day for discovery, plus the old QueryByFakeIP polling | Low: documented Web API within the budget | 10/11 queried servers confirmed as "Valve Matchmaking Server"; 2.1 distinct servers per call (probes P2, P3, P9, P10) | **Very high** | Medium: new discovery source for `sampler.ts`, then lift the web "sampling ended" banners |
| 2 | **Presence piggyback on the crawler's existing summaries** | "Playing now on server X" sightings, and exact steamid→match identity | The crawler already batches `GetPlayerSummaries` for enrichment; just persist `gameid` / `gameserverip` / `gameserversteamid` | API key | **Zero extra calls** | None beyond today | The fields are present whenever a player is in-game (P2: `gameserverip` on 11 of 400, `lobbysteamid` on 1) | High; complements #1 | Low |
| 3 | **`ISteamApps/GetSDRConfig?appid=440`** | 37 SDR datacenters (code, city, geo, relays) | 1 GET a day | API key | 1 call/day | None | 37 pops; `syd` / `waw` / `sgp` match the server `sdr_popid` values (P5, P11) | Medium: region and datacenter breakdowns for #1 | Very low |
| 4 | **GC `CMsgGCRequestMatchMakerStats` (6524 → 6525)** | `map_count[]`: Valve's own per-map casual player counts (what the in-game map picker shows), plus per-match-group, per-datacenter `health_ratio` | Steam client protocol: node-steam-user, `gamesPlayed([440])`, raw GC message (node-tf2 doesn't wrap it) | **A logged-in Steam account** running TF2 | Unknown; poll every few minutes at most | **Medium**: a long-running automated account. Bot accounts (trade bots) are widespread, but Valve can restrict them. Use a dedicated account, never a personal one. | Not probed: no account was logged in, per instructions. Message definitions are in SteamDatabase/Protobufs `tf2/tf_gcmessages.proto`. | High: true per-map casual population, which we currently can't measure | Medium-high: account, GC session handling, mapping the `map_count` index to the matchmaking map list |
| 5 | **Steam Community market `priceoverview` / `pricehistory`** | Item prices (lowest/median) and volume; `pricehistory` adds a full series | `steamcommunity.com/market/priceoverview/?appid=440&market_hash_name=…`. `pricehistory` needs a login cookie. | None (overview); session cookie (history) | Strict per-IP limits. The exact figure is unverified, so measure before relying on it. | Low-medium: unofficial endpoints | `priceoverview` for the key returned `{"lowest_price":"$2.16","volume":"51,169","median_price":"$2.20"}` (P13) | Medium: value overlays on items and backpacks | Low-medium |
| 6 | **`ISteamUserStats/GetPlayerAchievements` + `GetGlobalAchievementPercentagesForApp`** | Per-player achievement unlocks with timestamps, and global rarity | 1 call per player, plus 1 global call | API key | 1 call per player | None | Both 200: 40 KB per player, 29 KB global (P6, P8) | Medium: achievement boards and rarity | Low, but it costs crawler budget |
| 7 | **`IPlayerService` extras: GetRecentlyPlayedGames / GetSteamLevel / GetBadges; `ISteamUser/GetUserGroupList`** | What else TF2 players play; Steam level; badges; group memberships (community and clan analysis) | 1 call per player each | API key | 1 call per player each | None | All 200 (P7) | Low-medium (for example, "TF2 players also play Deadlock") | Low, but budget cost |
| 8 | **`ITFSystem_440/GetWorldStatus`, `IGCVersion_440/GetServerVersion`, `ISteamNews/GetNewsForApp`** | Active client version, event match group, update timeline | Poll hourly / daily | API key | Trivial | None | Version 11326272 across all three. News shows updates on 11-26, 12-08 (Smissmas) and 12-09 (P4, P12). | Low-medium: annotate charts with game updates, detect events | Very low |
| 9 | **`IEconItems_440/GetSchemaOverview` → `items_game_url`; `GetStoreMetaData` / `GetStoreStatus`** | Full items_game.txt (recipes, sets, collections, the matchmaking map list that #4 needs) and store layout | Periodic fetch | API key | Trivial | None | 400 KB overview with the items_game URL (P4) | Medium as supporting data (and needed for #4) | Low |
| 10 | **Community inventory JSON** (`/inventory/<id>/440/2`) | Same items as GetPlayerItems, plus market names, descriptions and tradability | Per player | None | Heavily rate-limited per IP | Low-medium: unofficial | 200 for a public inventory (P13) | Low: mostly redundant | Low |
| 11 | **GC war stats** (`requestWarStats`, node-tf2) | Global side scores during an active War event | GC session, as in #4 | Logged-in account | Rare | Medium (same account risk as #4) | Not probed | Low: only during events | Comes free if #4 is built |
| 12 | **`ITFItems_440/GetGoldenWrenches`** | The 100 Golden Wrench owners (static history) | 1 call | API key | — | None | 200, 12 KB (P4) | Novelty | Trivial |
| — | **Third-party sources** (backpack.tf API, steamcharts, SteamDB, the TF2 wiki) | Prices, CCU history, schema mirrors | Their own APIs or pages | Varies (backpack.tf needs a key) | Varies | **Respect their ToS.** SteamDB forbids scraping. backpack.tf requires attribution and has key limits. | Not probed (reference only) | Reference and cross-checks | — |

### Ruled out (with evidence)

- **Listing official servers:** `GetServerList` (about 20 filters, earlier session)
  and the legacy UDP master (DNS gone) both fail.
  `GetServerIPsBySteamID`, `GetServerSteamIDsByIP`, `GetAccountPublicInfo`
  and `QueryListedServer` all return `{}` for an official server's steamid or
  FakeIP (P10).
- **`ISteamApps/GetServersAtAddress`** does answer for a known FakeIP. It returns
  the server with `"reject":"hidden"` and a label like `"Valve Atlanta, GA data
  center"`, which is useful as confirmation. Nearly every FakeIP hosts exactly one
  server, though, so **scanning 169.254.0.0/16** (65k addresses) to enumerate
  them isn't viable on our budget (P10).
- **`ISteamUserStats/GetGlobalStatsForGame`**: TF2 has no aggregated stats
  (`result 8: "is not an aggregated stat"`, P6).
- **GC match history and ratings** (`CMsgGCMatchHistoryLoad`, `CSOTFRatingData`,
  ladder stats) only fill the logged-in account's own cache. There's no message
  to look up an arbitrary player.
- **`ITFPromos_440`** grants promo items (a write endpoint, irrelevant).
  `ISteamEconomy/GetAssetClassInfo` only describes items we already have.

## Recommended next steps

1. **Rebuild sampler discovery on presence (#1 + #2).** Add a presence poller:
   every few minutes, summaries for a rotating set of active public players,
   with the highest 2-week playtime first. Feed hidden 169.254.x.x addresses into
   the existing `tracked` pool. Keep `QueryByFakeIP` polling and segment logic as
   they are.
   - Also persist presence sightings from the crawler's existing summaries calls.
     That gives exact steamid → server → match links, which can override name
     matching in the attributor.
   - Re-enable the `sampler` compose profile, and switch the web "sampling ended"
     banners to a "sampling resumed on <date>" note.
2. **Add `GetSDRConfig`** (daily). Store `sdr_popid` on `match_segments` and map it
   to a region and city.
3. **Decide on the GC route (#4).** It's the only source of Valve's per-map casual
   population, but it needs a dedicated Steam account running a GC session. That's
   an account-risk and ToS decision for the owner. A low-frequency
   MatchMakerStats poll (for example every 10 minutes) is the conservative
   version.
4. Cheap extras when convenient: update markers from WorldStatus/News (#8),
   market `priceoverview` for item value (#5), and achievement rarity (#6).

## Appendix: probes (2026-12-10, redacted)

There were 64 Web API calls in total, logged on the box at
`~/ttf-datasrc/calls.log`, which was deleted after the write-up.

| ID | Call(s) | Result |
|---|---|---|
| P1 | `ISteamWebAPIUtil/GetSupportedAPIList` (keyed) | 54 interfaces. TF2-relevant ones we don't use: ITFSystem_440, ITFItems_440, IGCVersion_440, ITFPromos_440, IEconItems_440 (GetSchemaOverview / GetSchemaItems / GetStoreMetaData / GetStoreStatus / GetSchemaURL), ISteamApps (GetSDRConfig, GetServersAtAddress), IGameServersService (QueryListedServer, GetServerSteamIDsByIP, GetAccountPublicInfo, FriendsQuery), ISteamUserStats (global/achievement/schema), IPlayerService extras, ISteamUser/GetUserGroupList, ISteamNews |
| P2 | 4 × `GetPlayerSummaries` (400 random public players, ≥25 h in 2 weeks) | 37 in a game, 20 in TF2. 9 with a server: 6 FakeIP, of which 5 were not in the public list, plus 3 public-IP community servers. Fields seen: `gameid`, `gameextrainfo`, `gameserverip`, `gameserversteamid`, `lobbysteamid` (1). |
| P3 | `GetServerList \appid\440` (1) + 15 × `QueryByFakeIP` (5 hidden servers × info/players/rules) | Public list: 1,693 servers. All 5 hidden servers answered: "Valve Matchmaking Server (Atlanta / Stockholm / Frankfurt / Vienna / Sydney …)", tags `hidden,…,valve`, maps mvm_rottenburg_advanced1/2, cp_badlands, cp_powerhouse, pl_badwater, rosters of 5–23 players, 187 rules each (`tf_mm_servermode=1`, `tf_mm_strict=1`), plus `sdr_popid` |
| P4 | GetWorldStatus, GetGoldenWrenches v2, IGCVersion server/client, GetStoreStatus, GetStoreMetaData, GetSchemaOverview, GetSchemaForGame v2, GetNewsForApp | All 200. Version 11326272 throughout. No event active. Schema overview carries the `items_game_url`. |
| P5 | `GetSDRConfig appid=440` | 21 KB, 37 pops (33 with relays), e.g. `ams` "Amsterdam (Netherlands)" with geo and relay IPs |
| P6 | `GetGlobalStatsForGame` (Scout.accum.iPointsScored) | `result 8`, "not an aggregated stat" |
| P7 | GetRecentlyPlayedGames, GetSteamLevel, GetBadges, GetUserGroupList (1 player) | All 200 with data (e.g. recent games include Deadlock; 11 groups) |
| P8 | GetPlayerAchievements, GetGlobalAchievementPercentagesForApp | 200: 40 KB per player, 29 KB global |
| P9 | 10 × `GetPlayerSummaries` (1,000 random public players, ≥5 h in 2 weeks) | 35 in TF2; 27 on a server; 22 on 21 distinct hidden FakeIPs; 1 community SDR; 4 public IP; 8 not on a server |
| P10 | GetServerIPsBySteamID / GetServerSteamIDsByIP / GetAccountPublicInfo / QueryListedServer on an official server, plus 5 × GetServersAtAddress on hidden FakeIPs | The first four return `{}`. GetServersAtAddress returns 1 server per address (once 2), `reject:"hidden"`, labels like "Valve Stockholm data center". |
| P11 | 6 × `QueryByFakeIP` info on broad-sample hidden servers | 5 × "Valve Matchmaking Server" (Sydney, Warsaw ×3, Singapore; pl_swiftwater_final1, pl_barnblitz, ctf_2fort ×2, mvm_rottenburg_advanced1), 1 no reply. `sdr_popid` decodes to syd / waw / sgp. |
| P12 | `GetNewsForApp count=12` | TF2 updates on 2026-11-26, 12-08 (Smissmas) and 12-09 (security / PDA fixes). None mention servers or SDR. |
| P13 | Community (no key): inventory JSON, market priceoverview, profile XML (1 each) | Inventory 200 (206 KB, `market_hash_name` and others). Priceoverview 200 (key $2.16, volume 51k). Profile XML has `onlineState` / `stateMessage` but no in-game server IP. |

GC research sources: SteamDatabase/Protobufs `tf2/tf_gcmessages.proto` (message
IDs 6524/6525 MatchMakerStats, 6293 MatchmakingProgress, 6507/6508 War stats,
6518 WorldStatus broadcast), and DoctorMcKay/node-tf2 (README: GC session via
node-steam-user `gamesPlayed([440])`; war stats wrapped, matchmaker stats not).

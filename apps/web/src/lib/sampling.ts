/**
 * Casual-match sampling has ended. Valve's official (white-flagged) TF2 servers
 * stopped appearing in IGameServersService/GetServerList — and the legacy UDP
 * master server is gone — after a Steam backend change on 2026-09-22/23
 * (ValveSoftware/Source-1-Games#8292, open with no Valve response). Every
 * filter variant was re-probed on 2026-12-09: the master list now carries only
 * community servers (~1k players vs ~86k CCU), so the sampler has no pool.
 *
 * The sampler itself had already stopped on 2026-09-04 (the Sep-3 box OOM), so
 * the archive is 2026-08-17 → 2026-09-04. Pages that read match data anchor
 * their time windows to the archive end instead of now(), so the frozen data
 * stays browsable; if sampling ever resumes the anchor is simply ~now again.
 */
export const SAMPLING_ENDED_ON = "2026-09-23";
export const MATCH_ARCHIVE_FROM = "2026-08-17";
export const MATCH_ARCHIVE_TO = "2026-09-04";
export const SAMPLING_ENDED_URL = "https://github.com/ValveSoftware/Source-1-Games/issues/8292";

/** ClickHouse scalar: newest sampled segment start (window anchor for match_obs) */
export const CH_MATCH_ANCHOR = "(SELECT max(started_at) FROM match_obs)";
/** Postgres scalar: newest sampled segment start (window anchor for match_segments) */
export const PG_MATCH_ANCHOR = "(select max(started_at) from match_segments)";

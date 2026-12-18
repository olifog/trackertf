#!/usr/bin/env bash
# Nightly pg_dump of RDS → R2: an off-site copy outside the AWS account. RDS
# separately keeps 30 days of automated snapshots.
#
# Runs on the EC2 box from cron (ubuntu user):
#   0 10 * * * /home/ubuntu/services/trackertf/scripts/backup.sh >> /home/ubuntu/backup.log 2>&1
#
# Dumps to local disk FIRST and uploads only if pg_dump succeeded, so a
# connection drop mid-dump can never land in R2 as a "good" backup. Needs the
# host pg_dump to be >= the RDS major version (17).
set -euo pipefail
cd "$(dirname "$0")/.."

set -a
# shellcheck disable=SC1091
. ./.env
set +a

BACKUP_DIR="$PWD/backups"
mkdir -p "$BACKUP_DIR"
FILE="trackertf-$(date -u +%F).dump"
# The local dump is ~11GB (Dec 2026), and it must never accumulate: a silently
# failing upload once left six on disk (95% full). Clear leftovers up front,
# always delete this run's file on exit, and log failures loudly.
rm -f "$BACKUP_DIR"/trackertf-*.dump "$BACKUP_DIR"/*.partial
trap 'rc=$?; rm -f "$BACKUP_DIR/$FILE" "$BACKUP_DIR/$FILE.partial"; [ $rc -ne 0 ] && echo "$(date -u +%FT%TZ) !!! BACKUP FAILED (exit $rc)"; exit $rc' EXIT

echo "$(date -u +%FT%TZ) dumping to $BACKUP_DIR/$FILE"
# -Fc: compressed custom format (pg_restore -j works on it); --no-owner/--no-acl
# so it restores into any role setup (web_ro grants are reapplied by hand anyway).
pg_dump -d "$DATABASE_URL" -Fc --no-owner --no-acl -f "$BACKUP_DIR/$FILE.partial"
mv "$BACKUP_DIR/$FILE.partial" "$BACKUP_DIR/$FILE"
echo "$(date -u +%FT%TZ) dump ok ($(du -h "$BACKUP_DIR/$FILE" | cut -f1)), uploading"

docker compose run --rm -T --no-deps -v "$BACKUP_DIR:/backups:ro" crawler \
  bun run src/backup-upload.ts "/backups/$FILE"

echo "$(date -u +%FT%TZ) done"

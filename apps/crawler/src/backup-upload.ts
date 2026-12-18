/**
 * Uploads a FINISHED pg_dump file to R2, verifies it, and prunes old dumps.
 * Run by scripts/backup.sh, which calls this only after pg_dump exited 0, so a
 * truncated dump is never uploaded as if it were good.
 *
 *   bun run src/backup-upload.ts /backups/trackertf-YYYY-MM-DD.dump
 *
 * Streams the file as a multipart upload: the database is ~31GB (Dec 2026) and
 * the old version of this script buffered the whole dump in memory.
 */
import process from "node:process";

const required = ["R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_ENDPOINT"] as const;
for (const k of required) if (!process.env[k]) throw new Error(`${k} is not set`);

/** how many daily dumps to keep in R2 (RDS separately keeps 30 days of snapshots) */
const KEEP = Number(process.env["BACKUP_KEEP"] ?? 7);
const PREFIX = "pg/";

const path = process.argv[2];
if (!path) throw new Error("usage: backup-upload.ts <dump file>");
const src = Bun.file(path);
const bytes = src.size;
if (bytes < 1024 * 1024) throw new Error(`dump suspiciously small (${bytes} bytes): ${path}`);

const client = new Bun.S3Client({
  accessKeyId: process.env["R2_ACCESS_KEY_ID"] as string,
  secretAccessKey: process.env["R2_SECRET_ACCESS_KEY"] as string,
  endpoint: process.env["R2_ENDPOINT"] as string,
  bucket: process.env["R2_BUCKET"] ?? "trackertf-backups",
});

const key = `${PREFIX}${path.split("/").pop()}`;
const started = Date.now();
// Hand Bun the FILE, not a JS stream: its native S3 client streams a BunFile
// from disk as a multipart upload with bounded memory. The first version
// pumped src.stream() into file(key).writer(), but NetworkSink.write() returns
// a plain number while buffering, so `await` applied no backpressure: the
// reader slurped the 11GB dump into memory and the uploader was OOM-killed at
// the 1g crawler limit, about 5s in, every night from 2026-12-12 to 12-17.
await client.write(key, src);

const uploaded = await client.size(key);
if (uploaded !== bytes) throw new Error(`upload size mismatch for ${key}: ${uploaded} != ${bytes}`);
console.log(
  `uploaded ${key} (${(bytes / 1024 ** 3).toFixed(2)} GiB in ${Math.round((Date.now() - started) / 1000)}s)`,
);

// prune: keep the newest KEEP dumps (keys sort by date: trackertf-YYYY-MM-DD.dump)
const listed = await client.list({ prefix: PREFIX, maxKeys: 1000 });
const dumps = (listed.contents ?? [])
  .map((o) => o.key)
  .filter((k) => /trackertf-\d{4}-\d{2}-\d{2}\.dump$/.test(k))
  .toSorted();
for (const old of dumps.slice(0, Math.max(0, dumps.length - KEEP))) {
  await client.delete(old);
  console.log(`pruned ${old}`);
}
process.exit(0);

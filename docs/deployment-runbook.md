# Perca v2 — Portable Deployment & Cutover Runbook

Perca ships as a single vendor-agnostic, non-root (`uid 1000`) Docker image (`perca`) that serves both the Hono API (`/api/*`, `/mcp`, `/health*`) and the immutable, root-owned built Vite React SPA (`apps/web/dist`) **same-origin**, paired with a dedicated background `worker` container (`pg-boss` + `ffmpeg`) and standard PostgreSQL 16.

It runs for **€0/month** on a MacBook with OrbStack and moves in ~15 minutes to any Linux VPS (OVH, Infomaniak, Hetzner, Scaleway) or managed container platform (Cloud Run + Neon direct endpoint + Cloudflare R2) with **zero application code changes**.

---

## 1. Architecture & Resource / Pool Budgets

| Component | Entrypoint / Image | Memory / CPU Cap | Postgres Pool Budget |
| :--- | :--- | :--- | :--- |
| `postgres` | `postgres:16-alpine` | Host-managed | Primary DB (`extensions`: `pg_trgm`, `unaccent`) |
| `migrate` | `node apps/api/dist/cli/migrate.js` | One-shot | `1` client (advisory-locked DDL) |
| `seed-owner` | `node apps/api/dist/cli/seed-owner.js` (`--profile bootstrap`) | Explicit one-shot | `2` max (never auto-run on redeploys) |
| `api` | `node apps/api/dist/index.js` | `512m` / `1.0` CPU | `10` Drizzle pool + `2` producer `pg-boss` + `1` dedicated `LISTEN` (`10/2/1`) |
| `worker` | `node apps/api/dist/worker/index.js` | `1024m` / `2.0` CPU | `8` Drizzle pool + `6` worker `pg-boss` (`8/6`) |

- **Video transcode isolation (`P0.4`):** All video downloads and `ffprobe`/`ffmpeg` 720p transcoding are strictly offloaded from `api` (`512m`) to `worker` (`1024m`, `media.cache` concurrency `1`) while preserving the synchronous `POST /api/media/cache` and campaign auto-cache contracts.
- **Storage routing (`apps/api/src/runtime/storage.ts`):** Both `api` and `worker` resolve `S3_BUCKET` -> `S3StorageProvider` (from `S3_*` env vars), otherwise `PERCA_STORAGE_DIR` -> `LocalStorageProvider` (`/var/lib/perca/storage` backed by the shared `perca_media` volume).
- **Immutable SPA serving (`P1-Sec.4`):** `apps/api` rejects writable `staticDir` trees on POSIX; the Docker image keeps `/app/apps/web/dist` owned by `root:root` and read-only (`chmod -R a-w`) to non-root UID `1000`.
- **Vault KEK key separation (`P0.2`):** Provide **either** `PERCA_VAULT_KEY` via environment variable **or** `PERCA_VAULT_KEY_FILE` (a `0600` regular file owned by UID `1000:1000` mounted read-only strictly outside `DATA_DIR` `/var/lib/perca`, `perca_pg_data`, and `perca_media`, e.g., `/run/secrets/perca_vault.key:ro`). When using file-only mode, comment out `PERCA_VAULT_KEY` completely in `.env.docker` so it is omitted from the container environment.

---

## 2. €0 Local MacBook OrbStack Daily Usage

### First-Time Setup

```bash
# 1. Create your gitignored Docker env file with restrictive 0600 permissions
umask 077 && cp .env.docker.example .env.docker

# 2. Generate strong, URL-safe random secrets and place them in .env.docker
openssl rand -hex 32   # -> BETTER_AUTH_SECRET
openssl rand -hex 32   # -> PERCA_VAULT_KEY (or write to a 0600 UID-1000 key file)
openssl rand -hex 24   # -> PERCA_PG_PASSWORD (URL-safe hex)

# 3. Build the portable image
docker build -t perca:local .

# 4. Boot Postgres, apply migrations, and start api + worker
docker compose -f docker-compose.prod.yml --env-file .env.docker up -d

# 5. Explicit one-shot initial owner bootstrap (generate a unique password — never use placeholders)
OWNER_PASS="$(openssl rand -hex 16)"
echo "Save initial owner password securely: $OWNER_PASS"
PERCA_OWNER_EMAIL="owner@perca.local" \
PERCA_OWNER_PASSWORD="$OWNER_PASS" \
  docker compose -f docker-compose.prod.yml --env-file .env.docker \
  --profile bootstrap run --rm seed-owner
unset OWNER_PASS
```

> **Security note:** `seed-owner` is an explicit one-shot bootstrap command and never runs automatically during `migrate` or subsequent deployments, preventing accidental restoration of revoked memberships.

### Verify Health & Same-Origin SPA

```bash
curl -fsS http://127.0.0.1:3001/health        # fast liveness: {"ok":true,"service":"perca-api"}
curl -fsS http://127.0.0.1:3001/health/ready  # DB readiness:  {"ok":true,"service":"perca-api","db":"ready"}
open http://localhost:3001                     # same-origin SPA login
```

### Daily Operations

```bash
# Tail API & worker logs
docker compose -f docker-compose.prod.yml --env-file .env.docker logs -f api worker

# Rebuild & rolling-restart after pulling code changes
docker build -t perca:local .
docker compose -f docker-compose.prod.yml --env-file .env.docker up -d

# Stop containers (preserves perca_pg_data & perca_media volumes)
docker compose -f docker-compose.prod.yml --env-file .env.docker down
```

### Consistent Backups & Isolated Restore Verification (Outside the Git Checkout)

A recoverable backup **must** capture three coordinated artifacts stored strictly **outside** the git repository (e.g. `~/perca-backups`, `chmod 700 ~/perca-backups`):
1. A consistent Postgres dump from the **actual active database** (bundled Compose `postgres` **or** external `DATABASE_URL`).
2. A consistent snapshot of the **matching media/capture store** (`perca_media` volume archive when `S3_BUCKET` is unset, **or** S3 bucket versioning / point-in-time sync when `S3_BUCKET` is set).
3. The matching **external Vault KEK** (`PERCA_VAULT_KEY` / key file), stored separately from DB and media backups.

> **Consistency rule:** Never dump Postgres and archive `perca_media` while `api`/`worker` writers are active — a concurrent media/capture deletion between the two snapshots can delete a blob still referenced by the Postgres dump. Either **stop and drain `api` + `worker`** across both snapshots (below), or use coordinated managed **Postgres PITR + S3 Bucket Versioning** timestamps.

#### Step 1 — Coordinated Quiesced Backup (Bundled Postgres OR External `DATABASE_URL`)

```bash
(
  set -euo pipefail
  umask 077

  mkdir -p -m 700 "$HOME/perca-backups"
  set -a && source .env.docker && set +a

  # Normalize whitespace to match apps/api/src/runtime/storage.ts and database-url.ts
  DATABASE_URL_NORM="$(printf '%s' "${DATABASE_URL:-}" | tr -d '[:space:]')"
  S3_BUCKET_NORM="$(printf '%s' "${S3_BUCKET:-}" | tr -d '[:space:]')"

  # 1. Stop and drain writers FIRST so DB rows and media/capture blobs are frozen together
  docker compose -f docker-compose.prod.yml --env-file .env.docker stop api worker

  # 2. Record timestamps STRICTLY AFTER writers are quiesced
  BACKUP_TS="$(date -u +%Y%m%d-%H%M%S)"
  BACKUP_UTC="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  PG_DUMP_FILE="$HOME/perca-backups/perca-pg-${BACKUP_TS}.dump"

  # 3. Dump the ACTUAL target Postgres database (gated by set -e before restarting writers)
  if [ -n "$DATABASE_URL_NORM" ]; then
    # Managed / external Postgres (do NOT dump the unused bundled postgres container)
    pg_dump "$DATABASE_URL_NORM" -Fc -f "$PG_DUMP_FILE"
  else
    # Bundled Compose postgres (must remain running; uses container-internal user/db)
    docker compose -f docker-compose.prod.yml --env-file .env.docker exec -T postgres \
      sh -ec 'pg_dump -U "$POSTGRES_USER" -Fc "$POSTGRES_DB"' \
      > "$PG_DUMP_FILE"
  fi
  test -s "$PG_DUMP_FILE"

  # 4. Snapshot media/capture store while writers are STILL stopped
  if [ -z "$S3_BUCKET_NORM" ]; then
    # Local volume mode: stream tar via stdout to a host-side redirect (works for ANY host UID;
    # never assumes the host operator is UID 1000 on 0700 host directories).
    MEDIA_ARCHIVE_FILE="$HOME/perca-backups/perca-media-${BACKUP_TS}.tar.gz"
    docker compose -f docker-compose.prod.yml --env-file .env.docker run --rm --no-deps -T \
      api tar -czf - -C /var/lib/perca/storage . \
      > "$MEDIA_ARCHIVE_FILE"
    test -s "$MEDIA_ARCHIVE_FILE"
  else
    # S3 mode: run from /app/packages/core (where @aws-sdk/client-s3 resolves in pnpm's layout),
    # confirm Bucket Versioning is Enabled, and record exact (Key, VersionId) pairs for every
    # current object under S3_KEY_PREFIX BEFORE restarting writers (fails closed if disabled or unversioned).
    S3_MANIFEST_FILE="$HOME/perca-backups/perca-s3-manifest-${BACKUP_TS}.json"
    docker compose -f docker-compose.prod.yml --env-file .env.docker run --rm --no-deps -T \
      -w /app/packages/core \
      -e BACKUP_UTC="$BACKUP_UTC" \
      api node --input-type=module -e '
        import {
          S3Client,
          GetBucketVersioningCommand,
          ListObjectVersionsCommand,
        } from "@aws-sdk/client-s3";
        import { createS3StorageConfigFromEnv } from "./dist/storage/index.js";

        const cfg = createS3StorageConfigFromEnv(process.env);
        const client = new S3Client({
          endpoint: cfg.endpoint,
          region: cfg.region,
          forcePathStyle: cfg.forcePathStyle,
          credentials: cfg.credentials,
        });

        const ver = await client.send(new GetBucketVersioningCommand({ Bucket: cfg.bucket }));
        if (ver.Status !== "Enabled") {
          console.error("S3 bucket versioning is not Enabled:", ver.Status ?? "Disabled");
          process.exit(1);
        }

        const normPrefix = cfg.keyPrefix
          ? `${cfg.keyPrefix.trim().replace(/^\/+|\/+$/g, "")}/`
          : "";
        const objects = [];
        let keyMarker;
        let versionIdMarker;
        do {
          const page = await client.send(
            new ListObjectVersionsCommand({
              Bucket: cfg.bucket,
              Prefix: normPrefix || undefined,
              KeyMarker: keyMarker,
              VersionIdMarker: versionIdMarker,
            }),
          );
          for (const v of page.Versions ?? []) {
            if (!v.IsLatest || !v.Key) continue;
            if (!v.VersionId || v.VersionId === "null") {
              throw new Error(`Object "${v.Key}" has no valid VersionId; cannot snapshot safely.`);
            }
            const relKey = normPrefix && v.Key.startsWith(normPrefix)
              ? v.Key.slice(normPrefix.length)
              : v.Key;
            objects.push({
              key: v.Key,
              relKey,
              versionId: v.VersionId,
              size: v.Size ?? 0,
              eTag: v.ETag ?? null,
            });
          }
          keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined;
          versionIdMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined;
        } while (keyMarker);

        console.log(JSON.stringify({
          bucket: cfg.bucket,
          endpoint: cfg.endpoint,
          region: cfg.region,
          forcePathStyle: cfg.forcePathStyle,
          keyPrefix: normPrefix.replace(/\/+$/, ""),
          versioningStatus: ver.Status,
          quiescedAtUtc: process.env.BACKUP_UTC,
          objectCount: objects.length,
          objects,
        }));
      ' > "$S3_MANIFEST_FILE"
    test -s "$S3_MANIFEST_FILE"
  fi

  # 5. Restart writers ONLY after both DB dump and media/S3 version manifest succeeded
  docker compose -f docker-compose.prod.yml --env-file .env.docker start api worker
  echo "BACKUP_COMPLETE BACKUP_TS=${BACKUP_TS}"
)
```

#### Step 2 — Isolated Restore & End-to-End Verification (Never In-Place `--clean` Over Live DB)

Do **not** rely solely on `pg_restore --list` (TOC-only), do **not** drop a fixed database name on a shared cluster, and do **not** run `pg_restore --clean` in-place against a live database. Always run the drill in an isolated subshell that:
- Restores Postgres into a **disposable Postgres 16 container** with a unique freshly created empty database (so existing clusters/databases are never touched, `extensions` from the full `pg_dump` restores cleanly under `--exit-on-error`, and `docker rm -fv` removes both container and anonymous data volume on exit).
- Restores local media by streaming the archive via stdin into a **private Docker volume** (mounted at `/var/lib/perca/storage` so UID 1000 owns it cleanly regardless of host operator UID), OR in S3 mode reconstructs every recorded `(Key, VersionId)` from the backup manifest into an **explicit isolated S3 target** (`RESTORE_S3_BUCKET` + `RESTORE_S3_KEY_PREFIX`, rejecting any overlap with production `S3_BUCKET` + `S3_KEY_PREFIX`).
- Explicitly overrides `DATABASE_URL` to the disposable Postgres container, asserts `current_database()`, validates **every referenced media & capture row** (rejecting missing paths, verifying exact restored byte lengths against `size_bytes`, and verifying streaming SHA-256 against `content_sha256` whenever stored), and performs **authenticated AES-256-GCM decryption** of every restored `connector_secrets` row with the original external KEK.

```bash
# Set BACKUP_TS from Step 1. In S3 mode, also set an isolated target bucket/prefix:
#   export RESTORE_S3_BUCKET="perca-restore-verify"
#   export RESTORE_S3_KEY_PREFIX="drill-$(date -u +%Y%m%d-%H%M%S)"
(
  set -euo pipefail
  umask 077

  : "${BACKUP_TS:?Set BACKUP_TS to the backup timestamp from Step 1}"
  set -a && source .env.docker && set +a

  S3_BUCKET_NORM="$(printf '%s' "${S3_BUCKET:-}" | tr -d '[:space:]')"
  S3_PREFIX_NORM="$(printf '%s' "${S3_KEY_PREFIX:-}" | sed 's/^[[:space:]/]*//; s/[[:space:]/]*$//')"
  VERIFY_RUN_ID="$(date -u +%Y%m%d_%H%M%S)_$(openssl rand -hex 4)"
  VERIFY_NET="perca_verify_net_${VERIFY_RUN_ID}"
  VERIFY_PG="perca_verify_pg_${VERIFY_RUN_ID}"
  VERIFY_DB="perca_verify_db_${VERIFY_RUN_ID}"
  VERIFY_PG_PASS="$(openssl rand -hex 24)"

  # Track ONLY resources successfully created by this drill
  VERIFY_DIR=""
  VERIFY_NET_ID=""
  VERIFY_PG_ID=""
  VERIFY_MEDIA_VOL=""
  RESTORED_S3_KEYS_FILE=""

  cleanup_verify() {
    if [ -n "$RESTORED_S3_KEYS_FILE" ] && [ -s "$RESTORED_S3_KEYS_FILE" ]; then
      docker run --rm -i -w /app/packages/core \
        --env-file .env.docker \
        -e RESTORE_S3_BUCKET="$RESTORE_S3_BUCKET_NORM" \
        "${PERCA_IMAGE:-perca:local}" node --input-type=module -e '
          import fs from "node:fs";
          import { S3Client, DeleteObjectsCommand } from "@aws-sdk/client-s3";
          import { createS3StorageConfigFromEnv } from "./dist/storage/index.js";
          const keys = JSON.parse(fs.readFileSync(0, "utf8"));
          if (!Array.isArray(keys) || keys.length === 0) process.exit(0);
          const cfg = createS3StorageConfigFromEnv({
            ...process.env,
            S3_BUCKET: process.env.RESTORE_S3_BUCKET,
          });
          const client = new S3Client({
            endpoint: cfg.endpoint,
            region: cfg.region,
            forcePathStyle: cfg.forcePathStyle,
            credentials: cfg.credentials,
          });
          for (let i = 0; i < keys.length; i += 1000) {
            await client.send(new DeleteObjectsCommand({
              Bucket: cfg.bucket,
              Delete: { Objects: keys.slice(i, i + 1000).map((Key) => ({ Key })), Quiet: true },
            }));
          }
        ' < "$RESTORED_S3_KEYS_FILE" >/dev/null 2>&1 || true
    fi
    if [ -n "$VERIFY_PG_ID" ]; then docker rm -fv "$VERIFY_PG_ID" >/dev/null 2>&1 || true; fi
    if [ -n "$VERIFY_MEDIA_VOL" ]; then docker volume rm -f "$VERIFY_MEDIA_VOL" >/dev/null 2>&1 || true; fi
    if [ -n "$VERIFY_NET_ID" ]; then docker network rm "$VERIFY_NET_ID" >/dev/null 2>&1 || true; fi
    if [ -n "$VERIFY_DIR" ] && [ -d "$VERIFY_DIR" ]; then rm -rf "$VERIFY_DIR"; fi
  }
  trap cleanup_verify EXIT

  mkdir -p -m 700 "$HOME/perca-backups"
  VERIFY_DIR="$(mktemp -d "$HOME/perca-backups/verify.XXXXXX")"
  chmod 700 "$VERIFY_DIR"

  # 1. Stage restored media into an isolated target (private Docker volume OR isolated S3 bucket/prefix)
  RESTORE_S3_BUCKET_NORM=""
  RESTORE_S3_PREFIX_NORM=""
  if [ -z "$S3_BUCKET_NORM" ]; then
    # Local mode: extract archive via stdin into a private Docker volume mounted at
    # /var/lib/perca/storage (owned by UID 1000 in the image; works for any host UID).
    VERIFY_MEDIA_VOL="$(docker volume create "perca_verify_media_${VERIFY_RUN_ID}")"
    docker run --rm -i -v "${VERIFY_MEDIA_VOL}:/var/lib/perca/storage" \
      "${PERCA_IMAGE:-perca:local}" tar -xzf - -C /var/lib/perca/storage \
      < "$HOME/perca-backups/perca-media-${BACKUP_TS}.tar.gz"
  else
    # S3 mode: REQUIRE explicit isolated restore bucket/prefix; NEVER verify live production objects
    : "${RESTORE_S3_BUCKET:?S3 restore drill requires explicit RESTORE_S3_BUCKET}"
    RESTORE_S3_BUCKET_NORM="$(printf '%s' "$RESTORE_S3_BUCKET" | tr -d '[:space:]')"
    RESTORE_S3_PREFIX_NORM="$(printf '%s' "${RESTORE_S3_KEY_PREFIX:-restore-verify/${VERIFY_RUN_ID}}" | sed 's/^[[:space:]/]*//; s/[[:space:]/]*$//')"
    if [ -z "$RESTORE_S3_BUCKET_NORM" ]; then
      echo "RESTORE_S3_BUCKET must be non-empty" >&2
      exit 1
    fi
    if [ "$RESTORE_S3_BUCKET_NORM" = "$S3_BUCKET_NORM" ] && { [ -z "$RESTORE_S3_PREFIX_NORM" ] || [ "$RESTORE_S3_PREFIX_NORM" = "$S3_PREFIX_NORM" ]; }; then
      echo "Refusing to run S3 restore drill against live production S3_BUCKET/S3_KEY_PREFIX" >&2
      exit 1
    fi

    RESTORED_S3_KEYS_FILE="$VERIFY_DIR/restored-s3-keys.json"
    # Reconstruct exact recorded (Key, VersionId) objects from the manifest into the isolated target
    docker run --rm -i -w /app/packages/core \
      --env-file .env.docker \
      -e RESTORE_S3_BUCKET="$RESTORE_S3_BUCKET_NORM" \
      -e RESTORE_S3_KEY_PREFIX="$RESTORE_S3_PREFIX_NORM" \
      "${PERCA_IMAGE:-perca:local}" node --input-type=module -e '
        import fs from "node:fs";
        import { S3Client, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
        import { createS3StorageConfigFromEnv } from "./dist/storage/index.js";

        const manifest = JSON.parse(fs.readFileSync(0, "utf8"));
        const srcCfg = createS3StorageConfigFromEnv(process.env);
        const dstBucket = process.env.RESTORE_S3_BUCKET.trim();
        const dstPrefix = process.env.RESTORE_S3_KEY_PREFIX.trim().replace(/^\/+|\/+$/g, "");
        const srcPrefix = (manifest.keyPrefix ?? "").trim().replace(/^\/+|\/+$/g, "");

        if (dstBucket === manifest.bucket && (!dstPrefix || dstPrefix === srcPrefix || (srcPrefix && dstPrefix.startsWith(`${srcPrefix}/`)))) {
          throw new Error("Isolated S3 restore target overlaps production bucket/prefix.");
        }

        const client = new S3Client({
          endpoint: srcCfg.endpoint,
          region: srcCfg.region,
          forcePathStyle: srcCfg.forcePathStyle,
          credentials: srcCfg.credentials,
        });

        const createdKeys = [];
        try {
          for (const obj of manifest.objects ?? []) {
            const got = await client.send(new GetObjectCommand({
              Bucket: manifest.bucket,
              Key: obj.key,
              VersionId: obj.versionId,
            }));
            const chunks = [];
            for await (const chunk of got.Body) {
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            }
            const body = Buffer.concat(chunks);
            const targetKey = dstPrefix ? `${dstPrefix}/${obj.relKey}` : obj.relKey;
            await client.send(new PutObjectCommand({
              Bucket: dstBucket,
              Key: targetKey,
              Body: body,
              ContentType: got.ContentType ?? "application/octet-stream",
            }));
            createdKeys.push(targetKey);
          }
        } finally {
          process.stdout.write(JSON.stringify(createdKeys));
        }
      ' < "$HOME/perca-backups/perca-s3-manifest-${BACKUP_TS}.json" > "$RESTORED_S3_KEYS_FILE"
  fi

  # 2. Boot a disposable isolated Postgres 16 container with a unique empty DB (never touches prod)
  VERIFY_NET_ID="$(docker network create "$VERIFY_NET")"
  VERIFY_PG_ID="$(docker run -d --name "$VERIFY_PG" --network "$VERIFY_NET_ID" \
    -e POSTGRES_USER=postgres \
    -e POSTGRES_PASSWORD="$VERIFY_PG_PASS" \
    -e POSTGRES_DB=postgres \
    postgres:16-alpine)"

  # Poll TCP readiness (127.0.0.1:5432) with a bounded deadline + container-running check
  PG_READY=0
  for _ in $(seq 1 30); do
    if [ "$(docker inspect -f '{{.State.Running}}' "$VERIFY_PG_ID" 2>/dev/null || echo false)" != "true" ]; then
      echo "Disposable Postgres container exited prematurely" >&2
      docker logs "$VERIFY_PG_ID" >&2 || true
      exit 1
    fi
    if docker exec "$VERIFY_PG_ID" pg_isready -h 127.0.0.1 -p 5432 -U postgres -d postgres >/dev/null 2>&1; then
      PG_READY=1
      break
    fi
    sleep 1
  done
  if [ "$PG_READY" -ne 1 ]; then
    echo "Timed out waiting for disposable Postgres TCP readiness" >&2
    docker logs "$VERIFY_PG_ID" >&2 || true
    exit 1
  fi

  # Create unique empty database WITHOUT any preliminary DROP or pre-created extensions schema
  docker exec "$VERIFY_PG_ID" psql -h 127.0.0.1 -U postgres -d postgres -v ON_ERROR_STOP=1 \
    -c "CREATE DATABASE \"${VERIFY_DB}\" OWNER postgres;"

  # Restore full pg_dump cleanly with --exit-on-error into the empty verification database
  docker exec -i "$VERIFY_PG_ID" pg_restore --exit-on-error --no-owner -h 127.0.0.1 -U postgres -d "$VERIFY_DB" \
    < "$HOME/perca-backups/perca-pg-${BACKUP_TS}.dump"

  # 3. Explicitly override DATABASE_URL to the isolated container, assert current_database(),
  #    verify every referenced media/capture blob (required path + exact size_bytes + SHA-256),
  #    AND authenticate-decrypt every restored vault secret with the original external KEK.
  #    (If using file-only KEK mode, also pass `-v /etc/perca/vault.key:/run/secrets/perca_vault.key:ro`.)
  VERIFY_DB_URL="postgres://postgres:${VERIFY_PG_PASS}@${VERIFY_PG}:5432/${VERIFY_DB}"
  STORAGE_VERIFY_ARGS=()
  if [ -z "$S3_BUCKET_NORM" ]; then
    STORAGE_VERIFY_ARGS+=(
      -e S3_BUCKET=
      -e PERCA_STORAGE_DIR=/var/lib/perca/storage
      -v "${VERIFY_MEDIA_VOL}:/var/lib/perca/storage:ro"
    )
  else
    STORAGE_VERIFY_ARGS+=(
      -e S3_BUCKET="$RESTORE_S3_BUCKET_NORM"
      -e S3_KEY_PREFIX="$RESTORE_S3_PREFIX_NORM"
      -e PROD_S3_BUCKET="$S3_BUCKET_NORM"
      -e PROD_S3_KEY_PREFIX="$S3_PREFIX_NORM"
    )
  fi

  docker run --rm --network "$VERIFY_NET_ID" \
    -w /app/packages/core \
    --env-file .env.docker \
    -e DATABASE_URL="$VERIFY_DB_URL" \
    -e EXPECTED_VERIFY_DB="$VERIFY_DB" \
    "${STORAGE_VERIFY_ARGS[@]}" \
    "${PERCA_IMAGE:-perca:local}" node --input-type=module -e '
      import crypto from "node:crypto";
      import { createAppDb, createPgPool } from "./dist/db/index.js";
      import {
        createLocalStorageProvider,
        createS3StorageConfigFromEnv,
        createS3StorageProvider,
      } from "./dist/storage/index.js";
      import {
        computeSecretFingerprint,
        readDecryptedConnectorSecret,
        resolveVaultMasterKey,
      } from "./dist/vault/index.js";

      async function verifyBlob(storage, label, relPath, rawSizeBytes, expectedSha256, requireSha256) {
        const trimmedPath = typeof relPath === "string" ? relPath.trim() : "";
        if (!trimmedPath) {
          throw new Error(`Missing required storage path on ${label}`);
        }
        const expectedSize = Number(rawSizeBytes);
        if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0) {
          throw new Error(`Invalid size_bytes (${rawSizeBytes}) on ${label}`);
        }
        const normExpectedSha = typeof expectedSha256 === "string" ? expectedSha256.trim().toLowerCase() : "";
        if (requireSha256 && !normExpectedSha) {
          throw new Error(`Missing required content_sha256 on ${label}`);
        }

        const res = await storage.get(trimmedPath);
        if (!res || res.status !== 200) {
          throw new Error(`Missing or unreadable restored blob "${trimmedPath}" for ${label}`);
        }
        const hash = crypto.createHash("sha256");
        let actualBytes = 0;
        const reader = res.stream.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            actualBytes += value.byteLength;
            hash.update(value);
          }
        } finally {
          reader.releaseLock();
        }
        if (actualBytes !== expectedSize || res.totalSize !== expectedSize) {
          throw new Error(
            `Byte-length mismatch on ${label} ("${trimmedPath}"): expected ${expectedSize}, got ${actualBytes} (totalSize=${res.totalSize})`,
          );
        }
        if (normExpectedSha) {
          const actualSha = hash.digest("hex");
          if (actualSha !== normExpectedSha) {
            throw new Error(
              `SHA-256 mismatch on ${label} ("${trimmedPath}"): expected ${normExpectedSha}, got ${actualSha}`,
            );
          }
        }
      }

      const pool = createPgPool({ connectionString: process.env.DATABASE_URL, max: 2 });
      try {
        // Assert connected database is strictly the isolated verification DB
        const dbCheck = await pool.query("SELECT current_database() AS db");
        if (dbCheck.rows[0]?.db !== process.env.EXPECTED_VERIFY_DB) {
          throw new Error(`Connected to wrong DB: ${dbCheck.rows[0]?.db}`);
        }

        // Build storage provider strictly for the isolated local volume OR isolated S3 restore target
        const activeBucket = process.env.S3_BUCKET?.trim() ?? "";
        let storage;
        if (activeBucket) {
          const s3Cfg = createS3StorageConfigFromEnv(process.env);
          const normDstPrefix = (s3Cfg.keyPrefix ?? "").trim().replace(/^\/+|\/+$/g, "");
          const normProdPrefix = (process.env.PROD_S3_KEY_PREFIX ?? "").trim().replace(/^\/+|\/+$/g, "");
          if (s3Cfg.bucket === process.env.PROD_S3_BUCKET?.trim() && (!normDstPrefix || normDstPrefix === normProdPrefix)) {
            throw new Error("Verifier refused to read live production S3 bucket/prefix.");
          }
          storage = createS3StorageProvider(s3Cfg);
        } else {
          storage = createLocalStorageProvider({ rootDir: "/var/lib/perca/storage" });
        }

        // Verify ALL cached_media_assets (required path + exact size_bytes + required content_sha256)
        const media = await pool.query(
          "SELECT id, local_rel_path, size_bytes, content_sha256 FROM cached_media_assets WHERE status = '\''cached'\''",
        );
        for (const row of media.rows) {
          await verifyBlob(
            storage,
            `cached_media_assets:${row.id}`,
            row.local_rel_path,
            row.size_bytes,
            row.content_sha256,
            true,
          );
        }

        // Verify ALL manual_captures (required path + exact size_bytes + content_sha256 when stored)
        const caps = await pool.query(
          "SELECT id, stored_rel_path, size_bytes, content_sha256 FROM manual_captures",
        );
        for (const row of caps.rows) {
          await verifyBlob(
            storage,
            `manual_captures:${row.id}`,
            row.stored_rel_path,
            row.size_bytes,
            row.content_sha256,
            false,
          );
        }

        // Verify authenticated AES-256-GCM decryption + fingerprint of every restored connector_secrets row
        const secrets = await pool.query(
          "SELECT workspace_id, secret_key FROM connector_secrets",
        );
        let decryptedCount = 0;
        if (secrets.rowCount > 0) {
          const { key: masterKey } = resolveVaultMasterKey();
          const appDb = createAppDb(pool);
          for (const row of secrets.rows) {
            const decrypted = await readDecryptedConnectorSecret(
              appDb,
              row.workspace_id,
              row.secret_key,
              { masterKey },
            );
            if (
              !decrypted ||
              !decrypted.plaintext ||
              computeSecretFingerprint(decrypted.plaintext) !== decrypted.fingerprintSha256
            ) {
              throw new Error(`Failed authenticated decrypt for ${row.workspace_id}/${row.secret_key}`);
            }
            decryptedCount += 1;
          }
        }

        console.log(JSON.stringify({
          ok: true,
          status: "ISOLATED_RESTORE_VERIFIED",
          verifiedDatabase: dbCheck.rows[0].db,
          storageMode: activeBucket ? "s3-isolated" : "local-isolated",
          mediaRowsVerified: media.rowCount,
          captureRowsVerified: caps.rowCount,
          decryptedVaultRows: decryptedCount,
        }));
      } finally {
        await pool.end();
      }
    '
)
```

When performing a real disaster recovery cutover, restore into a **new** empty database (`perca_restored`), verify it as above with the original external KEK and media store, then stop writers and atomically rename databases (`ALTER DATABASE perca RENAME TO perca_old; ALTER DATABASE perca_restored RENAME TO perca;`) before restarting `api` and `worker`.

---

## 3. SQLite -> Postgres 16 Cutover & Forward-Recovery Procedure

> **Point of No Return:** The exact moment production traffic switches to Perca v2 and Postgres 16 accepts its first production write.
> - **Pre-cutover rollback:** Instantaneous — keep the legacy Next.js server pointed at the untouched SQLite file (`data/benchmark.db`). The Online Backup staging command reads `data/benchmark.db` strictly in `readonly` mode and never mutates the source database.
> - **Post-cutover recovery (Forward-Only):** Once Postgres accepts writes, **do NOT roll back to SQLite**. Recover strictly forward using container image rollback, Postgres `pg_dump`/PITR snapshots, and targeted forward fixes. Keep the archived pre-cutover SQLite snapshot outside the git checkout as a read-only forensic reference.

### Key Cutover Invariants
1. **Storage target parity (`P0.1`):** All three migration commands below inspect `S3_BUCKET` using the exact same rule as `apps/api/src/runtime/storage.ts` (`S3_BUCKET` set -> S3 bucket, no `--storage-dir`; `S3_BUCKET` unset -> `--storage-dir /var/lib/perca/storage` writing directly into `perca_media`). Verify the printed storage target before publishing.
2. **WAL-safe Online Backup staging (`P0.2`):** The legacy app enables SQLite WAL mode. A cleanly closed WAL database removes `-wal`/`-shm` while staying in WAL mode; opening it on a `:ro` mount fails with `SQLITE_READONLY_DIRECTORY` when SQLite tries to create transient `-shm`. Always stage a frozen Online Backup snapshot into **writable scratch space** (`~/perca-backups/cutover-staging`, mounted `:rw` at `/mnt/staging`), keep `$(pwd)/data` mounted `:ro` strictly for legacy blobs (`--source-data-dir`), and run **both** the live import and `--dry-run --resume-verified` verification against that **exact same frozen snapshot**.

### Phase 1 — Prepare Target Schema, Stage Online Backup & Dry-Run Rehearsal ($0.00 Live Spend, Zero Writes)

```bash
mkdir -p -m 700 ~/perca-backups/cutover-staging ~/perca-backups/cutover-archives

# 1. Start ONLY postgres and apply baseline Drizzle migrations (keep api & worker stopped)
docker compose -f docker-compose.prod.yml --env-file .env.docker up -d postgres
docker compose -f docker-compose.prod.yml --env-file .env.docker run --rm migrate

# 2. Stage a rehearsal Online Backup snapshot into writable scratch outside the git checkout
# (works on BOTH active WAL DBs and cleanly closed WAL DBs with no -wal/-shm sidecars;
# never mutates ./data/benchmark.db)
REHEARSAL_SNAP="$HOME/perca-backups/cutover-staging/benchmark.rehearsal.sqlite"
rm -f "$REHEARSAL_SNAP" "${REHEARSAL_SNAP}-wal" "${REHEARSAL_SNAP}-shm"
pnpm --filter @perca/core exec node -e '
  import("better-sqlite3").then(async ({ default: Database }) => {
    const src = new Database(process.argv[1], { readonly: true, fileMustExist: true });
    try { await src.backup(process.argv[2]); } finally { src.close(); }
  });
' "$(pwd)/data/benchmark.db" "$REHEARSAL_SNAP"

# 3. Dry-run rehearsal against the active Postgres + active storage target (0 DB/blob writes)
docker compose -f docker-compose.prod.yml --env-file .env.docker run --rm --no-deps \
  -v "$HOME/perca-backups/cutover-staging:/mnt/staging" \
  -v "$(pwd)/data:/mnt/legacy-data:ro" \
  api sh -ec '
    export DATABASE_URL="$(node -e "import(\"./apps/api/dist/runtime/database-url.js\").then(m => process.stdout.write(m.resolveDatabaseUrl()))")"
    if [ -n "$(printf '%s' "${S3_BUCKET:-}" | tr -d '[:space:]')" ]; then
      echo "VERIFY_TARGET_STORAGE=s3 bucket=${S3_BUCKET} endpoint=${S3_ENDPOINT:-unset} prefix=${S3_KEY_PREFIX:-}"
      STORAGE_ARGS=""
    else
      echo "VERIFY_TARGET_STORAGE=local dir=/var/lib/perca/storage"
      STORAGE_ARGS="--storage-dir /var/lib/perca/storage"
    fi
    # shellcheck disable=SC2086
    node packages/core/dist/migration/cli.js \
      --source-db /mnt/staging/benchmark.rehearsal.sqlite \
      --source-data-dir /mnt/legacy-data \
      $STORAGE_ARGS \
      --workspace-id default \
      --dry-run \
      --verify-vault \
      --json
  '
```

Verify the printed `VERIFY_TARGET_STORAGE` matches your runtime configuration, lineage detection (`v7` or `m0_v9_plus`), zero PK/slug collisions, early vault KEK check pass, and streaming blob SHA-256 audit.

### Phase 2 — Controlled Write Freeze, Pre-Cutover Checkpoint & Frozen Snapshot

1. Stop the legacy Next.js server and any scheduled collectors so zero writers touch `data/benchmark.db`.
2. Confirm both v2 `api` and `worker` remain stopped (`docker compose -f docker-compose.prod.yml --env-file .env.docker stop api worker`).
3. Take a pre-cutover `pg_dump` checkpoint of the actual target Postgres database into `~/perca-backups/`.
4. Create the **single frozen Online Backup snapshot** in writable scratch space (used by both live import and verification below):

```bash
FROZEN_SNAP="$HOME/perca-backups/cutover-staging/benchmark.frozen.sqlite"
rm -f "$FROZEN_SNAP" "${FROZEN_SNAP}-wal" "${FROZEN_SNAP}-shm"
pnpm --filter @perca/core exec node -e '
  import("better-sqlite3").then(async ({ default: Database }) => {
    const src = new Database(process.argv[1], { readonly: true, fileMustExist: true });
    try { await src.backup(process.argv[2]); } finally { src.close(); }
  });
' "$(pwd)/data/benchmark.db" "$FROZEN_SNAP"
```

### Phase 3 — Two-Phase Staged Cutover & Same-Target Verification

```bash
# 1. Live two-phase cutover from the frozen snapshot into the active Postgres + storage target
docker compose -f docker-compose.prod.yml --env-file .env.docker run --rm --no-deps \
  -v "$HOME/perca-backups/cutover-staging:/mnt/staging" \
  -v "$(pwd)/data:/mnt/legacy-data:ro" \
  -v "$HOME/perca-backups/cutover-archives:/mnt/archives" \
  api sh -ec '
    export DATABASE_URL="$(node -e "import(\"./apps/api/dist/runtime/database-url.js\").then(m => process.stdout.write(m.resolveDatabaseUrl()))")"
    if [ -n "$(printf '%s' "${S3_BUCKET:-}" | tr -d '[:space:]')" ]; then
      echo "VERIFY_TARGET_STORAGE=s3 bucket=${S3_BUCKET} endpoint=${S3_ENDPOINT:-unset} prefix=${S3_KEY_PREFIX:-}"
      STORAGE_ARGS=""
    else
      echo "VERIFY_TARGET_STORAGE=local dir=/var/lib/perca/storage"
      STORAGE_ARGS="--storage-dir /var/lib/perca/storage"
    fi
    # shellcheck disable=SC2086
    node packages/core/dist/migration/cli.js \
      --source-db /mnt/staging/benchmark.frozen.sqlite \
      --source-data-dir /mnt/legacy-data \
      $STORAGE_ARGS \
      --workspace-id default \
      --require-write-freeze \
      --confirm-write-freeze \
      --keep-snapshot-at /mnt/archives/benchmark.pre-v2.sqlite \
      --verify-vault
  '

# 2. Idempotent zero-write verification using the EXACT SAME frozen snapshot, Postgres DB & storage target
docker compose -f docker-compose.prod.yml --env-file .env.docker run --rm --no-deps \
  -v "$HOME/perca-backups/cutover-staging:/mnt/staging" \
  -v "$(pwd)/data:/mnt/legacy-data:ro" \
  api sh -ec '
    export DATABASE_URL="$(node -e "import(\"./apps/api/dist/runtime/database-url.js\").then(m => process.stdout.write(m.resolveDatabaseUrl()))")"
    if [ -n "$(printf '%s' "${S3_BUCKET:-}" | tr -d '[:space:]')" ]; then
      echo "VERIFY_TARGET_STORAGE=s3 bucket=${S3_BUCKET} endpoint=${S3_ENDPOINT:-unset} prefix=${S3_KEY_PREFIX:-}"
      STORAGE_ARGS=""
    else
      echo "VERIFY_TARGET_STORAGE=local dir=/var/lib/perca/storage"
      STORAGE_ARGS="--storage-dir /var/lib/perca/storage"
    fi
    # shellcheck disable=SC2086
    node packages/core/dist/migration/cli.js \
      --source-db /mnt/staging/benchmark.frozen.sqlite \
      --source-data-dir /mnt/legacy-data \
      $STORAGE_ARGS \
      --workspace-id default \
      --dry-run \
      --resume-verified \
      --verify-vault \
      --json
  '
```

Confirm `VERIFY_TARGET_STORAGE` matches production, `resumedVerified === true`, and `verification.ok === true`, then start `api` + `worker` (`docker compose -f docker-compose.prod.yml --env-file .env.docker up -d`).

### Phase 4 — Post-Cutover Vault Key Upgrade (`key_version = 0 -> 1`)

```bash
docker compose -f docker-compose.prod.yml --env-file .env.docker run --rm --no-deps \
  api sh -ec '
    export DATABASE_URL="$(node -e "import(\"./apps/api/dist/runtime/database-url.js\").then(m => process.stdout.write(m.resolveDatabaseUrl()))")"
    node packages/core/dist/migration/cli.js \
      --reencrypt-vault-only \
      --workspace-id default
  '
```

Keep `~/perca-backups/cutover-archives/benchmark.pre-v2.sqlite` archived in read-only cold storage strictly outside the git checkout, and clean up `~/perca-backups/cutover-staging` after cutover sign-off.

---

## 4. 15-Minute Migration to Any VPS (OVH / Infomaniak / Hetzner / Scaleway)

No code changes are required — only environment variables and a TLS reverse proxy.

### Step 1 — Provision & Copy Stack (~5 min)

1. Provision any 2 vCPU / 4 GB RAM Linux VPS with Docker Engine + Compose plugin and Caddy installed.
2. Push or load the `perca` image (`docker save perca:local | gzip | ssh vps 'docker load'`, or pull from a private registry and set `PERCA_IMAGE`).
3. Copy `docker-compose.prod.yml`, `docker/postgres/init-prod/01-init-extensions.sql`, and create `.env.docker` (`umask 077 && chmod 600 .env.docker`) with:
   - `APP_URL=https://perca.example.com`
   - Strong URL-safe `PERCA_PG_PASSWORD` (`openssl rand -hex 24`), `BETTER_AUTH_SECRET` (`openssl rand -hex 32`), and `PERCA_VAULT_KEY` (`openssl rand -hex 32`) or UID-1000 `0600` `PERCA_VAULT_KEY_FILE` mount
   - Optional S3 credentials (`S3_BUCKET`, `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_FORCE_PATH_STYLE=true` for Infomaniak Ceph S3 / Hetzner, or `S3_REGION=auto` for Cloudflare R2).
4. If migrating existing local data from OrbStack: take a quiesced backup (Section 2), restore into a fresh empty Postgres DB on the VPS with `pg_restore --exit-on-error --no-owner`, restore `perca_media` (or sync to S3), and carry over the matching external Vault KEK.

### Step 2 — Configure Caddy Reverse Proxy (~5 min)

Create `/etc/caddy/Caddyfile` (SSE streaming requires unbuffered flushing so `/api/runs/:id/events` delivers live events immediately):

```caddyfile
perca.example.com {
    encode zstd gzip

    # Unbuffered SSE stream for live run progress
    handle /api/runs/*/events {
        reverse_proxy 127.0.0.1:3001 {
            flush_interval -1
            header_up X-Forwarded-Proto {scheme}
            header_down X-Accel-Buffering no
        }
    }

    # All API, MCP, health, and same-origin SPA traffic
    handle {
        reverse_proxy 127.0.0.1:3001 {
            header_up X-Forwarded-Proto {scheme}
        }
    }
}
```

> Because `api` inspects `X-Forwarded-Proto: https`, it automatically emits `Strict-Transport-Security: max-age=31536000; includeSubDomains` behind Caddy while keeping localhost plain HTTP unpinned.

Reload Caddy (`sudo systemctl reload caddy`), start the stack, and run one-shot owner bootstrap if initializing a fresh database:

```bash
docker compose -f docker-compose.prod.yml --env-file .env.docker up -d
curl -fsS https://perca.example.com/health/ready
```

### Alternative: Managed Container + Serverless Postgres (Zero Code Changes)

To deploy on **Google Cloud Run (`europe-west9`) + Neon Postgres + Cloudflare R2**:
1. Point `DATABASE_URL` to Neon's **direct (unpooled)** session-preserving endpoint (required by Postgres `LISTEN/NOTIFY` and `pg-boss`).
2. Set `S3_BUCKET`, `S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com`, `S3_REGION=auto`, `S3_FORCE_PATH_STYLE=false`, and R2 credentials.
3. Run `node apps/api/dist/cli/migrate.js` as a Cloud Run Job before rollout, deploy `api` (`CMD ["node", "apps/api/dist/index.js"]`), and run `worker` (`CMD ["node", "apps/api/dist/worker/index.js"]`) as an always-on worker instance/container.

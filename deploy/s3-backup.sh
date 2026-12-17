#!/usr/bin/env bash
set -euo pipefail

# Compressed PostgreSQL + pgvector backup script with SHA-256 checksum & SSE-S3 AES256 encryption.
# Required env: S3_BACKUP_BUCKET (e.g. vigil-ai-backups-yourname)

S3_BUCKET="${S3_BACKUP_BUCKET:?Set S3_BACKUP_BUCKET before running backup}"
PG_USER="${POSTGRES_USER:-vigil}"
PG_DB="${POSTGRES_DB:-vigil}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="/tmp/vigil-pg-${STAMP}.sql.gz"
SHA_OUT="${OUT}.sha256"

docker exec vigil-postgres pg_dump -U "$PG_USER" "$PG_DB" | gzip > "$OUT"
shasum -a 256 "$OUT" > "$SHA_OUT"

aws s3 cp "$OUT" "s3://${S3_BUCKET}/postgres-backups/vigil-pg-${STAMP}.sql.gz" --sse AES256
aws s3 cp "$SHA_OUT" "s3://${S3_BUCKET}/postgres-backups/vigil-pg-${STAMP}.sql.gz.sha256" --sse AES256
rm -f "$OUT" "$SHA_OUT"

echo "Uploaded encrypted backup + SHA-256 checksum to s3://${S3_BUCKET}/postgres-backups/vigil-pg-${STAMP}.sql.gz"

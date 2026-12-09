#!/usr/bin/env bash
set -euo pipefail

# Compressed PostgreSQL + pgvector backup script pushing daily snapshots to AWS S3.
# Required env: S3_BACKUP_BUCKET (e.g. vigil-ai-backups-yourname)

S3_BUCKET="${S3_BACKUP_BUCKET:?Set S3_BACKUP_BUCKET before running backup}"
PG_USER="${POSTGRES_USER:-vigil}"
PG_DB="${POSTGRES_DB:-vigil}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="/tmp/vigil-pg-${STAMP}.sql.gz"

docker exec vigil-postgres pg_dump -U "$PG_USER" "$PG_DB" | gzip > "$OUT"
aws s3 cp "$OUT" "s3://${S3_BUCKET}/postgres-backups/vigil-pg-${STAMP}.sql.gz"
rm -f "$OUT"

echo "Uploaded backup to s3://${S3_BUCKET}/postgres-backups/vigil-pg-${STAMP}.sql.gz"


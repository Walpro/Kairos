#!/bin/bash
set -euo pipefail
# Kairos Restic Backup Script (Google Drive)
# Requires RESTIC_PASSWORD in .env and an rclone remote named 'gdrive'.

SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" &> /dev/null && pwd )"
PROJECT_DIR="$( cd "$SCRIPT_DIR/.." && pwd )"
STATUS_FILE="$PROJECT_DIR/vault/.backup_status.json"

write_status() {
  local status="$1"
  local message="${2:-}"
  local ts
  ts="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  if [ -n "$message" ]; then
    local escaped="${message//\"/\'}"
    printf '{"lastRunIso":"%s","status":"%s","message":"%s"}\n' "$ts" "$status" "$escaped" > "$STATUS_FILE"
  else
    printf '{"lastSuccessIso":"%s","lastRunIso":"%s","status":"%s"}\n' "$ts" "$ts" "$status" > "$STATUS_FILE"
  fi
}

on_error() {
  local code=$?
  echo "ERROR: Backup failed with exit code $code"
  write_status "error" "Backup failed with exit code $code"
  exit "$code"
}
trap on_error ERR

source "$PROJECT_DIR/.env"

if [ -z "${RESTIC_PASSWORD:-}" ]; then
  echo "ERROR: RESTIC_PASSWORD missing in .env. Skipping backup."
  write_status "error" "RESTIC_PASSWORD missing in .env"
  exit 1
fi
export RESTIC_PASSWORD
export RESTIC_REPOSITORY="rclone:gdrive:KairosBackups"

# Initialize repository if it doesn't exist
sudo -E restic snapshots >/dev/null 2>&1 || sudo -E restic init

# Collect backup targets (code repo without secrets/build artifacts + SQLite state + optional CouchDB)
BACKUP_TARGETS=("$PROJECT_DIR")
if [ -d "/var/lib/docker/volumes/kairos_kairos_state/_data" ]; then
  BACKUP_TARGETS+=("/var/lib/docker/volumes/kairos_kairos_state/_data")
fi
if [ -d "/var/lib/docker/volumes/kairos_couchdb_data/_data" ]; then
  BACKUP_TARGETS+=("/var/lib/docker/volumes/kairos_couchdb_data/_data")
fi

echo "Starting Restic backup to Google Drive..."
sudo -E restic backup \
  --exclude "$PROJECT_DIR/.env" \
  --exclude "$PROJECT_DIR/agent/node_modules" \
  --exclude "$PROJECT_DIR/agent/dist" \
  --exclude "$PROJECT_DIR/vault/.backup_status.json" \
  "${BACKUP_TARGETS[@]}"

# Prune old backups (keep last 7 daily snapshots)
sudo -E restic forget --keep-daily 7 --prune

write_status "ok"
echo "Backup complete!"

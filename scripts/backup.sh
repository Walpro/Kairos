#!/bin/bash
set -euo pipefail
# Kairos Agnostic Restic Backup Script
# Supports local path, file:, sftp:, s3: (R2/B2/Hetzner), b2:, rest:, or rclone: via RESTIC_REPOSITORY.
# Defaults to /home/ubuntu/backups/kairos-restic if RESTIC_REPOSITORY is unset.

SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" &> /dev/null && pwd -P )"
PROJECT_DIR="$( cd "$SCRIPT_DIR/.." && pwd -P )"
VAULT_DIR="$PROJECT_DIR/vault"
STATUS_FILE="$VAULT_DIR/.backup_status.json"
TARGET_SCOPE="unknown"

write_status() {
  local status="$1"
  local message="${2:-}"
  local ts
  ts="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  mkdir -p "$VAULT_DIR"
  local tmp_file
  tmp_file="$(mktemp "$VAULT_DIR/.backup_status.XXXXXX.tmp")"
  python3 - "$ts" "$status" "$TARGET_SCOPE" "$message" "$tmp_file" <<'PY'
import json, sys
ts, status, scope, message, out_path = sys.argv[1:6]
obj = {"lastRunIso": ts, "status": status, "targetScope": scope}
if message:
    obj["message"] = message
else:
    obj["lastSuccessIso"] = ts
with open(out_path, "w", encoding="utf-8") as f:
    json.dump(obj, f)
    f.write("\n")
PY
  chmod 0644 "$tmp_file"
  if [ "$(id -u)" -eq 0 ]; then
    local vault_uid vault_gid
    vault_uid="$(stat -c '%u' "$VAULT_DIR" 2>/dev/null || stat -f '%u' "$VAULT_DIR" 2>/dev/null || echo "")"
    vault_gid="$(stat -c '%g' "$VAULT_DIR" 2>/dev/null || stat -f '%g' "$VAULT_DIR" 2>/dev/null || echo "")"
    if [ -n "$vault_uid" ] && [ -n "$vault_gid" ]; then
      chown "${vault_uid}:${vault_gid}" "$tmp_file" 2>/dev/null || true
    fi
  fi
  mv "$tmp_file" "$STATUS_FILE"
}

on_error() {
  local code=$?
  echo "ERROR: Backup failed with exit code $code"
  write_status "error" "Backup failed with exit code $code"
  exit "$code"
}
trap on_error ERR

run_restic() {
  local restic_cmd="${RESTIC_BIN:-restic}"
  if [ "$(id -u)" -eq 0 ] || [ "${KAIROS_BACKUP_NO_SUDO:-0}" = "1" ]; then
    "$restic_cmd" "$@"
  else
    sudo --preserve-env=RESTIC_PASSWORD,RESTIC_REPOSITORY,AWS_ACCESS_KEY_ID,AWS_SECRET_ACCESS_KEY,AWS_DEFAULT_REGION,AWS_SESSION_TOKEN "$restic_cmd" "$@"
  fi
}

source "$PROJECT_DIR/.env"

RAW_VAULT="${VAULT_HOST_PATH:-./vault}"
if [[ "$RAW_VAULT" == "~/"* ]]; then
  RAW_VAULT="${HOME}/${RAW_VAULT#\~/}"
elif [[ "$RAW_VAULT" != /* ]]; then
  RAW_VAULT="$PROJECT_DIR/$RAW_VAULT"
fi
VAULT_DIR="$(realpath -m "$RAW_VAULT")"
STATUS_FILE="$VAULT_DIR/.backup_status.json"

if [ -z "${RESTIC_PASSWORD:-}" ]; then
  echo "ERROR: RESTIC_PASSWORD missing in .env. Skipping backup."
  write_status "error" "RESTIC_PASSWORD missing in .env"
  exit 1
fi
export RESTIC_PASSWORD
export RESTIC_REPOSITORY="${RESTIC_REPOSITORY:-/home/ubuntu/backups/kairos-restic}"

# Pass through optional S3-compatible credentials when configured
for var in AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_DEFAULT_REGION AWS_SESSION_TOKEN; do
  if [ -n "${!var:-}" ]; then
    export "$var"
  fi
done

EXTRA_EXCLUDES=()
case "$RESTIC_REPOSITORY" in
  sftp:*|rest:*|s3:*|b2:*|azure:*|gs:*|rclone:*|swift:*|http:*|https:*)
    TARGET_SCOPE="offsite"
    ;;
  *)
    TARGET_SCOPE="local"
    RAW_LOCAL_PATH="${RESTIC_REPOSITORY#file:}"
    if [[ "$RAW_LOCAL_PATH" == "~/"* ]]; then
      RAW_LOCAL_PATH="${HOME}/${RAW_LOCAL_PATH#\~/}"
    elif [[ "$RAW_LOCAL_PATH" != /* ]]; then
      RAW_LOCAL_PATH="$PROJECT_DIR/$RAW_LOCAL_PATH"
    fi
    mkdir -p "$(dirname "$RAW_LOCAL_PATH")"
    REAL_REPO="$(realpath -m "$RAW_LOCAL_PATH")"
    export RESTIC_REPOSITORY="$REAL_REPO"
    EXTRA_EXCLUDES+=(--exclude "$REAL_REPO")
    ;;
esac

# Initialize repository if it doesn't exist
run_restic snapshots >/dev/null 2>&1 || run_restic init

# Collect backup targets (code repo without secrets/build artifacts/backups + external vault + SQLite state + optional CouchDB)
BACKUP_TARGETS=("$PROJECT_DIR")
if [[ "$VAULT_DIR" != "$PROJECT_DIR" && "$VAULT_DIR" != "$PROJECT_DIR/"* && -d "$VAULT_DIR" ]]; then
  BACKUP_TARGETS+=("$VAULT_DIR")
  EXTRA_EXCLUDES+=(--exclude "$VAULT_DIR/.env" --exclude "$VAULT_DIR/.backup_status.json")
fi
if [ -d "/var/lib/docker/volumes/kairos_kairos_state/_data" ]; then
  BACKUP_TARGETS+=("/var/lib/docker/volumes/kairos_kairos_state/_data")
fi
if [ -d "/var/lib/docker/volumes/kairos_couchdb_data/_data" ]; then
  BACKUP_TARGETS+=("/var/lib/docker/volumes/kairos_couchdb_data/_data")
fi

echo "Starting Restic backup (scope=$TARGET_SCOPE)..."
run_restic backup \
  --exclude "$PROJECT_DIR/.env" \
  --exclude "$PROJECT_DIR/agent/.env" \
  --exclude "$PROJECT_DIR/vault/.env" \
  --exclude "$PROJECT_DIR/backups" \
  --exclude "$PROJECT_DIR/agent/node_modules" \
  --exclude "$PROJECT_DIR/agent/dist" \
  --exclude "$PROJECT_DIR/vault/.backup_status.json" \
  ${EXTRA_EXCLUDES[@]+"${EXTRA_EXCLUDES[@]}"} \
  "${BACKUP_TARGETS[@]}"

# Prune old backups (keep last 7 daily snapshots)
run_restic forget --keep-daily 7 --prune

write_status "ok"
echo "Backup complete (scope=$TARGET_SCOPE)!"

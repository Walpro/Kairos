#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" &> /dev/null && pwd -P )"
REPO_DIR="$( cd "$SCRIPT_DIR/.." && pwd -P )"

if command -v docker >/dev/null 2>&1; then
  if ! docker compose version >/dev/null 2>&1; then
    echo "WARNING: Docker Compose v2 ('docker compose') not found. You can still generate .env/vault templates." >&2
  fi
else
  echo "WARNING: Docker is not installed. You will need Docker to run Kairos after setup." >&2
fi

# Detect optional --project-dir override so Docker mounts only the target directory
TARGET_DIR="$REPO_DIR"
FORWARD_ARGS=()
EXPECT_PROJECT_DIR=0
for arg in "$@"; do
  if [ "$EXPECT_PROJECT_DIR" -eq 1 ]; then
    if [ -z "$arg" ] || [[ "$arg" == -* ]]; then
      echo "ERROR: Invalid or missing value for --project-dir" >&2
      exit 2
    fi
    TARGET_DIR="$arg"
    EXPECT_PROJECT_DIR=0
    continue
  fi
  case "$arg" in
    --project-dir)
      EXPECT_PROJECT_DIR=1
      ;;
    --project-dir=*)
      TARGET_DIR="${arg#--project-dir=}"
      if [ -z "$TARGET_DIR" ] || [[ "$TARGET_DIR" == -* ]]; then
        echo "ERROR: Invalid or missing value for --project-dir" >&2
        exit 2
      fi
      ;;
    *)
      FORWARD_ARGS+=("$arg")
      ;;
  esac
done

if [ "$EXPECT_PROJECT_DIR" -eq 1 ] || [ -z "$TARGET_DIR" ]; then
  echo "ERROR: Missing value for --project-dir" >&2
  exit 2
fi

mkdir -p -- "$TARGET_DIR"
TARGET_DIR="$( cd -- "$TARGET_DIR" && pwd -P )"

if command -v node >/dev/null 2>&1 && [ -d "$REPO_DIR/agent/node_modules" ]; then
  if [ ! -f "$REPO_DIR/agent/dist/setup.js" ] && command -v npm >/dev/null 2>&1; then
    (cd "$REPO_DIR/agent" && npm run build)
  fi
  if [ -f "$REPO_DIR/agent/dist/setup.js" ]; then
    exec node "$REPO_DIR/agent/dist/setup.js" --project-dir "$TARGET_DIR" ${FORWARD_ARGS[@]+"${FORWARD_ARGS[@]}"}
  fi
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: Neither Node.js nor Docker is available to run Kairos setup." >&2
  exit 1
fi

if ! docker image inspect kairos-kairos-agent:local >/dev/null 2>&1; then
  echo "Building Kairos image (first run)..."
  (cd "$REPO_DIR" && docker compose build kairos-agent)
fi

TTY_FLAGS=""
if [ -t 0 ] && [ -t 1 ]; then
  TTY_FLAGS="-it"
fi

exec docker run --rm $TTY_FLAGS --network=none \
  --user "$(id -u):$(id -g)" \
  -v "$TARGET_DIR:/workspace" \
  kairos-kairos-agent:local \
  node /usr/src/app/dist/setup.js --project-dir /workspace ${FORWARD_ARGS[@]+"${FORWARD_ARGS[@]}"}

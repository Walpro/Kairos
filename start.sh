#!/bin/bash
set -euo pipefail

REPO_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" &> /dev/null && pwd -P )"
cd "$REPO_DIR"

FORCE_SETUP=0
for arg in "$@"; do
  if [ "$arg" = "--setup" ]; then
    FORCE_SETUP=1
  fi
done

if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
  echo "Docker Compose v2 is required to run Kairos." >&2
  echo "Install Docker Desktop (https://www.docker.com/products/docker-desktop/) and try again." >&2
  exit 1
fi

if ! docker info >/dev/null 2>&1; then
  echo "Docker is not running yet." >&2
  echo "1. Open Docker Desktop (or start the Docker service)." >&2
  echo "2. Wait until Docker says it is running." >&2
  echo "3. Run this launcher again." >&2
  exit 1
fi

open_url() {
  local target="$1"
  if command -v open >/dev/null 2>&1 && [ "$(uname -s)" = "Darwin" ]; then
    open "$target" >/dev/null 2>&1 || true
  elif command -v xdg-open >/dev/null 2>&1 && { [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; }; then
    xdg-open "$target" >/dev/null 2>&1 || true
  fi
}

pick_port() {
  local p=8787
  if command -v python3 >/dev/null 2>&1; then
    python3 - <<'PY'
import socket
for candidate in (8787, 8788, 8789):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        try:
            s.bind(("127.0.0.1", candidate))
            print(candidate)
            break
        except OSError:
            continue
else:
    print(8787)
PY
    return
  fi
  echo "$p"
}

generate_nonce() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 24
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c "import secrets; print(secrets.token_hex(24))"
  else
    node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
  fi
}

read_env_value() {
  local key="$1"
  local file="$2"
  [ -f "$file" ] || return 0
  python3 - "$key" "$file" <<'PY'
import sys
key, path = sys.argv[1], sys.argv[2]
prefix = key + "="
with open(path, "r", encoding="utf-8", errors="ignore") as f:
    for line in f:
        s = line.strip()
        if not s or s.startswith("#") or not s.startswith(prefix):
            continue
        val = s[len(prefix):].strip()
        if len(val) >= 2 and ((val[0] == "'" and val[-1] == "'") or (val[0] == '"' and val[-1] == '"')):
            val = val[1:-1]
        print(val)
        break
PY
}

seed_vault_host_templates() {
  local env_file="$REPO_DIR/.env"
  local raw_vault="./vault"
  if command -v python3 >/dev/null 2>&1; then
    local parsed
    parsed="$(read_env_value "VAULT_HOST_PATH" "$env_file")"
    if [ -n "$parsed" ]; then
      raw_vault="$parsed"
    fi
  fi
  if [[ "$raw_vault" == "~/"* ]]; then
    raw_vault="${HOME}/${raw_vault#\~/}"
  elif [[ "$raw_vault" != /* ]]; then
    raw_vault="$REPO_DIR/$raw_vault"
  fi

  if [ -L "$raw_vault" ]; then
    echo "Refusing to seed vault through a symlink: $raw_vault" >&2
    exit 1
  fi
  mkdir -p "$raw_vault/09-Goals"
  if [ -L "$raw_vault/09-Goals" ]; then
    echo "Refusing to seed 09-Goals through a symlink: $raw_vault/09-Goals" >&2
    exit 1
  fi

  local copy_if_missing
  copy_if_missing() {
    local src="$1"
    local dst="$2"
    if [ ! -e "$dst" ] && [ ! -L "$dst" ] && [ -f "$src" ]; then
      cp "$src" "$dst"
    fi
  }

  copy_if_missing "$REPO_DIR/vault.example/SOUL.example.md" "$raw_vault/SOUL.md"
  copy_if_missing "$REPO_DIR/vault.example/USER.example.md" "$raw_vault/USER.md"
  copy_if_missing "$REPO_DIR/vault.example/Inbox.example.md" "$raw_vault/Inbox.md"
  if [ -f "$REPO_DIR/.kairos_seed_goals.md" ] && [ ! -L "$REPO_DIR/.kairos_seed_goals.md" ]; then
    copy_if_missing "$REPO_DIR/.kairos_seed_goals.md" "$raw_vault/09-Goals/Goals.md"
    rm -f "$REPO_DIR/.kairos_seed_goals.md"
  else
    copy_if_missing "$REPO_DIR/vault.example/Goals.example.md" "$raw_vault/09-Goals/Goals.md"
  fi
}

ALREADY_CONFIGURED=0
if [ -f "$REPO_DIR/.env" ]; then
  ALREADY_CONFIGURED=1
fi

if [ "$ALREADY_CONFIGURED" -eq 0 ] || [ "$FORCE_SETUP" -eq 1 ]; then
  PORT="$(pick_port)"
  NONCE="$(generate_nonce)"
  SETUP_URL="http://127.0.0.1:${PORT}/?token=${NONCE}"
  EXTRA_FLAG=""
  if [ "$FORCE_SETUP" -eq 1 ]; then
    EXTRA_FLAG="--force"
  fi

  echo "Opening Guided Setup in your browser:"
  echo "  $SETUP_URL"
  (sleep 1 && open_url "$SETUP_URL") &

  if command -v node >/dev/null 2>&1 && [ -f "$REPO_DIR/agent/dist/setup.js" ] && [ -d "$REPO_DIR/agent/node_modules" ]; then
    KAIROS_SETUP_NONCE="$NONCE" node "$REPO_DIR/agent/dist/setup.js" --project-dir "$REPO_DIR" --web --web-port "$PORT" $EXTRA_FLAG
  else
    if ! docker image inspect kairos-kairos-agent:local >/dev/null 2>&1; then
      echo "Preparing Kairos (first time only — ~30 seconds)..."
      docker compose build kairos-agent
    fi
    docker run --rm \
      -p "127.0.0.1:${PORT}:${PORT}" \
      -e "KAIROS_SETUP_NONCE=${NONCE}" \
      -e "KAIROS_SETUP_IN_DOCKER=1" \
      --user "$(id -u):$(id -g)" \
      -v "$REPO_DIR:/workspace" \
      kairos-kairos-agent:local \
      node /usr/src/app/dist/setup.js --project-dir /workspace --web --web-port "$PORT" $EXTRA_FLAG
  fi

  if [ ! -f "$REPO_DIR/.env" ]; then
    echo "Setup was closed before finishing. Run this launcher again anytime." >&2
    exit 1
  fi
  seed_vault_host_templates
fi

echo "Starting Kairos..."
docker compose up -d kairos-agent

for _ in $(seq 1 8); do
  if docker compose exec -T kairos-agent node -e "fetch('http://127.0.0.1:8080/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
    break
  fi
  sleep 2
done

echo "✅ Kairos is running at http://127.0.0.1:8787"
if [ "$ALREADY_CONFIGURED" -eq 1 ] && [ "$FORCE_SETUP" -eq 0 ]; then
  open_url "http://127.0.0.1:8787"
fi

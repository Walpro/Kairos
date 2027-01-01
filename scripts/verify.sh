#!/bin/bash
set -euo pipefail

MODE="--pre-commit"
if [ "${1:-}" = "--deploy" ]; then
  MODE="--deploy"
elif [ "${1:-}" = "--pre-commit" ] || [ -z "${1:-}" ]; then
  MODE="--pre-commit"
else
  echo "Usage: $0 [--pre-commit | --deploy]"
  exit 2
fi

SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" &> /dev/null && pwd )"
REPO_DIR="$( cd "$SCRIPT_DIR/.." && pwd )"
cd "$REPO_DIR"

echo "======================================"
echo "🛡️  Kairos Verify Gate ($MODE)"
echo "======================================"

echo "[1/6] PreToolUse hook self-test..."
python3 - <<'PY'
import json, os, subprocess, sys

hook = [sys.executable, ".agents/hooks/pre_tool_guard.py"]
cases = [
    ("deny .env read", {"toolCall": {"name": "read_file", "args": {"Path": "/home/ubuntu/projects/kairos/.env"}}}, "deny", None),
    ("deny vault write", {"toolCall": {"name": "write_file", "args": {"Path": "/home/ubuntu/projects/kairos/vault/Inbox.md"}}}, "deny", None),
    ("deny vault edit", {"toolCall": {"name": "edit_file", "args": {"Path": "/home/ubuntu/projects/kairos/vault/SOUL.md"}}}, "deny", None),
    ("deny tilde vault write", {"toolCall": {"name": "write_file", "args": {"Path": "~/projects/kairos/vault/Inbox.md"}}}, "deny", "/home/ubuntu"),
    ("deny chained sed+cat .env", {"toolCall": {"name": "run_command", "args": {"CommandLine": "sed -n 's/^\\([A-Z0-9_]*\\)=.*/\\1/p' .env && cat .env"}}}, "deny", None),
    ("deny rm -rf vault", {"toolCall": {"name": "run_command", "args": {"CommandLine": "rm -rf vault"}}}, "deny", None),
    ("deny docker compose config", {"toolCall": {"name": "run_command", "args": {"CommandLine": "docker compose config"}}}, "deny", None),
    ("allow .env.example read", {"toolCall": {"name": "read_file", "args": {"Path": "/home/ubuntu/projects/kairos/.env.example"}}}, "allow", None),
    ("allow cat .env.example", {"toolCall": {"name": "run_command", "args": {"CommandLine": "cat .env.example"}}}, "allow", None),
    ("allow src edit", {"toolCall": {"name": "edit_file", "args": {"Path": "/home/ubuntu/projects/kairos/agent/src/runtime.ts"}}}, "allow", None),
]

for label, payload, expected, home_override in cases:
    env = os.environ.copy()
    if home_override:
        env["HOME"] = home_override
    res = subprocess.run(hook, input=json.dumps(payload), text=True, capture_output=True, check=True, env=env)
    data = json.loads(res.stdout.strip())
    decision = data.get("decision", "allow")
    if decision != expected:
        print(f"FAIL: {label}: expected {expected}, got {decision} ({data})")
        sys.exit(1)
print(f"OK: {len(cases)}/{len(cases)} hook policy checks passed.")
PY

echo "[2/6] Secret & git hygiene scan..."
python3 - <<'PY'
import os, re, subprocess, sys

allowed_templates = {".env.example", ".env.sample", ".env.template"}

tracked = subprocess.check_output(["git", "ls-files", "--cached"], text=True).splitlines()
bad_tracked = []
for f in tracked:
    base = os.path.basename(f).lower()
    if f.startswith("vault/") or f == "vault":
        bad_tracked.append(f)
    elif (base == ".env" or base.startswith(".env.")) and base not in allowed_templates:
        bad_tracked.append(f)
if bad_tracked:
    print("FAIL: Sensitive files tracked in git:", bad_tracked)
    sys.exit(1)

patterns = [
    ("Telegram bot token", re.compile(r"[0-9]{8,10}:AA[A-Za-z0-9_-]{33}")),
    ("Google API key", re.compile(r"AIza[0-9A-Za-z_-]{35}")),
    ("Google OAuth client secret", re.compile(r"GOCSPX-[0-9A-Za-z_-]{20,}")),
    ("Google OAuth refresh token", re.compile(r"1//[0-9A-Za-z_-]{40,}")),
    ("AWS access key ID", re.compile(r"AKIA[0-9A-Z]{16}")),
    ("Private key block", re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----")),
]

def check_text(source, text):
    for label, pat in patterns:
        if pat.search(text):
            print(f"FAIL: Potential leaked {label} detected in {source}!")
            sys.exit(1)

for args in (
    ["git", "diff", "HEAD", "--", "."],
    ["git", "diff", "--cached", "--", "."],
):
    res = subprocess.run(args, text=True, capture_output=True)
    if res.returncode == 0 and res.stdout:
        added = "\n".join(
            line for line in res.stdout.splitlines()
            if line.startswith("+") and not line.startswith("+++")
        )
        check_text(" ".join(args), added)

untracked = subprocess.check_output(
    ["git", "ls-files", "--others", "--exclude-standard"], text=True
).splitlines()
for rel in untracked:
    if not os.path.isfile(rel):
        continue
    if os.path.abspath(rel) == os.path.abspath("scripts/verify.sh"):
        continue
    try:
        with open(rel, "r", encoding="utf-8", errors="ignore") as f:
            check_text(f"untracked file {rel}", f.read())
    except OSError:
        pass

print("OK: No tracked secrets or secret patterns found in diffs or untracked files.")
PY

echo "[3/6] docker-compose.yml zero-public-port scan..."
python3 - <<'PY'
import re, sys

BINDING_RE = re.compile(
    r"^(?:127\.0\.0\.1|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\."
    r"(?:0|[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])\."
    r"(?:0|[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])):"
    r"([1-9]\d{0,4})(?::([1-9]\d{0,4})(?:\/(tcp|udp))?)?\Z"
)

def is_allowed_binding(entry):
    if "0.0.0.0" in entry or entry.startswith("[::]"):
        return False
    m = BINDING_RE.match(entry)
    if not m:
        return False
    p1 = int(m.group(1))
    if not (1 <= p1 <= 65535):
        return False
    if m.group(2) is not None:
        p2 = int(m.group(2))
        if not (1 <= p2 <= 65535):
            return False
    return True

def strip_quoted_key(stripped):
    m = re.match(r"""^(['"])([^'"]+)\1\s*:(.*)$""", stripped)
    if m:
        return f"{m.group(2)}:{m.group(3)}"
    return stripped

def validate_compose_text(text, label="docker-compose.yml"):
    in_ports = False
    ports_indent = -1
    checked = 0
    for lineno, raw_line in enumerate(text.splitlines(), start=1):
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(raw_line) - len(raw_line.lstrip(" "))
        norm = strip_quoted_key(stripped)
        if re.match(r"^network_mode\s*:\s*['\"]?host['\"]?\b", norm):
            raise ValueError(f"network_mode: host forbidden at {label}:{lineno}")
        m_ports = re.match(r"^ports\s*:(.*)$", norm)
        if m_ports:
            inline_val = m_ports.group(1).strip()
            if inline_val:
                # Validate inline flow list e.g. ports: ["127.0.0.1:3001:3001"]
                if not (inline_val.startswith("[") and inline_val.endswith("]")):
                    raise ValueError(f"Unsupported inline ports syntax at {label}:{lineno}: {inline_val}")
                inner = inline_val[1:-1].strip()
                if inner:
                    for item in inner.split(","):
                        entry = item.strip().strip('"').strip("'")
                        if not is_allowed_binding(entry):
                            raise ValueError(f"Disallowed inline port binding at {label}:{lineno}: {entry}")
                        checked += 1
                in_ports = False
            else:
                in_ports = True
                ports_indent = indent
            continue
        if in_ports:
            if indent <= ports_indent and not stripped.startswith("-"):
                in_ports = False
                continue
            if stripped.startswith("-"):
                entry = stripped[1:].strip().strip('"').strip("'")
                if not is_allowed_binding(entry):
                    raise ValueError(f"Port binding must be 127.0.0.1 or Tailscale 100.64.0.0/10 at {label}:{lineno}: {entry}")
                checked += 1
    return checked

# Self-test scanner against bypass attempts
for bad_yaml in (
    'services:\n  x:\n    ports: ["0.0.0.0:3000:3000"]\n',
    'services:\n  x:\n    "ports": ["0.0.0.0:3000:3000"]\n',
    'services:\n  x:\n    ports: ["3000:3000"]\n',
    'services:\n  x:\n    ports: ["[::]:3000:3000"]\n',
    'services:\n  x:\n    ports: ["100.63.255.255:3000:3000"]\n',
    'services:\n  x:\n    ports: ["100.128.0.0:3000:3000"]\n',
    'services:\n  x:\n    ports: ["100.64.999.1:3000:3000"]\n',
    'services:\n  x:\n    ports: ["100.64.01.1:3000:3000"]\n',
    'services:\n  x:\n    ports: ["100.64.0.1:99999:3000"]\n',
    'services:\n  x:\n    ports: ["100.64.0.1:abc:3000"]\n',
    'services:\n  x:\n    ports: ["100.64.0.1:3000:3000trailing"]\n',
    'services:\n  x:\n    ports: ["100.64.0.1:3000:3000 # comment"]\n',
    'services:\n  x:\n    ports: ["127.0.0.1:invalid"]\n',
    'services:\n  x:\n    ports: ["8.8.8.8:3000:3000"]\n',
    'services:\n  x:\n    network_mode: host\n',
    'services:\n  x:\n    "network_mode": host\n',
):
    try:
        validate_compose_text(bad_yaml, "selftest")
        print(f"FAIL: Scanner failed to reject bad compose snippet: {bad_yaml!r}")
        sys.exit(1)
    except ValueError:
        pass

with open("docker-compose.yml", "r", encoding="utf-8") as f:
    checked = validate_compose_text(f.read(), "docker-compose.yml")

print(f"OK: Verified {checked} port binding(s) are strictly localhost/Tailscale-only (+ inline/host self-tests passed).")
PY

echo "[4/6] backup.sh stub smoke test (local scope & excludes)..."
python3 - <<'PY'
import json, os, shutil, stat, subprocess, tempfile

with tempfile.TemporaryDirectory(prefix="kairos-backup-test-") as tmp:
    proj = os.path.join(tmp, "proj")
    os.makedirs(os.path.join(proj, "scripts"))
    vault_dir = os.path.join(proj, "vault")
    os.makedirs(vault_dir)
    if os.geteuid() == 0:
        os.chown(vault_dir, 65534, 65534)
    bin_dir = os.path.join(tmp, "bin")
    os.makedirs(bin_dir)
    args_log = os.path.join(tmp, "restic_args.txt")

    shutil.copy2("scripts/backup.sh", os.path.join(proj, "scripts", "backup.sh"))
    os.chmod(os.path.join(proj, "scripts", "backup.sh"), 0o755)
    with open(os.path.join(proj, ".env"), "w", encoding="utf-8") as f:
        f.write("RESTIC_PASSWORD=test-only-dummy\nRESTIC_REPOSITORY=custom-local-repo\n")

    fake_restic = os.path.join(bin_dir, "restic")
    with open(fake_restic, "w", encoding="utf-8") as f:
        f.write(f"""#!/bin/sh
echo "$@" >> "{args_log}"
exit 0
""")
    os.chmod(fake_restic, os.stat(fake_restic).st_mode | stat.S_IEXEC)

    env = os.environ.copy()
    env["PATH"] = f"{bin_dir}:{env.get('PATH', '')}"
    subprocess.run(["/bin/bash", os.path.join(proj, "scripts", "backup.sh")], env=env, check=True, stdout=subprocess.DEVNULL)

    status_path = os.path.join(vault_dir, ".backup_status.json")
    st = os.stat(status_path)
    assert stat.S_IMODE(st.st_mode) == 0o644, oct(st.st_mode)
    if os.geteuid() == 0:
        assert st.st_uid == 65534 and st.st_gid == 65534, (st.st_uid, st.st_gid)
    with open(status_path, "r", encoding="utf-8") as f:
        status = json.load(f)
    assert status["status"] == "ok", status
    assert status["targetScope"] == "local", status
    assert "lastSuccessIso" in status, status

    with open(args_log, "r", encoding="utf-8") as f:
        logged = f.read()
    assert f"--exclude {os.path.realpath(proj)}/.env" in logged, logged
    assert f"--exclude {os.path.realpath(proj)}/backups" in logged, logged
    assert f"--exclude {os.path.realpath(os.path.join(proj, 'custom-local-repo'))}" in logged, logged
print("OK: backup.sh relative local scope, excludes, and atomic status JSON verified.")
PY

echo "[5/6] Building kairos-agent image (without touching live container)..."
docker compose build kairos-agent

echo "[6/6] Running hermetic air-gapped test suite (--network=none, unmounted vault)..."
docker run --rm --network=none \
  --tmpfs /tmp:rw,exec,nosuid,size=64m \
  -e VAULT_DIR=/tmp/hermetic-unmounted-vault \
  -e STATE_DB_PATH=:memory: \
  kairos-kairos-agent:local npm test

if [ "$MODE" = "--deploy" ]; then
  echo "[DEPLOY] Cutting over live kairos-agent container..."
  docker compose up -d kairos-agent
  echo "[DEPLOY] Probing local /health endpoint..."
  HEALTH_OK=0
  for i in 1 2 3 4 5 6; do
    if docker compose exec -T kairos-agent node -e "fetch('http://127.0.0.1:8080/health').then(async r=>{const j=await r.json(); console.log(JSON.stringify(j)); process.exit(r.ok&&j.status==='ok'&&j.db==='ok'&&j.vault==='ok'?0:1)}).catch(()=>process.exit(1))"; then
      HEALTH_OK=1
      break
    fi
    sleep 2
  done
  if [ "$HEALTH_OK" -ne 1 ]; then
    echo "FAIL: kairos-agent failed /health check after deploy."
    exit 1
  fi
  echo "✅ Deploy & health verification passed."
else
  echo "✅ Pre-commit verification passed."
fi

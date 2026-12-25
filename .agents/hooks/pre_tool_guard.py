#!/usr/bin/env python3
"""Antigravity PreToolUse safety guard for Kairos.

Enforces two hard workspace invariants without printing secrets:
1. Prevent reading/dumping `.env` secret files (allows `.env.example`/`.env.sample`/`.env.template`).
2. Prevent mutating personal files inside `/home/ubuntu/projects/kairos/vault` or destructive repo/backup commands.

Always exits 0 and emits strict protojson output (`{}` or `{"decision": "deny", "reason": "..."}`).
"""

import json
import os
import re
import sys

ALLOWED_ENV_TEMPLATES = {".env.example", ".env.sample", ".env.template"}
VAULT_ROOT = os.path.realpath("/home/ubuntu/projects/kairos/vault")

# Allowed ONLY when the entire command matches exactly with no chaining/subshells
SAFE_ENV_KEY_ONLY_FULL = re.compile(
    r"^\s*sed\s+-n\s+['\"]s/\^\\\(\[A-Z0-9_\]\*\\\)=.*/\\1/p['\"]\s+[^\s;|&`$\n]+\.env(?:\s+2>/dev/null)?\s*$"
)

# Match references to secret `.env` or `.env.<suffix>` (excluding .example/.sample/.template)
SECRET_ENV_REF = r"(?:^|[\s'\"<=/(])\.env(?:\.(?!(?:example|sample|template)(?:$|[\s'\">)|&;]))[a-z0-9_.-]+)?(?=$|[\s'\">)|&;])"

ENV_READ_TOOL_PATTERN = re.compile(
    r"(?:\b(?:cat|head|tail|less|more|nl|bat|strings|xxd|base64|od|hexdump|awk|sed|grep|rg|cut|cp|python3?|node|perl|ruby|jq)\b|<<|<)",
    re.IGNORECASE,
)
SECRET_ENV_REF_PATTERN = re.compile(SECRET_ENV_REF, re.IGNORECASE)
COMPOSE_CONFIG_PATTERN = re.compile(r"\bdocker\s+compose\s+config\b", re.IGNORECASE)
SOURCED_ENV_DUMP_PATTERN = re.compile(
    r"(?:^|[;&|\n])\s*(?:source|\.)\s+[^\n]*\.env\b[\s\S]*(?:[;&|\n]\s*(?:/usr/bin/)?(?:env|printenv|set|export\s+-p|declare\s+-p)\b)",
    re.IGNORECASE,
)
DESTRUCTIVE_CMD_PATTERNS = [
    (
        re.compile(r"\brm\s+(?:[^\n;|&]*\s)?(?:-[^\n;|&]*r[^\n;|&]*|--recursive)\s+[^\n;|&]*(?:\bvault\b|\bbackups\b)", re.IGNORECASE),
        "Blocked recursive delete targeting vault/ or backups/.",
    ),
    (
        re.compile(r"\bfind\s+[^\n;|&]*\bvault\b[^\n;|&]*-delete\b", re.IGNORECASE),
        "Blocked find -delete targeting vault/.",
    ),
    (
        re.compile(r"\bgit\s+(?:-C\s+\S+\s+)?push\s+(?:[^\n;|&]*\s)?(?:--force(?:-with-lease)?|-f)\b", re.IGNORECASE),
        "Blocked force push.",
    ),
    (
        re.compile(r"\bgit\s+(?:-C\s+\S+\s+)?reset\s+--hard\b", re.IGNORECASE),
        "Blocked destructive git reset --hard.",
    ),
]


def deny(reason: str) -> None:
    sys.stdout.write(json.dumps({"decision": "deny", "reason": reason}) + "\n")
    sys.exit(0)


def allow() -> None:
    sys.stdout.write("{}\n")
    sys.exit(0)


def resolve_path(raw_path: str, cwd: str) -> str:
    expanded = os.path.expanduser(raw_path)
    if os.path.isabs(expanded):
        return os.path.realpath(expanded)
    return os.path.realpath(os.path.join(cwd, expanded))


def is_secret_env_file(resolved_path: str) -> bool:
    name = os.path.basename(resolved_path).lower()
    if name in ALLOWED_ENV_TEMPLATES:
        return False
    return name == ".env" or name.startswith(".env.")


def is_inside_vault(resolved_path: str) -> bool:
    return resolved_path == VAULT_ROOT or resolved_path.startswith(VAULT_ROOT + os.sep)


def is_safe_env_script_invocation(cmd: str) -> bool:
    stripped = cmd.strip()
    if SAFE_ENV_KEY_ONLY_FULL.match(stripped) and not re.search(r"[;&|`\n]|\$\(", stripped):
        return True
    return False


def main() -> None:
    try:
        raw = sys.stdin.read()
        if not raw.strip():
            allow()
        payload = json.loads(raw)
    except Exception:
        allow()

    if not isinstance(payload, dict):
        allow()

    tool_call = payload.get("toolCall")
    if not isinstance(tool_call, dict):
        allow()

    tool_name = str(tool_call.get("name") or "")
    args = tool_call.get("args")
    if not isinstance(args, dict):
        args = {}
    cwd = str(payload.get("cwd") or os.getcwd())

    if tool_name == "read_file":
        raw_path = str(args.get("Path") or "")
        if raw_path:
            resolved = resolve_path(raw_path, cwd)
            if is_secret_env_file(resolved):
                deny(f"Reading secret env file is blocked: {os.path.basename(resolved)}. Use .env.example or key-name-only checks.")
        allow()

    if tool_name in ("write_file", "edit_file"):
        raw_path = str(args.get("Path") or "")
        if raw_path:
            resolved = resolve_path(raw_path, cwd)
            if is_secret_env_file(resolved):
                deny(f"Direct editing of secret env file is blocked: {os.path.basename(resolved)}.")
            if is_inside_vault(resolved):
                deny("Direct edits inside live vault/ are blocked. Use a temp directory (os.tmpdir()) for tests.")
        allow()

    if tool_name == "run_command":
        cmd = str(args.get("CommandLine") or "")
        if cmd:
            if COMPOSE_CONFIG_PATTERN.search(cmd) and "--quiet" not in cmd and "-q" not in cmd:
                deny("docker compose config prints interpolated .env secrets. Use --quiet to validate syntax.")
            if SOURCED_ENV_DUMP_PATTERN.search(cmd):
                deny("Dumping environment variables after sourcing .env is blocked.")
            if (
                SECRET_ENV_REF_PATTERN.search(cmd)
                and ENV_READ_TOOL_PATTERN.search(cmd)
                and not is_safe_env_script_invocation(cmd)
            ):
                deny("Direct reading or dumping of .env secret values is blocked. Use .env.example or key-name-only checks.")
            for pattern, reason in DESTRUCTIVE_CMD_PATTERNS:
                if pattern.search(cmd):
                    deny(reason)
        allow()

    allow()


if __name__ == "__main__":
    main()

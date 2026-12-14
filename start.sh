#!/usr/bin/env bash
# Launch the Cursor-backed DSH Web UI from this checkout.
set -euo pipefail

cd "$(dirname "$0")"

NODE_VERSION="${DSH_NODE_VERSION:-24.22.3}"

# The repository requires Node ^24.22.3; the login shell may default to 22.
if [ -s "$HOME/.nvm/nvm.sh" ]; then
  # shellcheck source=/dev/null
  . "$HOME/.nvm/nvm.sh"
  nvm use "$NODE_VERSION" >/dev/null 2>&1 || {
    echo "start.sh: Node $NODE_VERSION is not installed; run: nvm install $NODE_VERSION" >&2
    exit 1
  }
fi

if ! command -v pnpm >/dev/null 2>&1; then
  echo "start.sh: pnpm is not available; run: corepack enable && corepack prepare pnpm@11.28.5 --activate" >&2
  exit 1
fi

unset DEEPSEEK_API_KEY

if [ -z "${CURSOR_API_KEY:-}" ] && [ -f .env ]; then
  raw_line="$(grep -E '^[[:space:]]*(export[[:space:]]+)?CURSOR_API_KEY=' .env | tail -1 || true)"
  if [ -n "$raw_line" ]; then
    raw_val="${raw_line#*=}"
    raw_val="${raw_val%$'\r'}"
    # Trim leading/trailing whitespace.
    raw_val="$(printf '%s' "$raw_val" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
    # Strip matching surrounding single or double quotes.
    case "$raw_val" in
      \"*\") raw_val="${raw_val#\"}" ; raw_val="${raw_val%\"}" ;;
      \'*\') raw_val="${raw_val#\'}" ; raw_val="${raw_val%\'}" ;;
    esac
    CURSOR_API_KEY="$raw_val"
    export CURSOR_API_KEY
  fi
fi

if [ -z "${CURSOR_API_KEY:-}" ]; then
  cat >&2 <<'MSG'
start.sh: CURSOR_API_KEY is not set.

Export it before launching:
  export CURSOR_API_KEY='crsr_...'

or add CURSOR_API_KEY=... to .env in this directory.
MSG
  exit 1
fi

exec pnpm dsh --profile cursor-web "$@"

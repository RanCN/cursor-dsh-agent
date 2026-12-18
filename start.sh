#!/usr/bin/env bash
# Launch the Cursor-backed DSH Web UI from this checkout.
# Credentials resolve in DSH (stored key, Cursor sign-in, env, or .env).
set -euo pipefail

cd -- "$(dirname -- "$0")"

NODE_VERSION="${DSH_NODE_VERSION:-24.22.3}"
NVM_DIR="${NVM_DIR:-$HOME/.nvm}"

# The repository requires Node ^24.22.3; the login shell may default to 22.
if [ -s "$NVM_DIR/nvm.sh" ]; then
  # shellcheck source=/dev/null
  . "$NVM_DIR/nvm.sh"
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

exec pnpm dsh --profile cursor-web "$@"

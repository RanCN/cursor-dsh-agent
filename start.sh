#!/usr/bin/env bash
# Launch a DSH Web UI profile (cursor, comagic, codex, or codex2) from this
# checkout with isolated session storage and non-conflicting default ports.
#
# Usage:
#   ./start.sh [cursor|comagic|codex|codex2] [dsh-web-args...]
#
# Defaults:
#   cursor  -> profile=cursor-web,  DSH_HOME=~/.dsh (default), port=3080
#   comagic -> profile=comagic-web, DSH_HOME=~/.dsh-comagic,   port=3081
#   codex   -> profile=codex-web,   DSH_HOME=~/.dsh-codex,     port=3082
#   codex2  -> profile=codex2-web,  DSH_HOME=~/.dsh-codex2,    port=3083
set -euo pipefail

cd -- "$(dirname -- "$0")"

TARGET="cursor"
if [ "$#" -gt 0 ]; then
  case "$1" in
    cursor|cursor-web)
      TARGET="cursor"
      shift
      ;;
    comagic|comagic-web)
      TARGET="comagic"
      shift
      ;;
    codex|codex-web)
      TARGET="codex"
      shift
      ;;
    codex2|codex2-web)
      TARGET="codex2"
      shift
      ;;
    -h|--help)
      cat <<'EOF'
Usage: ./start.sh [cursor|comagic|codex|codex2] [dsh-args...]

Profiles (with isolated default DSH_HOME and port):
  cursor   (default) profile=cursor-web   DSH_HOME=~/.dsh          port=3080
  comagic            profile=comagic-web  DSH_HOME=~/.dsh-comagic  port=3081
  codex              profile=codex-web    DSH_HOME=~/.dsh-codex    port=3082
  codex2             profile=codex2-web   DSH_HOME=~/.dsh-codex2   port=3083

Examples:
  ./start.sh                       # start cursor-web on 3080
  ./start.sh comagic               # start comagic-web on 3081 (~/.dsh-comagic)
  ./start.sh codex                 # start codex-web on 3082 (~/.dsh-codex)
  ./start.sh codex2                # start codex2-web on 3083 (~/.dsh-codex2)
  ./start.sh codex2 --port 3090    # override port
  DSH_HOME=~/my-codex ./start.sh codex2 --no-open
EOF
      exit 0
      ;;
    -*)
      # Flag without target name: keep default `cursor` target and forward all flags.
      ;;
    *)
      echo "start.sh: unknown target '$1' (expected: cursor, comagic, codex, or codex2)" >&2
      echo "Run './start.sh --help' for usage." >&2
      exit 1
      ;;
  esac
fi

PROFILE=""
DEFAULT_HOME=""
DEFAULT_PORT=""
case "$TARGET" in
  cursor)
    PROFILE="cursor-web"
    ;;
  comagic)
    PROFILE="comagic-web"
    DEFAULT_HOME="$HOME/.dsh-comagic"
    DEFAULT_PORT="3081"
    ;;
  codex)
    PROFILE="codex-web"
    DEFAULT_HOME="$HOME/.dsh-codex"
    DEFAULT_PORT="3082"
    ;;
  codex2)
    PROFILE="codex2-web"
    DEFAULT_HOME="$HOME/.dsh-codex2"
    DEFAULT_PORT="3083"
    ;;
esac

if [ -n "$DEFAULT_HOME" ]; then
  export DSH_HOME="${DSH_HOME:-$DEFAULT_HOME}"
fi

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

# Only inject the default port when the caller did not specify --port or a meta flag.
INJECT_PORT="1"
if [ -z "$DEFAULT_PORT" ]; then
  INJECT_PORT="0"
else
  for arg in "$@"; do
    case "$arg" in
      --port|--port=*|-h|--help|--dump-config|--dump-config-schema|--dump-default-config)
        INJECT_PORT="0"
        break
        ;;
    esac
  done
fi

if [ "$INJECT_PORT" = "1" ]; then
  exec pnpm dsh --profile "$PROFILE" --port "$DEFAULT_PORT" "$@"
else
  exec pnpm dsh --profile "$PROFILE" "$@"
fi

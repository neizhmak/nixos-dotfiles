#!/usr/bin/env bash
set -euo pipefail

PORT="${PORT:-30141}"
URL="http://127.0.0.1:$PORT"
export OPTCHAT_ICON_PATH="@iconPath@"

is_ready() {
  @curlBin@ -s --connect-timeout 1 -o /dev/null -w "%{http_code}" "$URL/api/sessions" 2>/dev/null | grep -q '^[23]'
}

case "${1:-}" in
  --status)
    if is_ready; then
      echo "OptChat server is running on $URL"
      exit 0
    else
      echo "OptChat server is NOT running on $URL"
      exit 1
    fi
    ;;
  --stop)
    echo "[optchat-app] Stopping background OptChat / pi-stack processes..."
    pkill -f "pi-stack" 2>/dev/null || true
    pkill -f "pi-web-bridge" 2>/dev/null || true
    exit 0
    ;;
  --browser)
    if ! is_ready; then
      echo "[optchat-app] Starting background pi-stack daemon..."
      RUNNER="$(command -v pi-stack || true)"
      if [ -z "$RUNNER" ]; then
        echo "[optchat-app] Error: pi-stack executable not found in PATH." >&2
        exit 1
      fi
      mkdir -p "$HOME/.optchat"
      nohup "$RUNNER" > "$HOME/.optchat/server.log" 2>&1 &
      for i in $(seq 1 60); do
        if is_ready; then break; fi
        sleep 0.25
      done
    fi
    if command -v xdg-open >/dev/null 2>&1; then
      exec xdg-open "$URL"
    else
      echo "OptChat is accessible at $URL"
      exit 0
    fi
    ;;
esac

if ! is_ready; then
  echo "[optchat-app] Server not responding on $URL. Launching background daemon..."
  mkdir -p "$HOME/.optchat"

  RUNNER="$(command -v pi-stack || true)"
  if [ -z "$RUNNER" ]; then
    echo "[optchat-app] Error: pi-stack executable not found in PATH." >&2
    exit 1
  fi

  nohup "$RUNNER" > "$HOME/.optchat/server.log" 2>&1 &
  DAEMON_PID=$!
  echo "[optchat-app] Started pi-stack daemon (PID $DAEMON_PID). Waiting for HTTP readiness..."

  for i in $(seq 1 60); do
    if is_ready; then
      echo "[optchat-app] Server is ready."
      break
    fi
    sleep 0.25
  done
fi

TARGET_URL="$URL"
if [ -n "${1:-}" ] && [[ "${1:-}" =~ ^https?:// ]]; then
  TARGET_URL="$1"
fi

if [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; then
  exec "@webviewBin@" "$TARGET_URL" "OptChat"
else
  if command -v xdg-open >/dev/null 2>&1; then
    exec xdg-open "$TARGET_URL"
  else
    echo "OptChat is accessible at $TARGET_URL"
  fi
fi

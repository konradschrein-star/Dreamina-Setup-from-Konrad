#!/usr/bin/env bash
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/dreamina-api}"
PORT="${PORT:-5981}"
HOST="${HOST:-127.0.0.1}"

CHROME_BIN="${CHROME_EXECUTABLE:-${ALIASMODE_CHROME_EXECUTABLE:-}}"
if [[ -z "$CHROME_BIN" ]]; then
  for candidate in /opt/aliasmode-chromium/chrome /usr/bin/chromium /usr/bin/chromium-browser /usr/bin/google-chrome; do
    if [[ -x "$candidate" ]]; then
      CHROME_BIN="$candidate"
      break
    fi
  done
fi

if [[ -z "$CHROME_BIN" || ! -x "$CHROME_BIN" ]]; then
  echo "ERROR: No Chromium binary found. Set CHROME_EXECUTABLE or install Chromium / Chrome for Testing." >&2
  exit 1
fi

NODE_MAJOR=$(node -v | sed -E 's/^v([0-9]+).*/\1/')
if (( NODE_MAJOR < 22 )); then
  echo "ERROR: Node.js >=22 required (found $(node -v))" >&2
  exit 1
fi

mkdir -p "$APP_DIR/data"
cd "$APP_DIR"

if [[ ! -f .env ]]; then
  TOKEN=$(openssl rand -hex 24)
  cat > .env <<EOF
PORT=${PORT}
HOST=${HOST}
DREAMINA_API_KEY=${TOKEN}
DREAMINA_DATA_DIR=${APP_DIR}/data
CHROME_EXECUTABLE=${CHROME_BIN}
DREAMINA_HEADLESS=false
EOF
  chmod 600 .env
  echo "Created ${APP_DIR}/.env on ${HOST}:${PORT}"
fi

npm run check

cp deploy/seedance-dreamina-api.service /etc/systemd/system/dreamina-api.service
systemctl daemon-reload
systemctl enable --now dreamina-api.service
systemctl status dreamina-api.service --no-pager -l

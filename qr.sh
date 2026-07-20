#!/usr/bin/env bash
# Print the current QR code for one bot, clean (no log prefix, no follow).
#
#   ./qr.sh kd-private            show the QR already in the log
#   ./qr.sh kd-private --fresh    restart the bot first to force a new QR
#
# Use --fresh when the code has expired (the client gives up after
# qrMaxRetries: 5, see src/index.ts) or the log shows no QR at all.

set -euo pipefail
cd "$(dirname "$0")"

BOTS="jw-private jw-business kd-private kd-business"
name="${1:-}"

if [[ -z "$name" ]] || ! grep -qw "$name" <<<"$BOTS"; then
  echo "usage: ./qr.sh <name> [--fresh]"
  echo "names: $BOTS"
  exit 1
fi

if [[ "${2:-}" == "--fresh" ]]; then
  echo "restarting $name ..."
  docker compose restart "$name" >/dev/null
  printf 'waiting for QR '
  for _ in $(seq 1 20); do
    if docker compose logs --no-log-prefix --tail 60 "$name" 2>/dev/null | grep -q '▄'; then
      break
    fi
    printf '.'; sleep 3
  done
  echo
fi

docker compose logs --no-log-prefix --tail 60 "$name" 2>/dev/null

echo
echo "^ scan with the $name phone: WhatsApp > Settings > Linked Devices > Link a Device"
echo "  no QR above? run: ./qr.sh $name --fresh"

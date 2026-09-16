#!/usr/bin/env bash
# Search the LIVE WhatsApp session of a running bot.
#
# This asks WhatsApp's own message index inside the bot's browser, so results
# are as current as the phone is — nothing is copied or cached on the way.
#
#   ./wa-search.sh "invoice"                 jw-business, 20 results
#   ./wa-search.sh "invoice" 50              50 results
#   ./wa-search.sh -a jw-private "invoice"   the other number
#   ./wa-search.sh -c 49123@c.us "invoice"   one chat only
#   ./wa-search.sh -j "invoice"              raw JSON, for piping
#
# Run it on the bot server:
#   ssh root@188.68.59.3 /opt/whatsapp-bots/wa-search.sh "invoice"
#
# Results come newest-first. There is no paging: WhatsApp's own is overlapping
# and unreliable, but one request returns the complete match set as long as the
# limit is high enough (cap 500). If you are hitting the limit, raise it or
# narrow with -c.

set -euo pipefail
cd "$(dirname "$0")"

account=jw-business
chat=
json=

while getopts ':a:c:j' opt; do
  case "$opt" in
    a) account="$OPTARG" ;;
    c) chat="$OPTARG" ;;
    j) json=1 ;;
    *)
      echo "usage: $0 [-a bot] [-c chatId] [-j] <terms> [limit]" >&2
      exit 1
      ;;
  esac
done
shift $((OPTIND - 1))

q="${1:-}"
limit="${2:-20}"
if [[ -z "$q" ]]; then
  echo "usage: $0 [-a bot] [-c chatId] [-j] <terms> [limit]" >&2
  exit 1
fi

case "$account" in
  jw-business) port=8787 ;;
  jw-private) port=8788 ;;
  *)
    echo "$0: no API for '$account' (jw-business, jw-private)" >&2
    exit 1
    ;;
esac

env_file=".env.$account"
token="$(grep -m1 '^NOTIFICATION_API_TOKEN=' "$env_file" | cut -d= -f2-)"
if [[ -z "$token" ]]; then
  echo "$0: no NOTIFICATION_API_TOKEN in $env_file" >&2
  exit 1
fi

# --get --data-urlencode so terms with spaces, & and # survive the trip.
response="$(
  curl -sS --fail-with-body --max-time 30 --get \
    -H "Authorization: Bearer $token" \
    --data-urlencode "q=$q" \
    --data-urlencode "limit=$limit" \
    ${chat:+--data-urlencode "chat=$chat"} \
    "http://127.0.0.1:$port/search"
)"

if [[ -n "$json" ]]; then
  printf '%s\n' "$response"
  exit 0
fi

printf '%s' "$response" | jq -r '
  if type == "object" then "error: \(.error // .)"
  elif length == 0 then "no matches"
  else .[] |
    (.ts | if . then strftime("%Y-%m-%d %H:%M") else "?" end) + "  " +
    ((.chat // .chatId // "?") | .[0:22]) + "  " +
    (if .fromMe then "me" else ((.from // "?") | split("@")[0] | .[0:14]) end) + "  " +
    (if (.body // "") == "" then "[\(.type // "media")]"
     else (.body | gsub("\n"; " ") | .[0:120]) end)
  end'

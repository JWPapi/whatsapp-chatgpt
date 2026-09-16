#!/usr/bin/env bash
# Talk to a running WhatsApp bot's live session.
#
#   wa.sh recent [limit]              who messaged, newest first
#   wa.sh unread                      only chats with unread messages
#   wa.sh search <terms> [limit]      WhatsApp's own index, back to ~2023
#   wa.sh chat <name>                 find a chat id by name (for send)
#   wa.sh send <chatId> <text>        send a message
#   wa.sh log <chatId> [limit]        recent messages from the local archive
#
# -a picks the account, default jw-business:
#   wa.sh -a jw-private recent
#
# -j on recent/unread/search/chat prints raw JSON instead of a table.
#
# Run it on the bot server:
#   ssh root@188.68.59.3 /opt/whatsapp-bots/wa.sh recent

set -euo pipefail
cd "$(dirname "$0")"

account=jw-business
json=

while getopts ':a:j' opt; do
  case "$opt" in
    a) account="$OPTARG" ;;
    j) json=1 ;;
    *)
      echo "usage: $0 [-a bot] [-j] <command> [args]" >&2
      exit 1
      ;;
  esac
done
shift $((OPTIND - 1))

case "$account" in
  jw-business) port=8787 ;;
  jw-private) port=8788 ;;
  *)
    echo "$0: no API for '$account' (jw-business, jw-private)" >&2
    exit 1
    ;;
esac

token="$(grep -m1 '^NOTIFICATION_API_TOKEN=' ".env.$account" | cut -d= -f2-)"
if [[ -z "$token" ]]; then
  echo "$0: no NOTIFICATION_API_TOKEN in .env.$account" >&2
  exit 1
fi
api="http://127.0.0.1:$port"
auth=(-H "Authorization: Bearer $token")

# --get --data-urlencode so terms with spaces, & and # survive the trip.
get() {
  local path="$1"
  shift
  curl -sS --fail-with-body --max-time 30 --get "${auth[@]}" "$@" "$api$path"
}

emit() { # emit <jq program>
  if [[ -n "$json" ]]; then cat; else jq -r "$1"; fi
}

when='(.ts | if . then strftime("%Y-%m-%d %H:%M") else "?" end)'

cmd="${1:-}"
shift || true

case "$cmd" in
  recent | unread)
    [[ "$cmd" == unread ]] && filter=(--data-urlencode "unread=true") || filter=()
    get /chats --data-urlencode "limit=${1:-30}" "${filter[@]}" | emit '
      if type=="object" then "error: \(.error // .)"
      elif length==0 then "nothing" else .[] |
        '"$when"' + "  " +
        (if .unread>0 then "\(.unread) new" else "     " end) + "  " +
        ((.name // .id) | .[0:24]) + "  " +
        (if .lastFromMe then "me: " else "" end) +
        ((.last // "[media]") | gsub("\n"; " ") | .[0:90])
      end'
    ;;
  search)
    [[ -z "${1:-}" ]] && {
      echo "usage: $0 search <terms> [limit]" >&2
      exit 1
    }
    get /search --data-urlencode "q=$1" --data-urlencode "limit=${2:-20}" | emit '
      if type=="object" then "error: \(.error // .)"
      elif length==0 then "no matches" else .[] |
        '"$when"' + "  " +
        ((.chat // .chatId // "?") | .[0:22]) + "  " +
        (if .fromMe then "me" else ((.from // "?") | split("@")[0] | .[0:14]) end) + "  " +
        (if (.body // "")=="" then "[\(.type // "media")]"
         else (.body | gsub("\n"; " ") | .[0:120]) end)
      end'
    ;;
  chat)
    [[ -z "${1:-}" ]] && {
      echo "usage: $0 chat <name>" >&2
      exit 1
    }
    # Every match, never a guess — the caller picks, so an ambiguous name
    # cannot silently send to the wrong person.
    get /chats --data-urlencode "limit=200" | emit '
      [.[] | select((.name // "") | test("'"${1//\"/}"'"; "i"))]
      | if length==0 then "no chat matching that name"
        else .[] | .id + "  " + ((.name // "?") | .[0:30]) +
             (if .isGroup then "  [group]" else "" end)
        end'
    ;;
  send)
    [[ -z "${1:-}" || -z "${2:-}" ]] && {
      echo "usage: $0 send <chatId> <text>" >&2
      exit 1
    }
    jq -n --arg c "$1" --arg t "$2" '{chatId:$c, text:$t}' |
      curl -sS --fail-with-body --max-time 30 -X POST "${auth[@]}" \
        -H 'Content-Type: application/json' --data-binary @- "$api/send"
    echo
    ;;
  log)
    [[ -z "${1:-}" ]] && {
      echo "usage: $0 log <chatId> [limit]" >&2
      exit 1
    }
    # The live session cannot backfill a conversation on this WhatsApp Web
    # build (WAWebChatLoadMessages is broken), so recent history comes from
    # the archive the bots write.
    sqlite3 -separator '  ' archive/messages.db "
      SELECT datetime(ts,'unixepoch'),
             CASE WHEN from_me THEN 'me' ELSE 'them' END,
             substr(coalesce(body, transcript, '[' || coalesce(type,'media') || ']'), 1, 160)
      FROM messages WHERE chat_id = '${1//\'/\'\'}'
      ORDER BY ts DESC LIMIT $((${2:-20} + 0));"
    ;;
  *)
    sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'
    exit 1
    ;;
esac

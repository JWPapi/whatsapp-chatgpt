#!/usr/bin/env bash
# Talk to a running WhatsApp bot's live session.
#
#   wa.sh recent [limit]              who messaged, newest first
#   wa.sh unread                      only chats with unread messages
#   wa.sh search <terms> [limit]      WhatsApp's own index, back to ~2023
#   wa.sh chat <name>                 find a chat id by name (for send)
#   wa.sh send <chatId> <text>        send a message
#   wa.sh read <chatId> [limit]       the conversation itself, oldest-last
#   wa.sh react <messageId> <emoji>   react to a message; "" removes the reaction
#
# send can answer one person inside a chat:
#   wa.sh send -r <messageId> <chatId> <text>     quote that message (a reply)
#   wa.sh send -m <senderId> <chatId> <text>      tag them; the text must hold
#                                                 @<digits of senderId>; repeatable
# Both ids come from: wa.sh -i read <chatId>
#
# -a picks the account, default jw-business:
#   wa.sh -a jw-private recent
#
# -j on recent/unread/search/chat/read prints raw JSON instead of a table.
# -i on read adds each message's sender id and message id.
#
# Run it on the bot server:
#   ssh root@188.68.59.3 /opt/whatsapp-bots/wa.sh recent

set -euo pipefail
cd "$(dirname "$0")"

account=jw-business
json=
ids=

while getopts ':a:ji' opt; do
  case "$opt" in
    a) account="$OPTARG" ;;
    j) json=1 ;;
    i) ids=1 ;;
    *)
      echo "usage: $0 [-a bot] [-j] [-i] <command> [args]" >&2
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
  if [[ -n "$json" ]]; then cat; else jq -r --argjson ids "${ids:-0}" "$1"; fi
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
    reply_to=
    mentions=()
    OPTIND=1
    while getopts ':r:m:' opt; do
      case "$opt" in
        r) reply_to="$OPTARG" ;;
        m) mentions+=("$OPTARG") ;;
        *)
          echo "usage: $0 send [-r messageId] [-m senderId]... <chatId> <text>" >&2
          exit 1
          ;;
      esac
    done
    shift $((OPTIND - 1))
    [[ -z "${1:-}" || -z "${2:-}" ]] && {
      echo "usage: $0 send [-r messageId] [-m senderId]... <chatId> <text>" >&2
      exit 1
    }
    jq -n --arg c "$1" --arg t "$2" --arg r "$reply_to" '
      {chatId:$c, text:$t}
      + (if $r != "" then {replyTo:$r} else {} end)
      + (if ($ARGS.positional | length) > 0 then {mentions:$ARGS.positional} else {} end)
    ' --args "${mentions[@]}" |
      curl -sS --fail-with-body --max-time 30 -X POST "${auth[@]}" \
        -H 'Content-Type: application/json' --data-binary @- "$api/send"
    echo
    ;;
  react)
    [[ -z "${1:-}" || $# -lt 2 ]] && {
      echo "usage: $0 react <messageId> <emoji>   (\"\" removes it; id from: wa.sh -i read <chatId>)" >&2
      exit 1
    }
    jq -n --arg m "$1" --arg e "$2" '{messageId:$m, emoji:$e}' |
      curl -sS --fail-with-body --max-time 30 -X POST "${auth[@]}" \
        -H 'Content-Type: application/json' --data-binary @- "$api/react"
    echo
    ;;
  read)
    [[ -z "${1:-}" ]] && {
      echo "usage: $0 read <chatId> [limit]" >&2
      exit 1
    }
    # Pulls real history on demand and does NOT open the chat, so unread
    # markers survive being read here.
    get /messages --data-urlencode "chat=$1" --data-urlencode "limit=${2:-50}" | emit '
      if type=="object" then "error: \(.error // .)"
      elif length==0 then "no messages" else .[] |
        '"$when"' + "  " +
        (if .fromMe then "me" else (.fromName // (.from // "them" | split("@")[0])) end) + "  " +
        (if $ids == 1 then "<\(.from // "-")> <\(.id // "-")>  " else "" end) +
        (if .replyTo then "[reply to \(.replyTo)] " else "" end) +
        (if (.body // "")=="" then "[\(.type // "media")]"
         else (.body | gsub("\n"; " ") | .[0:160]) end)
      end'
    ;;
  *)
    sed -n '2,25p' "$0" | sed 's/^# \{0,1\}//'
    exit 1
    ;;
esac

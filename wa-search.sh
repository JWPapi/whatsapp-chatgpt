#!/usr/bin/env bash
# Search the WhatsApp archive.
#
#   ./wa-search.sh "invoice"              last 20 matches
#   ./wa-search.sh "invoice" 100          last 100
#   ./wa-search.sh "invoice" 20 Kambiz    only chats whose name matches Kambiz
#
# Run it on the bot server:
#   ssh root@188.68.59.3 /opt/whatsapp-bots/wa-search.sh "invoice"
#
# The table is plain SQL — this is only a convenience wrapper that joins the
# contact names onto the opaque JIDs. For anything it does not cover:
#   sqlite3 /opt/whatsapp-bots/archive/messages.db "select ..."

set -euo pipefail

DB="${ARCHIVE_DB_HOST:-$(dirname "$0")/archive/messages.db}"
q="${1:-}"
limit="${2:-20}"
who="${3:-}"

if [[ -z "$q" ]]; then
  echo "usage: $0 <search terms> [limit] [chat name]" >&2
  exit 1
fi

# Single quotes are the only thing that can break out of the SQL literals below.
esc() { printf '%s' "$1" | sed "s/'/''/g"; }

sqlite3 -box "$DB" "
  SELECT datetime(m.ts, 'unixepoch')                      AS when_,
         coalesce(cc.name, m.chat_id)                     AS chat,
         CASE WHEN m.from_me THEN 'me'
              ELSE coalesce(sc.name, sc.phone, m.sender_id) END AS who,
         substr(coalesce(m.body, m.transcript), 1, 160)   AS text
  FROM messages m
  LEFT JOIN contacts cc ON cc.id = m.chat_id
  LEFT JOIN contacts sc ON sc.id = m.sender_id
  WHERE coalesce(m.body, '') || ' ' || coalesce(m.transcript, '')
        LIKE '%$(esc "$q")%' COLLATE NOCASE
    $([[ -n "$who" ]] && echo "AND coalesce(cc.name, m.chat_id) LIKE '%$(esc "$who")%' COLLATE NOCASE")
  ORDER BY m.ts DESC
  LIMIT $((limit + 0));
"

# Netcup deploy — 4 transcription-only bots on one VPS

## Target box

**VPS Lite 2 G12s** — 4 vCores, 8 GB RAM, 160 GB SSD, €7.92/mo incl. VAT, 12-month
term (setup fee €0.00 on fixed-term; the no-fixed-term/hourly option costs more).

The Lite line trades NVMe, bandwidth and interface speed for price. This workload
uses none of them: measured load average on the current production box is 0.00,
disk is near-idle, and traffic is WhatsApp Web plus small audio uploads.

### Why 8 GB fits

Measured on the existing Hetzner box (container up 7 weeks, so Chromium's memory
creep is already in the number):

| | |
|---|---|
| One full-stack instance | 1.77 GiB |
| OS + Docker overhead | 0.26 GiB |
| `/dev/shm` actual usage | 0 (the `shm_size: 512m` is a cap, not an allocation) |

Transcription-only instances are lighter than 1.77 GiB because the MCP
subprocesses spawn lazily inside `handleMessage` (`src/agent.ts:380`) and never
start when the agent is unused. Budget ~1.5 GiB each:

    4 × 1.5 GiB + 0.26 GiB ≈ 6.3 GiB of 8 GiB

Caveat: 1.5 GiB is an estimate — the 1.77 GiB figure is measured, but a
stripped instance was never measured directly. If it lands nearer 1.77 you are at
~7.3 GiB and leaning on swap. That is what the per-container `mem_limit` and the
swap file below are for. Verify with `docker stats` after a week of real use.

## IPv4 is required

`api.openai.com` publishes **no AAAA record** — it is IPv4-only, and it is the
Whisper endpoint. An IPv6-only box cannot transcribe at all. `github.com` is also
IPv4-only, so deploys would break too. Netcup includes 1 IPv4 as standard, so
there is nothing to configure — but do not "save money" by dropping it.

The bot makes only *outbound* connections and listens on nothing, so firewall
inbound down to SSH only.

## Server setup

    # 1. Swap — not optional at 8 GB. Absorbs a bad Chromium day.
    fallocate -l 4G /swapfile && chmod 600 /swapfile
    mkswap /swapfile && swapon /swapfile
    echo '/swapfile none swap sw 0 0' >> /etc/fstab

    # 2. Docker
    curl -fsSL https://get.docker.com | sh

    # 3. Code — rsync'd from the dev machine (the GitHub repo is private and
    #    the compose/env changes are not committed). Run this side:
    #      apt-get install -y rsync   # on the server first
    #    then from the repo root locally:
    #      rsync -az --exclude node_modules --exclude .env --exclude .env.local \
    #            --exclude dist --exclude sessions --exclude .wwebjs_auth \
    #            --exclude .wwebjs_cache ./ root@wa-bot:/opt/whatsapp-bots/
    #
    #    Excluding .env is REQUIRED — see the gotcha below.
    #
    #    NEVER add --delete-excluded. It deletes the EXCLUDED paths on the
    #    receiver, i.e. sessions/ and .env.shared — destroying every linked
    #    WhatsApp session and the API key. Plain --delete is also unsafe here
    #    for the same reason (.env.shared/.env.<name> exist only on the server).
    #    Prefer no delete flag at all; remove stale files by hand.
    cd /opt/whatsapp-bots

## Configure

    cp .env.shared.example .env.shared     # add OPENAI_API_KEY
    chmod 600 .env.shared
    for n in jw-private jw-business kd-private kd-business; do
      sed "s/ENVIRONMENT=jw-private/ENVIRONMENT=$n/" .env.bot.example > .env.$n
      mkdir -p sessions/$n
    done

Each bot needs its **own WhatsApp phone number** and keeps its session in its own
`sessions/<name>` directory. Never point two containers at one session directory —
they will corrupt each other and force QR rescans.

## Build and start

    docker compose build jw-private   # the other three reuse the same image
    docker compose up -d

Scan a QR per bot on first run:

    docker compose logs -f jw-private   # scan, ctrl-C, repeat for the other three

Sessions persist in `sessions/<name>` on the host, so `docker compose down` and
container recreates will not cost you a rescan.

## Gotchas

- **pnpm must stay pinned.** `Dockerfile` and `package.json` pin `pnpm@10.29.2`.
  Unpinned, corepack fetches pnpm 11, which ignores `pnpm.onlyBuiltDependencies`
  and dies with `ERR_PNPM_IGNORED_BUILDS`. The entrypoint runs `pnpm start` at
  container start, so this breaks at **runtime**, not just build time.
- **A stray `.env` in the repo root breaks `docker compose`.** Compose auto-loads
  it for variable interpolation and hard-fails on unquoted values containing `+`
  or `&` (the local repo's `.env` has exactly this problem at line 8 — a MongoDB
  URI). This new setup does not use `.env` at all; don't copy one to the server.
  If you must have one, quote every value.
- **x86 only.** Netcup's ARM plans are currently sold out, which is convenient:
  puppeteer resolves `chrome-undefined.zip` on linux-arm64 because Chrome for
  Testing ships no ARM64 Linux build, so `npx puppeteer browsers install chrome`
  in the Dockerfile would fail there. Staying on x86 needs no code change.
- **Adding `ANTHROPIC_API_KEY` changes the memory budget.** It re-enables the
  agent path and the lazily-spawned MCP servers, pushing instances toward the
  measured 1.77 GiB. Four of those plus overhead is ~7.3 GiB — re-check
  `docker stats` before doing it on the 8 GB box.

## Day-to-day commands

Everything runs from `/opt/whatsapp-bots` on `wa-bot`. Names are
`jw-private`, `jw-business`, `kd-private`, `kd-business`; omit the name to act
on all four.

    docker compose ps                      # what's running
    docker compose up -d                   # start (also picks up config changes)
    docker compose stop kd-private         # stop one
    docker compose up -d kd-private        # start it again — ALWAYS prefer this
    docker compose restart kd-private      # stop + start (same old image!)

Avoid `docker compose start`/`restart` after deploying new code: they revive the
EXISTING container on its old image, silently ignoring a rebuilt one. `up -d`
recreates when the image or config changed and is otherwise a no-op — it is
always the right command. (Sessions survive recreation via `sessions/<name>`.)
    docker compose logs --tail 50 kd-private
    docker compose logs -f kd-private      # follow live, ctrl-C to exit
    docker compose down                    # stop AND remove all containers

`down` is safe: WhatsApp sessions live in `sessions/<name>` on the host, not in
the container, so nothing needs rescanning afterwards.

### Getting a QR code

    ./qr.sh kd-private              # show the QR currently in the log
    ./qr.sh kd-private --fresh      # restart the bot to force a new one

Use `--fresh` if no QR appears — the client stops emitting after
`qrMaxRetries: 5` (`src/index.ts`), so a bot left unscanned for a few minutes
has no live code until it restarts.

### After changing code

    # from the dev machine: rsync (see step 3 above), then on the server:
    C="docker compose -f docker-compose.yml -f docker-compose.notifications.yml"
    $C build jw-private
    $C up -d jw-business   # one bot at a time: wait for "[Startup] Transcription"
    $C up -d jw-private    # in its logs before the next (parallel syncs stall)
    $C up -d kd-private

Keep the notifications overlay on every `up`: the running bots were started
with it, and a plain `docker compose up -d` recreates them without the API ports.

## Reading and sending WhatsApp

Each jw bot's authenticated API exposes its live session, one port per bot
because each answers only for its own number — `jw-business` on 127.0.0.1:8787,
`jw-private` on 8788. `wa.sh` wraps all of it:

    ./wa.sh recent                        # who messaged, with unread counts
    ./wa.sh unread                        # only chats needing a reply
    ./wa.sh search "invoice" 500          # WhatsApp's own index, back to ~2023
    ./wa.sh chat Kambiz                   # resolve a name to a chat id
    ./wa.sh send 2362...@lid "hello"      # send
    ./wa.sh read 2362...@lid              # read a whole conversation
    ./wa.sh -a jw-private recent          # the personal number

Claude reaches these through `mcp-whatsapp.mjs`, a dependency-free stdio MCP
server that shells out to this same script over SSH:

    claude mcp add whatsapp -s user -- node /path/to/mcp-whatsapp.mjs

Nothing is stored on the way — every tool is a live call into the session.

`/send` takes a resolved chat id and never a display name, so an ambiguous
"Kambiz" cannot silently go to the wrong person. It is deliberately separate
from the notification routes, which stay restricted to server-configured groups.

Search reach is whatever the linked device has synced — measured back to Jan
2023, including voice notes the bot transcribed. There is no paging: WhatsApp's
own overlaps (page 1 of a 2-row page returns 3 rows, both of page 0's included),
but one request returns the complete match set when the limit is high enough.
Cap is 500.

Results are projected inside the page rather than through
`client.searchMessages()` / `WWebJS.getChats()`, which hydrate every hit with
`getMessageModel` — that serializes the whole message and is what breaks on
current @lid chats. On a media message `body` holds the base64 payload, so only
`chat`-type messages return `body`; everything else returns its `caption`.

`/messages` pulls real conversation history on demand — 2 to 202 messages in
633ms in testing, reaching months back. whatsapp-web.js's `chat.fetchMessages()`
is dead on this build only because it calls
`loadEarlierMsgs(chat, chat.msgs)` positionally: the module now takes a single
options object, so it throws on an undefined internal. `loadEarlierMsgs({chat})`
works, and needs no open chat.

That last part matters. Opening a chat through `Store.Cmd.openChatAt({chat})`
also loads history, but risks clearing the unread marker that `/chats` reports,
which would make `unread` useless. Loading straight into the collection leaves
`unreadCount` untouched — verified before and after.

## Monitoring

Set `AI_GATEWAY_API_KEY` in `.env.shared` (all bots) or `.env.<name>` (one bot)
to transcribe through Vercel AI Gateway with `microsoft/mai-transcribe-2.5`
(Dec 2026: beat `whisper-1` on a noisy German test clip, ~40% faster, $0.10/h
vs $0.36/h; accepts ogg/opus, m4a, mp3). `TRANSCRIPTION_MODEL=openai/whisper-1`
rolls back. Requests use the gateway key's billing setup. Without this key, the
bot uses `OPENAI_API_KEY` directly with `whisper-1`. Gateway errors never cause
fallback to direct OpenAI. Recreate the affected container with
`docker compose up -d <name>` after changing credentials.

Calling Azure directly is slower, not faster: measured Dec 2026 from the server,
a 4s clip took 459ms via the gateway vs 567ms (swedencentral) and 623ms
(northeurope) direct. The gateway's Frankfurt edge is 5ms away and keeps warm
connections to Azure; a fresh direct TLS handshake alone costs ~100ms. Each
transcribed voice note logs a `[Timing]` line (download / transcribe / reply).
Vercel requests have a two-minute overall timeout and at most two retries.

Transcription failures are returned as `Transcription failed: <error>` instead of
being reported as unintelligible audio. After three consecutive connection failures
(including timeouts, counted after SDK retries), the bot exits with status 1.
It waits 10 seconds to allow the error reply to send; Docker's
`restart: unless-stopped` policy then restarts that instance. Successful
transcriptions and non-connection errors reset the counter. Authentication,
rate-limit, and other API response errors do not trigger a restart. Once a
restart is scheduled, concurrent requests cannot cancel it.

    docker stats --no-stream
    free -m

If an instance is repeatedly OOM-killed (`docker inspect wa-jw-private |
grep OOMKilled`), raise its `mem_limit` — but the sum of all four plus ~0.3 GiB
overhead should stay under RAM + swap.

## Which branch?

This config is on `master`. Production on the old Hetzner box runs `version-2`,
which has diverged, and that server carries ~150 lines that exist only on the
server and are not in git. Confirm `master` is the code you want these four bots
running before you cut over — nothing here pulls in those server-only changes.

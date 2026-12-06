FROM node:22-bookworm-slim

RUN apt update && apt install -y \
  libgbm-dev libasound2 libatk1.0-0 libc6 libcairo2 libcups2 \
  libdbus-1-3 libexpat1 libfontconfig1 libgcc1 libgdk-pixbuf-2.0-0 \
  libglib2.0-0 libgtk-3-0 libnspr4 libpango-1.0-0 libpangocairo-1.0-0 libstdc++6 \
  libx11-6 libx11-xcb1 libxcb1 libxcomposite1 libxcursor1 libxdamage1 libxext6 \
  libxfixes3 libxi6 libxrandr2 libxrender1 libxss1 libxtst6 ca-certificates \
  fonts-liberation libnss3 lsb-release xdg-utils wget gosu \
  && rm -rf /var/lib/apt/lists/*

# Install pnpm
RUN corepack enable && corepack prepare pnpm@10.29.2 --activate

# Create non-root user
RUN useradd -m -s /bin/bash botuser

WORKDIR /app/

# Let puppeteer download its own compatible Chrome
ENV PUPPETEER_CACHE_DIR="/app/.cache/puppeteer"

COPY package.json pnpm-lock.yaml ./

RUN pnpm install --frozen-lockfile

# Download puppeteer's compatible Chrome
RUN npx puppeteer browsers install chrome

# Patch whatsapp-web.js: change waitUntil from 'load' to 'domcontentloaded'
# The 'load' event never fires on some Chrome/headless combinations with WhatsApp Web
RUN find /app/node_modules -path '*/whatsapp-web.js/src/Client.js' -exec \
  sed -i "s/waitUntil: 'load'/waitUntil: 'domcontentloaded'/" {} \;

# Patch whatsapp-web.js: WhatsApp Web 2.3000.1047xxx (Sep 2026) dropped the
# WAWebSetPushnameConnAction module. The unguarded property access throws and
# takes the whole store injection with it, so the client never goes READY.
# Only setDisplayName() needs it, which this bot never calls.
RUN find /app/node_modules -path '*/whatsapp-web.js/src/util/Injected/Store.js' -exec \
  sed -i "s/window.require('WAWebSetPushnameConnAction').setPushname/window.require('WAWebSetPushnameConnAction')?.setPushname/" {} \;

# Patch whatsapp-web.js: WhatsApp Web 2.3000.1050xxx (Oct 2026) validates the
# mimetype in downloadAndMaybeDecrypt. downloadMedia() doesn't pass one, so it
# defaults to application/octet-stream and every voice note throws
# "InvalidMediaFileType: Unexpected mimetype application/octet-stream for media type ptt".
RUN find /app/node_modules -path '*/whatsapp-web.js/src/structures/Message.js' -exec \
  sed -i "s/type: msg.type,/type: msg.type, mimetype: msg.mimetype,/" {} \;

# Create directories with correct ownership
RUN mkdir -p /app/.wwebjs_auth && chown -R botuser:botuser /app

COPY --chown=botuser:botuser . .

COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

ENTRYPOINT ["/entrypoint.sh"]

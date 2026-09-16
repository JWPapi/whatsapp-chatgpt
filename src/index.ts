import qrcode from 'qrcode-terminal'
import { Client, Events, LocalAuth } from 'whatsapp-web.js'

import constants from './constants.js'
import * as cli from './cli/ui.js'
import { handleIncomingMessage } from './handlers/message.js'
import { startNotificationServer } from './notification-server.js'

// Global error handlers to prevent crashes from whatsapp-web.js internal errors
process.on('unhandledRejection', (reason: unknown) => {
  const errorMsg = (reason as Error)?.message || String(reason)
  if (errorMsg.includes('markedUnread') || errorMsg.includes('undefined')) {
    console.error('[WhatsApp] Suppressed internal WhatsApp error:', errorMsg)
    return
  }
  console.error('[Unhandled Rejection]', reason)
})

process.on('uncaughtException', (error: Error) => {
  const errorMsg = error?.message || String(error)
  if (errorMsg.includes('markedUnread') || errorMsg.includes('undefined')) {
    console.error('[WhatsApp] Suppressed internal WhatsApp error:', errorMsg)
    return
  }
  console.error('[Uncaught Exception]', error)
  process.exit(1)
})

export let botReadyTimestamp: Date | null = null

console.log('environment:', process.env.ENVIRONMENT)

const client = new Client({
  authStrategy: new LocalAuth(),
  markOnlineOnConnect: false,
  webVersionCache: { type: 'none' },
  authTimeoutMs: 300000, // 5 minutes for first QR auth
  qrMaxRetries: 5,
  puppeteer: {
    headless: true,
    ...(process.env.PUPPETEER_EXECUTABLE_PATH
      ? { executablePath: process.env.PUPPETEER_EXECUTABLE_PATH }
      : {}),
    protocolTimeout: 180000, // 3 minute timeout
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-software-rasterizer',
      '--no-first-run',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-default-apps',
      '--disable-sync',
      '--disable-translate',
      '--metrics-recording-only',
      '--mute-audio',
      '--no-default-browser-check',
    ],
  },
})

const start = async (): Promise<void> => {
  cli.printIntro()
  let ready = false
  startNotificationServer(client, () => ready)

  try {
    client.on(Events.QR_RECEIVED, (qr: string) => {
      qrcode.generate(qr, { small: true }, (qrcode: string) => {
        cli.printQRCode(qrcode)
      })
    })

    client.on(Events.LOADING_SCREEN, (percent: string, message: string) => {
      console.log(`[DEBUG] LOADING_SCREEN: ${percent}% - ${message}`)
      if (percent == '0') {
        cli.printLoading()
      }
    })

    client.on(Events.AUTHENTICATED, () => {
      cli.printAuthenticated()
    })

    client.on(Events.AUTHENTICATION_FAILURE, () => {
      ready = false
      console.log('[DEBUG] AUTHENTICATION_FAILURE event fired')
      cli.printAuthenticationFailure()
    })

    client.on(Events.DISCONNECTED, (reason: string) => {
      ready = false
      console.log(`[DEBUG] DISCONNECTED: ${reason}`)
    })

    client.on(Events.READY, () => {
      ready = true
      console.log('[DEBUG] READY event fired')
      cli.printOutro()

      if (process.env.AI_GATEWAY_API_KEY) {
        cli.print('[Startup] Transcription (Whisper via Vercel AI Gateway) ready')
      } else if (!process.env.OPENAI_API_KEY) {
        cli.print(
          '[Startup] WARNING: AI_GATEWAY_API_KEY and OPENAI_API_KEY missing; transcription will fail',
        )
      } else {
        cli.print('[Startup] Transcription (Whisper) ready')
      }

      botReadyTimestamp = new Date()
    })

    client.on(Events.MESSAGE_RECEIVED, async message => {
      try {
        if (message.from == constants.statusBroadcast) {
          cli.print(`Ignoring message from status broadcast: ${message.from}`)
          return
        }

        await handleIncomingMessage(message)
      } catch (error) {
        const err = error as Error
        console.error('[MESSAGE_RECEIVED] Error handling message:', err.message)
        console.error('[MESSAGE_RECEIVED] Stack:', err.stack)
      }
    })

    client.on(Events.MESSAGE_CREATE, async message => {
      try {
        if (message.from == constants.statusBroadcast) return

        if (!message.fromMe) return

        await handleIncomingMessage(message)
      } catch (error) {
        const err = error as Error
        console.error('[MESSAGE_CREATE] Error handling message:', err.message)
        console.error('[MESSAGE_CREATE] Stack:', err.stack)
        try {
          console.error(
            '[MESSAGE_CREATE] Context:',
            JSON.stringify({
              from: message?.from,
              to: (message as any)?.to,
              fromMe: message?.fromMe,
              hasMedia: message?.hasMedia,
              type: (message as any)?.type,
              deviceType: (message as any)?.deviceType,
              hasBody: Boolean(message?.body),
              // Leading upstream hypothesis: WhatsApp renamed the message-id
              // field, so `id._serialized` (used by downloadMedia) is undefined.
              idKeys: message?.id ? Object.keys(message.id as object) : null,
              idSerialized: (message?.id as any)?._serialized ?? null,
              idRaw: JSON.stringify(message?.id ?? null).slice(0, 200),
            }),
          )
        } catch (ctxErr) {
          console.error('[MESSAGE_CREATE] Context unavailable:', (ctxErr as Error).message)
        }
      }
    })

    client.initialize().catch(console.error)

    // whatsapp-web.js 1.34.6 only ever emits AUTHENTICATED/READY from AuthStore's
    // `change:hasSynced` event. Since WhatsApp Web 2.3000.1047xxx the flag is
    // already true by the time the library attaches that listener, so the event
    // never fires and the bot sits at "Opening session..." forever with a healthy,
    // connected page. Fire the binding ourselves when we see that state.
    // ponytail: polling nudge, drop it when upstream fixes the race.
    const nudge = setInterval(async () => {
      if (ready) return clearInterval(nudge)
      const page = (client as any).pupPage
      if (!page) return
      const stuck = await page
        .evaluate(
          () =>
            typeof (window as any).onAppStateHasSyncedEvent === 'function' &&
            (window as any).AuthStore?.AppState?.hasSynced === true,
        )
        .catch(() => false)
      if (!stuck) return
      clearInterval(nudge)
      console.log('[Startup] hasSynced already true, firing onAppStateHasSyncedEvent manually')
      page.evaluate(() => (window as any).onAppStateHasSyncedEvent()).catch((e: Error) => {
        console.error('[Startup] manual sync nudge failed:', e.message)
      })
    }, 60_000)
  } catch (error) {
    console.error('Error initializing WhatsApp client:', error)
    cli.printOutro()
    process.exit(1)
  }
}

start()

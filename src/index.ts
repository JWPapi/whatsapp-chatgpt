import qrcode from 'qrcode-terminal'
import { Client, Events, LocalAuth } from 'whatsapp-web.js'

import constants from './constants.js'
import * as cli from './cli/ui.js'
import { handleIncomingMessage } from './handlers/message.js'
import { startNotificationServer } from './notification-server.js'
import { gatewayTranscriptionModel } from './providers/openai.js'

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
        cli.print(
          `[Startup] Transcription (${gatewayTranscriptionModel()} via Vercel AI Gateway) ready`,
        )
      } else if (!process.env.OPENAI_API_KEY) {
        cli.print(
          '[Startup] WARNING: AI_GATEWAY_API_KEY and OPENAI_API_KEY missing; transcription will fail',
        )
      } else {
        cli.print('[Startup] Transcription (OpenAI whisper-1) ready')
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

    // Three ways whatsapp-web.js 1.34.6 leaves a healthy-looking page with a dead
    // client. All are silent: they happen inside page bindings, where puppeteer
    // swallows rejections.
    //
    //  1. READY is only ever emitted from AuthStore's `change:hasSynced` event.
    //     Since WhatsApp Web 2.3000.1047xxx the flag is already true by the time
    //     the listener attaches, so it never fires and the bot sits at
    //     "Opening session..." forever.
    //  2. attachEventListeners() can stall part-way through its 16 back-to-back
    //     page.exposeFunction() calls. A later hasSynced change re-enters the
    //     handler, sees window.Store/WWebJS already injected, skips the attach and
    //     emits READY anyway — so the bot reports ready having never reached the
    //     evaluate() that wires the Store.Msg listeners, and ignores every message.
    //  3. That stall can also wedge the whole CDP connection: every later
    //     pupPage call queues behind it and never returns, while a separate
    //     connection to the same browser answers in milliseconds. Nothing
    //     in-process can recover from this one, so the only way out is to die and
    //     let Docker's `restart: unless-stopped` bring us back.
    //
    // Missing bindings are the tell for (2): they are named by whatsapp-web.js
    // rather than by WhatsApp's minifier, so unlike the listener registry (a
    // minified `$1` today, `_events` in older builds) they survive a WhatsApp Web
    // release. The exposeFunction calls are the last thing before the wiring
    // evaluate, and that evaluate cannot fail on its own, so "all 16 present"
    // means the attach ran to completion.
    // ponytail: polling watchdog, drop it when upstream fixes any of this.
    const attachBindings = [
      'onAddMessageEvent',
      'onChangeMessageTypeEvent',
      'onChangeMessageEvent',
      'onRemoveMessageEvent',
      'onMessageAckEvent',
      'onChatUnreadCountEvent',
      'onMessageMediaUploadedEvent',
      'onAppStateChangedEvent',
      'onBatteryStateChangedEvent',
      'onIncomingCall',
      'onReaction',
      'onRemoveChatEvent',
      'onArchiveChatEvent',
      'onEditMessageEvent',
      'onAddMessageCiphertextEvent',
      'onPollVoteEvent',
    ]
    const TIMED_OUT = Symbol('timed-out')
    let stalledChecks = 0
    let hungChecks = 0
    let lastMissing = -1
    let reattached = false
    let busy = false

    // A healthy evaluate answers in milliseconds; anything slower means the
    // connection is queued behind the stalled attach, not merely busy.
    const ask = async <T>(run: Promise<T>): Promise<T | typeof TIMED_OUT> => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        return await Promise.race([
          run,
          new Promise<typeof TIMED_OUT>(resolve => {
            timer = setTimeout(() => resolve(TIMED_OUT), 30_000)
          }),
        ])
      } catch {
        return TIMED_OUT
      } finally {
        clearTimeout(timer)
      }
    }

    setInterval(async () => {
      const page = (client as any).pupPage
      if (!page || busy) return

      if (!ready) {
        const synced = await ask<boolean>(
          page.evaluate(
            () =>
              typeof (window as any).onAppStateHasSyncedEvent === 'function' &&
              (window as any).AuthStore?.AppState?.hasSynced === true,
          ),
        )
        if (synced === TIMED_OUT || !synced) return
        console.log('[Watchdog] hasSynced already true, firing onAppStateHasSyncedEvent manually')
        page.evaluate(() => (window as any).onAppStateHasSyncedEvent()).catch((e: Error) => {
          console.error('[Watchdog] manual sync nudge failed:', e.message)
        })
        return
      }

      const missing = await ask<string[]>(
        page.evaluate(
          (names: string[]) => names.filter(n => typeof (window as any)[n] !== 'function'),
          attachBindings,
        ),
      )

      if (missing === TIMED_OUT) {
        // A slow attach blocks these probes for as long as it runs — jw-private
        // was measured unresponsive for 4 minutes and then finished normally —
        // and a wedged connection looks exactly the same from here. Ten minutes
        // is well past the worst attach observed, so exiting is safe by then;
        // anything tighter restarts bots that were about to come up fine.
        if (++hungChecks < 10) return
        console.error('[Watchdog] puppeteer connection wedged; exiting for a clean restart')
        process.exit(1)
      }
      hungChecks = 0

      if (missing.length === 0) {
        lastMissing = 0
        stalledChecks = 0
        return
      }

      // The attach is slow — each exposeFunction takes seconds against a loaded
      // WhatsApp Web, so the full run can take minutes — and a slow attach in
      // flight looks exactly like a stalled one. Re-running it concurrently, or
      // after it has quietly finished, would double every message listener. So
      // only act once the missing count has stopped moving for three checks.
      if (missing.length !== lastMissing) {
        lastMissing = missing.length
        stalledChecks = 0
        return
      }
      if (++stalledChecks < 3) return
      console.log(`[Watchdog] attach incomplete, missing ${missing.length}: ${missing.join(', ')}`)

      if (reattached) {
        console.error('[Watchdog] still incomplete after a re-attach; exiting for a clean restart')
        process.exit(1)
      }

      reattached = true
      busy = true
      try {
        await (client as any).attachEventListeners()
        console.log('[Watchdog] event listeners attached')
      } catch (error) {
        console.error('[Watchdog] re-attach failed:', (error as Error).message)
      } finally {
        busy = false
      }
    }, 60_000)
  } catch (error) {
    console.error('Error initializing WhatsApp client:', error)
    cli.printOutro()
    process.exit(1)
  }
}

start()

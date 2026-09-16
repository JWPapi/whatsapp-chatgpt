/**
 * Message handler — transcribes incoming voice notes with Whisper.
 *
 * Flow:
 * 1. Ignore messages older than bot startup
 * 2. Ignore group chats unless enabled
 * 3. Transcribe audio media, reply with the text
 *
 * Anything that isn't audio is ignored outright.
 */

import config from '../config.js'
import * as cli from '../cli/ui.js'
import { safeReply, chunkMessage } from '../utils.js'
import { transcribeOpenAI } from '../providers/openai.js'
import { botReadyTimestamp } from '../index.js'
import { openArchive, safeArchive, type Archive } from '../archive.js'
import type { Message } from '../types.js'

// Off unless ARCHIVE_DB is set, so the kd-* bots on the same image never
// archive messages that are not ours to keep.
const archive: Archive | null = process.env.ARCHIVE_DB
  ? safeArchive(openArchive(process.env.ARCHIVE_DB, process.env.ENVIRONMENT ?? 'unknown'))
  : null

const GROUP_SUFFIX = '@g.us'

/**
 * WhatsApp Web 2.3000.1043xxx (rolled out ~Jul 14 2026) renamed the
 * serialized-message-id field from `_serialized` to `$1`. Every published
 * whatsapp-web.js (incl. latest 1.34.7) still reads `id._serialized`, so it
 * passes `undefined` into `window.Store.Msg.get()` and downloadMedia() throws
 * a minified `r`. Upstream: issue #201830, PRs #201832/#201840/#201848 —
 * all open, none released.
 *
 * Restoring the field on the way in fixes every library call that depends on
 * it, not just downloadMedia. We prefer `$1` (the exact original value) and
 * fall back to reconstructing from the unrenamed parts — `fromMe`, `remote`
 * and `id` survived minification — which is the workaround confirmed working
 * in #201830 and keeps us alive through a future rename to `$2`.
 *
 * Remove once upstream ships a release that understands the new field.
 */
function restoreSerializedId(message: Message): void {
  const id = message?.id as unknown as Record<string, unknown> | undefined
  if (!id || typeof id._serialized === 'string') return

  if (typeof id.$1 === 'string') {
    id._serialized = id.$1
  } else if (typeof id.fromMe === 'boolean' && id.remote && id.id) {
    id._serialized = `${id.fromMe}_${id.remote}_${id.id}`
  }
}

async function handleIncomingMessage(message: Message): Promise<void> {
  // Tracks how far we got, so a throw from inside the WhatsApp Web bundle
  // (which surfaces as a minified one-letter message) can be located.
  let step = 'entry'
  try {
    await handle(message, s => {
      step = s
    })
  } catch (err) {
    console.error(`[Message] threw at step "${step}": ${(err as Error).message}`)
    throw err
  }
}

async function handle(message: Message, mark: (s: string) => void): Promise<void> {
  mark('restore-id')
  restoreSerializedId(message)

  // Archive before every filter below. Those filters decide what is worth
  // transcribing and replying to; the archive wants the lot, including the
  // history WhatsApp replays on reconnect (it dedupes on message id).
  mark('archive')
  archive?.record(message)

  // 1. Drop anything that predates startup, and anything arriving before ready
  mark('ready-check')
  if (botReadyTimestamp == null) return
  mark('timestamp')
  if (message.timestamp != null && new Date(message.timestamp * 1000) < botReadyTimestamp) {
    return
  }

  // 2. Group filter, derived from the JID rather than getChat(). getChat() is a
  // round-trip into the WhatsApp Web bundle and throws on @lid-addressed chats,
  // which took out every message on the newly-linked accounts.
  mark('group-filter')
  if (!config.groupchatsEnabled && (message.from || '').endsWith(GROUP_SUFFIX)) {
    return
  }

  // 3. Audio only — everything else is not our business
  mark('hasMedia')
  if (!message.hasMedia) return

  if (config.transcriptionMode === 'disabled') {
    cli.print('[Transcription] Disabled, ignoring audio')
    return
  }

  mark('downloadMedia')
  const media = await message.downloadMedia()
  if (!media || !media.mimetype.startsWith('audio/')) return

  const audio = Buffer.from(media.data, 'base64')
  cli.print(`[Transcription] Transcribing ${(audio.length / 1024).toFixed(1)}KB audio...`)

  mark('transcribe')
  const { text, error } = await transcribeOpenAI(audio)

  if (error) {
    mark('transcription-error-reply')
    await safeReply(message, `Transcription failed: ${error.slice(0, 500)}\nPlease try again later.`)
    return
  }

  if (!text) {
    await safeReply(message, "I couldn't understand what you said.")
    return
  }

  cli.print(`[Transcription] Result: ${text}`)
  // Makes voice notes searchable by what was said in them.
  archive?.attachTranscript((message.id as any)?._serialized, text)

  for (const chunk of chunkMessage(`🎤 ${text}`)) {
    await safeReply(message, chunk)
  }
}

export { handleIncomingMessage }

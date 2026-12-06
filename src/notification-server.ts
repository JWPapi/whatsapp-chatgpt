import { createHash, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage } from 'node:http'
import { join } from 'node:path'
import { z } from 'zod'
import type { Client } from 'whatsapp-web.js'
import { restoreNotificationMessageKey } from './notification-message-key.js'

const commonFields = {
  eventId: z.string().min(1).max(200),
  text: z.string().min(1).max(12000),
}
const requestSchema = z.discriminatedUnion('route', [
  z.object({ ...commonFields, route: z.enum(['outreach', 'first-lead']) }).strict(),
  z
    .object({
      ...commonFields,
      route: z.literal('first-lead-reply'),
      phone: z.string().regex(/^\+\d{7,15}$/),
    })
    .strict(),
])

export type SearchHit = {
  id: string | null
  ts: number | null
  chat: string | null
  chatId: string | null
  from: string | null
  fromMe: boolean
  type: string | null
  body: string | null
  // Only /messages fills these: who wrote it (a group shows ids, not names),
  // what it quotes and whom it tags.
  fromName?: string | null
  replyTo?: string | null
  mentions?: string[]
}

type SendOptions = {
  sendSeen: false
  quotedMessageId?: string
  mentions?: string[]
  ignoreQuoteErrors?: false
}

type NotificationClient = {
  getChats(): Promise<Array<{ isGroup: boolean; name: string; id: { _serialized: string } }>>
  sendMessage(chatId: string, text: string, options: SendOptions): Promise<unknown>
  searchMessages(query: string, options: { limit: number; chatId?: string }): Promise<SearchHit[]>
  listChats(options: { limit: number; unread: boolean }): Promise<ChatSummary[]>
  chatMessages(options: { chatId: string; limit: number }): Promise<SearchHit[] | null>
  // false when the message is not in this session.
  react(messageId: string, emoji: string): Promise<boolean>
}

// No `page`: WhatsApp's own pagination overlaps — asking for page 1 of a
// 2-result page returns 3 rows including both from page 0 — but page 0 with a
// large enough limit returns the complete result set anyway (46 of 46 matches
// reaching back to 2023, in 50ms). A bigger limit is the honest knob.
export type ChatSummary = {
  id: string
  name: string | null
  isGroup: boolean
  unread: number
  ts: number | null
  lastFromMe: boolean | null
  last: string | null
}

const chatsSchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(30),
  unread: z.coerce.boolean().default(false),
})

const sendSchema = z
  .object({
    // A resolved chat id, never a display name: the caller has to look the
    // contact up first, so an ambiguous "Kambiz" can never silently pick one.
    chatId: z.string().regex(/^[\w.-]+@(c\.us|g\.us|lid)$/),
    text: z.string().min(1).max(4000),
    // Message id from /messages: the new message quotes it, as a reply does.
    // The last part is the sender in a group and e.g. "out" in a direct chat.
    replyTo: z
      .string()
      .regex(/^(true|false)_[\w.-]+@(c\.us|g\.us|lid)_[A-Za-z0-9]+(_[\w.@-]+)?$/)
      .optional(),
    // Sender ids from /messages. WhatsApp shows a tag only where the text
    // carries "@<digits of the id>", so each one has to appear there.
    mentions: z
      .array(z.string().regex(/^\d+@(c\.us|lid)$/))
      .max(10)
      .optional(),
  })
  .strict()

const reactSchema = z
  .object({
    // Message id from /messages, same shape as send's replyTo.
    messageId: z.string().regex(/^(true|false)_[\w.-]+@(c\.us|g\.us|lid)_[A-Za-z0-9]+(_[\w.@-]+)?$/),
    // One emoji; an empty string removes our reaction.
    emoji: z.string().max(16).refine(e => e === '' || !/[\p{L}\p{N}\s]/u.test(e), 'not an emoji'),
  })
  .strict()

const messagesSchema = z.object({
  chat: z.string().min(1).max(100),
  limit: z.coerce.number().int().min(1).max(500).default(50),
})

const searchSchema = z.object({
  q: z.string().min(1).max(200),
  limit: z.coerce.number().int().min(1).max(500).default(20),
  chat: z.string().max(100).optional(),
})

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message)
  }
}

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 64000) throw new HttpError(413, 'Request too large')
    chunks.push(Buffer.from(chunk))
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch {
    throw new HttpError(400, 'Invalid JSON')
  }
}

/** Server-configured destinations only: callers cannot send to arbitrary chats. */
export function createNotificationServer(options: {
  client: NotificationClient
  ready: () => boolean
  token: string
  routes: Record<'outreach' | 'first-lead', string[]>
  journalDirectory: string
}) {
  if (options.token.length < 32)
    throw new Error('Notification token must have at least 32 characters')
  for (const groups of Object.values(options.routes)) {
    if (groups.some(id => !/^\d+(?:-\d+)?@g\.us$/.test(id)))
      throw new Error('Invalid notification group ID')
  }
  const tokenHash = createHash('sha256').update(`Bearer ${options.token}`).digest()
  let queue: Promise<unknown> = Promise.resolve()
  let queued = 0

  const deliver = async (input: z.infer<typeof requestSchema>) => {
    const groups =
      input.route === 'first-lead-reply'
        ? [`${input.phone.slice(1)}@c.us`]
        : [...new Set(options.routes[input.route])]
    if (!groups.length) throw new HttpError(503, 'No groups configured for this route')
    if (!options.ready()) throw new HttpError(503, 'WhatsApp is disconnected')
    await mkdir(options.journalDirectory, { recursive: true, mode: 0o700 })
    const bodyHash = createHash('sha256').update(input.text).digest('hex')
    for (const group of groups) {
      const key = createHash('sha256')
        .update(JSON.stringify([input.route, input.eventId, group]))
        .digest('hex')
      const file = join(options.journalDirectory, `${key}.json`)
      let previous: { state: string; bodyHash: string } | undefined
      try {
        previous = JSON.parse(await readFile(file, 'utf8'))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      if (previous) {
        if (previous.bodyHash !== bodyHash)
          throw new HttpError(409, 'Event ID already used with different content')
        if (previous.state === 'sent') continue
        // A crash/timeout during send is ambiguous. Require reconciliation instead of duplicating a lead.
        throw new HttpError(
          409,
          'Delivery uncertain; operator must reconcile the notification journal',
        )
      }
      await writeFile(
        file,
        JSON.stringify({ state: 'sending', bodyHash, at: new Date().toISOString() }),
        { flag: 'wx', mode: 0o600 },
      )
      try {
        const message = await options.client.sendMessage(group, input.text, { sendSeen: false })
        if (!message || typeof message !== 'object' || !('id' in message))
          throw new Error('No message acknowledgement')
        await writeFile(
          file,
          JSON.stringify({ state: 'sent', bodyHash, at: new Date().toISOString() }),
          { mode: 0o600 },
        )
      } catch {
        throw new HttpError(
          409,
          'Delivery uncertain; operator must reconcile the notification journal',
        )
      }
    }
    return { delivered: groups.length }
  }

  const server = createServer(async (req, res) => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    try {
      const supplied = createHash('sha256')
        .update(req.headers.authorization ?? '')
        .digest()
      if (!timingSafeEqual(tokenHash, supplied)) throw new HttpError(401, 'Unauthorized')
      if (req.method === 'GET' && req.url === '/health') {
        reply(options.ready() ? 200 : 503, {
          ready: options.ready(),
          routes: Object.fromEntries(
            Object.entries(options.routes).map(([route, ids]) => [route, ids.length]),
          ),
        })
        return
      }
      if (req.method === 'GET' && req.url === '/groups') {
        if (!options.ready()) throw new HttpError(503, 'WhatsApp is disconnected')
        const chats = await options.client.getChats()
        reply(
          200,
          chats
            .filter(chat => chat.isGroup)
            .map(chat => ({ id: chat.id._serialized, name: chat.name })),
        )
        return
      }
      if (req.method === 'GET' && (req.url ?? '').startsWith('/chats?')) {
        if (!options.ready()) throw new HttpError(503, 'WhatsApp is disconnected')
        const params = new URL(req.url ?? '', 'http://localhost').searchParams
        const parsed = chatsSchema.safeParse(Object.fromEntries(params))
        if (!parsed.success) throw new HttpError(400, 'Invalid request')
        reply(200, await options.client.listChats(parsed.data))
        return
      }
      if (req.method === 'GET' && (req.url ?? '').startsWith('/messages?')) {
        if (!options.ready()) throw new HttpError(503, 'WhatsApp is disconnected')
        const params = new URL(req.url ?? '', 'http://localhost').searchParams
        const parsed = messagesSchema.safeParse(Object.fromEntries(params))
        if (!parsed.success) throw new HttpError(400, 'Invalid request')
        const messages = await options.client.chatMessages({
          chatId: parsed.data.chat,
          limit: parsed.data.limit,
        })
        if (messages === null) throw new HttpError(404, 'No such chat')
        reply(200, messages)
        return
      }
      if (req.method === 'POST' && req.url === '/send') {
        if (!options.ready()) throw new HttpError(503, 'WhatsApp is disconnected')
        const parsed = sendSchema.safeParse(await readBody(req))
        if (!parsed.success) throw new HttpError(400, 'Invalid message')
        const { chatId, text, replyTo, mentions = [] } = parsed.data
        if (replyTo && replyTo.split('_')[1] !== chatId)
          throw new HttpError(400, 'replyTo is a message from another chat')
        const untagged = mentions.find(id => !text.includes(`@${id.split('@')[0]}`))
        if (untagged)
          throw new HttpError(400, `Text must contain @${untagged.split('@')[0]} to mention ${untagged}`)
        await options.client.sendMessage(chatId, text, {
          sendSeen: false,
          // Fail instead of quietly sending without the quote.
          ...(replyTo ? { quotedMessageId: replyTo, ignoreQuoteErrors: false as const } : {}),
          ...(mentions.length ? { mentions } : {}),
        })
        reply(200, { sent: true, chatId })
        return
      }
      if (req.method === 'POST' && req.url === '/react') {
        if (!options.ready()) throw new HttpError(503, 'WhatsApp is disconnected')
        const parsed = reactSchema.safeParse(await readBody(req))
        if (!parsed.success) throw new HttpError(400, 'Invalid reaction')
        const { messageId, emoji } = parsed.data
        if (!(await options.client.react(messageId, emoji))) throw new HttpError(404, 'No such message')
        reply(200, { reacted: true, messageId, emoji })
        return
      }
      if (req.method === 'GET' && (req.url ?? '').startsWith('/search?')) {
        if (!options.ready()) throw new HttpError(503, 'WhatsApp is disconnected')
        const params = new URL(req.url ?? '', 'http://localhost').searchParams
        const parsed = searchSchema.safeParse(Object.fromEntries(params))
        if (!parsed.success) throw new HttpError(400, 'Invalid search')
        const { q, limit, chat } = parsed.data
        reply(200, await options.client.searchMessages(q, { limit, chatId: chat }))
        return
      }
      if (req.method !== 'POST' || req.url !== '/notifications')
        throw new HttpError(404, 'Not found')
      const parsed = requestSchema.safeParse(await readBody(req))
      if (!parsed.success) throw new HttpError(400, 'Invalid notification')
      if (queued >= 50) throw new HttpError(429, 'Notification queue full')
      queued++
      const result = queue.then(() => deliver(parsed.data))
      queue = result.catch(() => undefined)
      try {
        reply(200, await result)
      } finally {
        queued--
      }
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500
      reply(status, {
        error: error instanceof HttpError ? error.message : 'Notification service failed',
      })
      if (status >= 500 || status === 409)
        console.error(`[Notifications] Request failed (${status})`)
    }
  })
  server.requestTimeout = 15000
  server.headersTimeout = 10000
  return server
}

export function startNotificationServer(client: Client, ready: () => boolean) {
  const token = process.env.NOTIFICATION_API_TOKEN
  if (!token) return
  const ids = (value?: string) =>
    (value ?? '')
      .split(',')
      .map(id => id.trim())
      .filter(Boolean)
  const server = createNotificationServer({
    client: {
      sendMessage: async (chatId, text, options) => {
        if (!client.pupPage) throw new Error('WhatsApp browser is unavailable')
        await client.pupPage.evaluate(restoreNotificationMessageKey)
        return client.sendMessage(chatId, text, { ...options, waitUntilMsgSent: true })
      },
      // Queries WhatsApp's own index in the live session, so results are as
      // current as the phone is. Projected in the page rather than through
      // client.searchMessages(), which maps every hit with WWebJS.getMessageModel
      // — that serializes the whole message and is exactly what breaks on the
      // current @lid chats and renamed id fields. We only need six fields.
      searchMessages: async (query, { limit, chatId }) => {
        if (!client.pupPage) throw new Error('WhatsApp browser is unavailable')
        return client.pupPage.evaluate(
          async (q: string, n: number, remote?: string) => {
            const store = (globalThis as any).Store
            const { messages } = await store.Msg.search(q, 0, n, remote)
            // On a media message `body` holds the base64 payload and the
            // human text lives in `caption` — returning body blindly floods
            // results with megabytes of image data.
            const text = (m: any) => (m?.type === 'chat' ? (m?.body ?? null) : (m?.caption ?? null))
            return (messages ?? []).map((m: any) => {
              const id = m?.id ?? {}
              const chatJid =
                id.remote?._serialized ?? id.remote ?? m?.from?._serialized ?? m?.from ?? null
              let name: string | null = null
              try {
                const chat = chatJid ? store.Chat.get(chatJid) : null
                name = chat?.formattedTitle ?? chat?.name ?? null
              } catch {
                name = null
              }
              return {
                id: id._serialized ?? id.$1 ?? null,
                ts: m?.t ?? null,
                chat: name,
                chatId: typeof chatJid === 'string' ? chatJid : null,
                from: id.fromMe
                  ? 'me'
                  : (m?.author?._serialized ?? m?.author ?? m?.from?.user ?? null),
                fromMe: Boolean(id.fromMe),
                type: m?.type ?? null,
                body: text(m),
              }
            })
          },
          query,
          limit,
          chatId,
        )
      },
      // Real conversation history, pulled on demand.
      //
      // whatsapp-web.js's chat.fetchMessages() is dead on this build because it
      // calls loadEarlierMsgs(chat, chat.msgs) positionally; the module now takes
      // a single options object, so it throws on an undefined internal. Passing
      // {chat} works and needs no open chat — which matters, because opening one
      // through Store.Cmd risks clearing the unread marker we report in /chats.
      chatMessages: async ({ chatId, limit }) => {
        if (!client.pupPage) throw new Error('WhatsApp browser is unavailable')
        return client.pupPage.evaluate(
          async (id: string, n: number) => {
            const store = (globalThis as any).Store
            const load = (globalThis as any).require('WAWebChatLoadMessages')
            const chat = store.Chat.get(id)
            if (!chat) return null

            // Each round fetches a page; cap the rounds so a chat that keeps
            // returning a trickle cannot spin here forever.
            for (let round = 0; round < 30; round++) {
              if ((chat.msgs?.getModelsArray?.() ?? []).length >= n) break
              const got = await load.loadEarlierMsgs({ chat })
              // Returns undefined, not [], once it runs out.
              if (!Array.isArray(got) || got.length === 0) break
            }

            const all = chat.msgs?.getModelsArray?.() ?? []
            const serialized = (wid: any) => wid?._serialized ?? (typeof wid === 'string' ? wid : null)
            // Address-book name first, then the name the sender set themselves.
            const senderName = (m: any) => {
              try {
                const contact = m?.senderObj ?? store.Contact.get(serialized(m?.author) ?? '')
                return contact?.name ?? contact?.pushname ?? m?.notifyName ?? contact?.verifiedName ?? null
              } catch {
                return m?.notifyName ?? null
              }
            }
            return all.slice(-n).map((m: any) => {
              const mid = m?.id ?? {}
              return {
                fromName: mid.fromMe ? null : senderName(m),
                replyTo: m?.quotedStanzaID ?? null,
                mentions: (m?.mentionedJidList ?? []).map(serialized).filter(Boolean),
                id: mid._serialized ?? mid.$1 ?? null,
                ts: m?.t ?? null,
                chat: chat.formattedTitle ?? chat.name ?? null,
                chatId: id,
                from: mid.fromMe ? 'me' : (m?.author?._serialized ?? m?.author ?? null),
                fromMe: Boolean(mid.fromMe),
                type: m?.type ?? null,
                body: m?.type === 'chat' ? (m?.body ?? null) : (m?.caption ?? null),
              }
            })
          },
          chatId,
          limit,
        )
      },
      // Same lookup as whatsapp-web.js's Message.react(), but reports whether
      // the message was found instead of silently doing nothing.
      react: async (messageId, emoji) => {
        if (!client.pupPage) throw new Error('WhatsApp browser is unavailable')
        return client.pupPage.evaluate(
          async (id: string, reaction: string) => {
            const store = (globalThis as any).Store
            const msg = store.Msg.get(id) ?? (await store.Msg.getMessagesById([id]))?.messages?.[0]
            if (!msg) return false
            await store.sendReactionToMsg(msg, reaction)
            return true
          },
          messageId,
          emoji,
        )
      },
      // Reads the chat models directly for the same reason as searchMessages:
      // WWebJS.getChats() hydrates every contact and last message, which is
      // what breaks on @lid chats.
      listChats: async ({ limit, unread }) => {
        if (!client.pupPage) throw new Error('WhatsApp browser is unavailable')
        return client.pupPage.evaluate(
          (n: number, unreadOnly: boolean) => {
            const store = (globalThis as any).Store
            return store.Chat.getModelsArray()
              .slice()
              .sort((a: any, b: any) => (b?.t ?? 0) - (a?.t ?? 0))
              .filter((c: any) => (unreadOnly ? (c?.unreadCount ?? 0) > 0 : true))
              .slice(0, n)
              .map((c: any) => {
                const msgs = c?.msgs?.getModelsArray?.() ?? []
                const last = msgs[msgs.length - 1]
                return {
                  id: c?.id?._serialized ?? null,
                  name: c?.formattedTitle ?? c?.name ?? null,
                  isGroup: c?.id?.server === 'g.us',
                  unread: c?.unreadCount ?? 0,
                  ts: c?.t ?? null,
                  lastFromMe: last?.id ? Boolean(last.id.fromMe) : null,
                  last: last
                    ? (last.type === 'chat' ? (last.body ?? null) : (last.caption ?? null))
                    : null,
                }
              })
              .filter((c: any) => c.id)
          },
          limit,
          unread,
        )
      },
      getChats: async () => {
        try {
          return await client.getChats()
        } catch {
          // getChats serializes every contact and last message; current @lid chats can
          // break that upstream. Read group names/IDs only, without contact/message hydration.
          if (!client.pupPage) throw new Error('WhatsApp browser is unavailable')
          return client.pupPage.evaluate(() => {
            const store = (
              globalThis as unknown as {
                Store: {
                  Chat: {
                    getModelsArray(): Array<{
                      id: { server?: string; user?: string; _serialized?: string }
                      name?: string
                      formattedTitle?: string
                    }>
                  }
                }
              }
            ).Store
            return store.Chat.getModelsArray()
              .filter(chat => chat.id?.server === 'g.us')
              .map(chat => ({
                isGroup: true,
                name: chat.name || chat.formattedTitle || '',
                id: { _serialized: chat.id._serialized || `${chat.id.user}@g.us` },
              }))
          })
        }
      },
    },
    ready,
    token,
    routes: {
      outreach: ids(process.env.NOTIFICATION_OUTREACH_GROUP_IDS),
      'first-lead': ids(process.env.NOTIFICATION_FIRST_LEAD_GROUP_IDS),
    },
    journalDirectory: process.env.NOTIFICATION_JOURNAL_DIR ?? '/app/notification-data',
  })
  server.listen(
    Number(process.env.NOTIFICATION_API_PORT ?? 8787),
    process.env.NOTIFICATION_API_HOST ?? '127.0.0.1',
    () => {
      console.log('[Notifications] Authenticated notification API listening')
    },
  )
}

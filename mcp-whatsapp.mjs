#!/usr/bin/env node
/**
 * MCP server exposing a running WhatsApp Web session as tools.
 *
 * Every tool is a live call into the session on the bot server — nothing is
 * cached, copied or backfilled here. Transport is stdio JSON-RPC, which is
 * ~100 lines, so this has no dependencies.
 *
 *   claude mcp add whatsapp -- node /path/to/mcp-whatsapp.mjs
 *
 * WA_SSH overrides the host (default root@188.68.59.3).
 */

import { execFile } from 'node:child_process'
import { createInterface } from 'node:readline'

const SSH = process.env.WA_SSH ?? 'root@188.68.59.3'
const WA = '/opt/whatsapp-bots/wa.sh'
const PROTOCOL_VERSION = '2024-11-05'

const account = { type: 'string', enum: ['jw-business', 'jw-private'], default: 'jw-business' }
const chatId = {
  type: 'string',
  description: 'Chat id from whatsapp_find_chat, e.g. 236219023790091@lid. Never a display name.',
}

const tools = [
  {
    name: 'whatsapp_recent',
    description:
      'Recent WhatsApp chats, newest first, with unread counts and each chat\'s last message. Use for "who messaged me" or "what is new".',
    inputSchema: {
      type: 'object',
      properties: { account, limit: { type: 'integer', default: 30, maximum: 200 } },
    },
    run: a => ['recent', String(a.limit ?? 30)],
  },
  {
    name: 'whatsapp_unread',
    description:
      'Only chats with unread messages. Use for "what needs a reply". Reading never clears the unread marker.',
    inputSchema: { type: 'object', properties: { account } },
    run: () => ['unread'],
  },
  {
    name: 'whatsapp_search',
    description:
      "Search WhatsApp's own message index in the live session, across all chats. Reaches back years. Newest first. Returns the complete match set if the limit is high enough; there is no paging, so raise the limit rather than asking for a next page.",
    inputSchema: {
      type: 'object',
      properties: {
        account,
        query: { type: 'string' },
        limit: { type: 'integer', default: 20, maximum: 500 },
      },
      required: ['query'],
    },
    run: a => ['search', a.query, String(a.limit ?? 20)],
  },
  {
    name: 'whatsapp_find_chat',
    description:
      'Resolve a person or group name to a chat id. Returns every match — if more than one comes back, ask which before acting.',
    inputSchema: {
      type: 'object',
      properties: { account, name: { type: 'string' } },
      required: ['name'],
    },
    run: a => ['chat', a.name],
  },
  {
    name: 'whatsapp_read',
    description:
      'Read one conversation, oldest last, pulling older pages from WhatsApp on demand. Use to catch up on a thread or work out what someone is waiting on. Does not open the chat, so unread markers survive. Each line names its sender; set ids to also get <sender id> <message id>, which whatsapp_send needs to reply to or tag someone.',
    inputSchema: {
      type: 'object',
      properties: {
        account,
        chatId,
        limit: { type: 'integer', default: 50, maximum: 500 },
        ids: { type: 'boolean', default: false, description: 'Also print each message\'s sender id and message id.' },
      },
      required: ['chatId'],
    },
    flags: a => (a.ids ? ['-i'] : []),
    run: a => ['read', a.chatId, String(a.limit ?? 50)],
  },
  {
    name: 'whatsapp_send',
    description:
      'Send a WhatsApp message. Confirm the resolved contact name and exact text with the user before calling this — a sent message goes to a real person and cannot be recalled. Takes a chat id from whatsapp_find_chat, never a display name. In a group, address the person you are talking to: answer their message with replyTo, or tag them with mentions when there is no message of theirs to answer. Both ids come from whatsapp_read with ids: true.',
    inputSchema: {
      type: 'object',
      properties: {
        account,
        chatId,
        text: { type: 'string' },
        replyTo: {
          type: 'string',
          description: 'Message id to quote, so this message shows as a reply to it. Must be from the same chat.',
        },
        mentions: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Sender ids to tag, e.g. ["27105622511672@lid"]. The text must contain @<digits of the id> (here @27105622511672) where the tag should appear; WhatsApp shows it as the person\'s name.',
        },
      },
      required: ['chatId', 'text'],
    },
    run: a => [
      'send',
      ...(a.replyTo ? ['-r', a.replyTo] : []),
      ...(a.mentions ?? []).flatMap(id => ['-m', id]),
      a.chatId,
      a.text,
    ],
  },
  {
    name: 'whatsapp_react',
    description:
      'React to a WhatsApp message with an emoji, like a long-press reaction. Takes the message id from whatsapp_read with ids: true. An empty emoji removes your reaction. Like a send, others see it, so only react when the user asked to.',
    inputSchema: {
      type: 'object',
      properties: {
        account,
        messageId: { type: 'string', description: 'Message id from whatsapp_read with ids: true.' },
        emoji: { type: 'string', description: 'One emoji, e.g. "😂". Empty string removes the reaction.' },
      },
      required: ['messageId', 'emoji'],
    },
    run: a => ['react', a.messageId, a.emoji],
  },
]

const shellQuote = arg => `'${String(arg).replace(/'/g, `'\\''`)}'`

const sh = args =>
  new Promise(resolve => {
    // No local shell, but ssh joins its arguments into one string that the
    // remote shell parses again. Each argument is single-quoted for that shell,
    // so spaces, quotes, newlines and $ in a message arrive as typed.
    execFile('ssh', [SSH, WA, ...args.map(shellQuote)], { timeout: 60_000, maxBuffer: 8 << 20 }, (err, out, e) =>
      resolve(err ? `${out || ''}${e || err.message}`.trim() || 'command failed' : out.trim()),
    )
  })

const send = msg => process.stdout.write(JSON.stringify(msg) + '\n')

const handle = async req => {
  const { method, params } = req

  if (method === 'initialize')
    return {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: 'whatsapp', version: '1.0.0' },
    }

  if (method === 'tools/list')
    return { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) }

  if (method === 'tools/call') {
    const tool = tools.find(t => t.name === params?.name)
    if (!tool) throw new Error(`Unknown tool: ${params?.name}`)
    const args = params.arguments ?? {}
    const flags = [
      ...(args.account && args.account !== 'jw-business' ? ['-a', args.account] : []),
      ...(tool.flags?.(args) ?? []),
    ]
    const text = await sh([...flags, ...tool.run(args)])
    return { content: [{ type: 'text', text: text || '(no results)' }] }
  }

  throw new Error(`Unknown method: ${method}`)
}

createInterface({ input: process.stdin }).on('line', async line => {
  if (!line.trim()) return
  let req
  try {
    req = JSON.parse(line)
  } catch {
    return
  }
  try {
    const result = await handle(req)
    // Notifications carry no id and must never be answered.
    if (req.id !== undefined && req.id !== null) send({ jsonrpc: '2.0', id: req.id, result })
  } catch (error) {
    if (req.id !== undefined && req.id !== null)
      send({ jsonrpc: '2.0', id: req.id, error: { code: -32603, message: error.message } })
  }
})

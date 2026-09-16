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
      'Read one conversation, oldest last, pulling older pages from WhatsApp on demand. Use to catch up on a thread or work out what someone is waiting on. Does not open the chat, so unread markers survive.',
    inputSchema: {
      type: 'object',
      properties: { account, chatId, limit: { type: 'integer', default: 50, maximum: 500 } },
      required: ['chatId'],
    },
    run: a => ['read', a.chatId, String(a.limit ?? 50)],
  },
  {
    name: 'whatsapp_send',
    description:
      'Send a WhatsApp message. Confirm the resolved contact name and exact text with the user before calling this — a sent message goes to a real person and cannot be recalled. Takes a chat id from whatsapp_find_chat, never a display name.',
    inputSchema: {
      type: 'object',
      properties: { account, chatId, text: { type: 'string' } },
      required: ['chatId', 'text'],
    },
    run: a => ['send', a.chatId, a.text],
  },
]

const sh = args =>
  new Promise(resolve => {
    // execFile, not a shell: message text goes across as one argv entry, so
    // quotes, newlines and $ in a message can never be reinterpreted.
    execFile('ssh', [SSH, WA, ...args], { timeout: 60_000, maxBuffer: 8 << 20 }, (err, out, e) =>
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
    const flags = args.account && args.account !== 'jw-business' ? ['-a', args.account] : []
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

/**
 * Append-only archive of every message the bot sees, so WhatsApp history is
 * queryable with plain SQL on the server.
 *
 * Off unless ARCHIVE_DB is set, which keeps it to the accounts that opted in —
 * the kd-* bots run the same image and their messages are not ours to store.
 *
 * node:sqlite is built into Node 22, so this costs no dependency.
 */

import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { createRequire } from 'node:module'
import type { Message } from './types.js'

// vite-node's builtin list predates node:sqlite, so a plain import fails to
// resolve. require() reaches the real builtin; the type import above is erased
// before vite ever sees it.
const DatabaseSync: typeof DatabaseSyncType =
  createRequire(import.meta.url)('node:sqlite').DatabaseSync

export type ArchiveRow = {
  account: string
  msg_id: string
  chat_id: string | null
  sender_id: string | null
  from_me: number
  ts: number | null
  type: string | null
  body: string | null
  transcript: string | null
}

export type Archive = {
  record: (message: Message) => void
  attachTranscript: (msgId: string, text: string) => void
  close: () => void
}

export function openArchive(path: string, account: string): Archive {
  mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)

  // WAL lets the four bots share one file without blocking each other, and
  // keeps a write from ever stalling a transcription.
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      account    TEXT NOT NULL,
      msg_id     TEXT NOT NULL,
      chat_id    TEXT,
      sender_id  TEXT,
      from_me    INTEGER NOT NULL DEFAULT 0,
      ts         INTEGER,
      type       TEXT,
      body       TEXT,
      transcript TEXT,
      PRIMARY KEY (account, msg_id)
    )
  `)
  db.exec('CREATE INDEX IF NOT EXISTS messages_ts ON messages (ts)')
  db.exec('CREATE INDEX IF NOT EXISTS messages_chat ON messages (chat_id, ts)')
  // Names for the opaque JIDs, filled by the nchat import. Capture time never
  // writes here: resolving a contact means a round-trip into the WhatsApp Web
  // bundle, and getChat() already proved it throws on @lid-addressed chats.
  db.exec(`
    CREATE TABLE IF NOT EXISTS contacts (
      id    TEXT PRIMARY KEY,
      name  TEXT,
      phone TEXT
    )
  `)

  // ponytail: LIKE scans the body column, which is instant at this size
  // (176k rows answers in well under a second). Add FTS5 when it stops being.
  const insert = db.prepare(`
    INSERT INTO messages (account, msg_id, chat_id, sender_id, from_me, ts, type, body)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (account, msg_id) DO NOTHING
  `)
  const setTranscript = db.prepare(
    'UPDATE messages SET transcript = ? WHERE account = ? AND msg_id = ?',
  )

  return {
    record(message) {
      const msgId = (message.id as any)?._serialized
      if (typeof msgId !== 'string' || msgId === '') return

      insert.run(
        account,
        msgId,
        (message.fromMe ? (message as any).to : message.from) ?? null,
        (message as any).author ?? message.from ?? null,
        message.fromMe ? 1 : 0,
        message.timestamp ?? null,
        (message as any).type ?? null,
        message.body || null,
      )
    },

    attachTranscript(msgId, text) {
      setTranscript.run(text, account, msgId)
    },

    close() {
      db.close()
    },
  }
}

/**
 * A failed archive write must never cost a transcription, so every call is
 * wrapped and the archive disables itself after the first failure rather than
 * logging once a second forever.
 */
export function safeArchive(archive: Archive | null): Archive | null {
  if (!archive) return null
  let broken = false

  const guard =
    <A extends unknown[]>(name: string, fn: (...args: A) => void) =>
    (...args: A) => {
      if (broken) return
      try {
        fn(...args)
      } catch (error) {
        broken = true
        console.error(`[Archive] ${name} failed, archiving disabled:`, (error as Error).message)
      }
    }

  return {
    record: guard('record', archive.record),
    attachTranscript: guard('attachTranscript', archive.attachTranscript),
    close: archive.close,
  }
}

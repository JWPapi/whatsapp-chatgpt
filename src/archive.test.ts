import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite'
import { createRequire } from 'node:module'
import { openArchive, safeArchive } from './archive.js'
import type { Message } from './types.js'

const DatabaseSync: typeof DatabaseSyncType =
  createRequire(import.meta.url)('node:sqlite').DatabaseSync

const message = (over: Record<string, unknown> = {}) =>
  ({
    id: { _serialized: 'true_49123@c.us_ABC' },
    from: 'me@c.us',
    to: '49123@c.us',
    fromMe: true,
    timestamp: 1_700_000_000,
    type: 'chat',
    body: 'the invoice is paid',
    ...over,
  }) as unknown as Message

test('archives messages, dedupes replays, and attaches transcripts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wa-archive-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'nested', 'messages.db')

  const archive = openArchive(path, 'jw-private')
  archive.record(message())
  // WhatsApp replays history on reconnect; the same message must not pile up.
  archive.record(message())
  archive.record(
    message({
      id: { _serialized: 'false_49999@c.us_XYZ' },
      from: '49999@c.us',
      fromMe: false,
      body: '',
      type: 'ptt',
    }),
  )
  archive.attachTranscript('false_49999@c.us_XYZ', 'spoken words')
  archive.close()

  const db = new DatabaseSync(path)
  const rows = db.prepare('SELECT * FROM messages ORDER BY msg_id').all() as any[]
  assert.equal(rows.length, 2, 'replayed message inserted twice')

  const voice = rows.find(r => r.msg_id === 'false_49999@c.us_XYZ')
  assert.equal(voice.from_me, 0)
  assert.equal(voice.chat_id, '49999@c.us')
  assert.equal(voice.body, null, 'empty body should store as NULL, not ""')
  assert.equal(voice.transcript, 'spoken words', 'voice notes must be searchable')

  const sent = rows.find(r => r.msg_id === 'true_49123@c.us_ABC')
  assert.equal(sent.from_me, 1)
  assert.equal(sent.chat_id, '49123@c.us', 'outgoing chat is `to`, not `from`')

  // The point of the whole exercise: find a message by what was said in it.
  const hit = db
    .prepare("SELECT msg_id FROM messages WHERE body LIKE '%invoice%' COLLATE NOCASE")
    .all() as any[]
  assert.deepEqual(
    hit.map(r => r.msg_id),
    ['true_49123@c.us_ABC'],
  )
  db.close()
})

test('a broken archive never throws into the transcription path', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wa-archive-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const errors: string[] = []
  const original = console.error
  console.error = (...args: unknown[]) => errors.push(args.join(' '))
  t.after(() => {
    console.error = original
  })

  const archive = safeArchive({
    record: () => {
      throw new Error('disk full')
    },
    attachTranscript: () => {
      throw new Error('disk full')
    },
    close: () => {},
  })!

  assert.doesNotThrow(() => archive.record(message()))
  assert.doesNotThrow(() => archive.record(message()))
  assert.equal(errors.length, 1, 'should disable itself, not log once per message')
})

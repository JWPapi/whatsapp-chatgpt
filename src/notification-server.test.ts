import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNotificationServer } from './notification-server.js'

const token = 'test-notification-token-'.repeat(3)
const notification = { route: 'outreach', eventId: 'reply-1', text: 'A test lead' }

test('authenticated, scoped, persistent and duplicate-safe notification delivery', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wa-notifications-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const sent: string[] = []
  let ready = true
  let fail = false
  const start = async () => {
    const server = createNotificationServer({
      client: {
        getChats: async () => [{ isGroup: true, name: 'Team', id: { _serialized: '123@g.us' } }],
        sendMessage: async id => {
          sent.push(id)
          if (fail) throw new Error('Connection lost')
          return { id: 'message-1' }
        },
      },
      ready: () => ready,
      token,
      routes: { outreach: ['123@g.us', '123@g.us'], 'first-lead': [] },
      journalDirectory: directory,
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as { port: number }
    const url = `http://127.0.0.1:${address.port}`
    const post = (body: unknown, authorization = `Bearer ${token}`) =>
      fetch(`${url}/notifications`, {
        method: 'POST',
        headers: { authorization, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    const close = () =>
      new Promise<void>(resolve => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    t.after(close)
    return { post, close, url }
  }
  const api = await start()
  assert.equal((await api.post(notification, 'Bearer wrong')).status, 401)
  assert.equal((await api.post({ ...notification, chatId: '999@g.us' })).status, 400)
  assert.equal((await api.post({ ...notification, route: 'first-lead' })).status, 503)
  ready = false
  assert.equal((await api.post(notification)).status, 503)
  assert.equal(sent.length, 0)
  ready = true
  const results = await Promise.all([api.post(notification), api.post(notification)])
  assert.deepEqual(
    results.map(response => response.status),
    [200, 200],
  )
  assert.deepEqual(sent, ['123@g.us'])
  await api.close()
  const restarted = await start()
  assert.equal((await restarted.post(notification)).status, 200)
  assert.equal(sent.length, 1)
  assert.equal((await restarted.post({ ...notification, text: 'Changed content' })).status, 409)
  assert.equal(
    (await restarted.post({ ...notification, route: 'first-lead-reply', phone: '+447700900123' }))
      .status,
    200,
  )
  assert.equal(sent.at(-1), '447700900123@c.us')
  assert.equal(
    (await restarted.post({ ...notification, route: 'first-lead-reply', phone: '123@g.us' }))
      .status,
    400,
  )
  fail = true
  const uncertain = { ...notification, eventId: 'uncertain' }
  assert.equal((await restarted.post(uncertain)).status, 409)
  const count = sent.length
  assert.equal((await restarted.post(uncertain)).status, 409)
  assert.equal(sent.length, count)
})

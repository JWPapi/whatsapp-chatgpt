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
        searchMessages: async () => [],
        listChats: async () => [],
        chatMessages: async () => [],
        react: async () => false,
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

test('search is authenticated, validated, and refuses a disconnected session', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wa-notifications-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const calls: Array<{ query: string; options: unknown }> = []
  let ready = true

  const server = createNotificationServer({
    client: {
      getChats: async () => [],
      listChats: async () => [],
      chatMessages: async () => [],
      react: async () => false,
      sendMessage: async () => ({ id: 'x' }),
      searchMessages: async (query, options) => {
        calls.push({ query, options })
        return [
          {
            id: 'false_49@c.us_A',
            ts: 1789000000,
            chat: 'Rene',
            chatId: '49@c.us',
            from: '49@c.us',
            fromMe: false,
            type: 'chat',
            body: 'the invoice is paid',
          },
        ]
      },
    },
    ready: () => ready,
    token,
    routes: { outreach: [], 'first-lead': [] },
    journalDirectory: directory,
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(() => resolve(undefined))))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const auth = { authorization: `Bearer ${token}` }

  assert.equal((await fetch(`${base}/search?q=invoice`)).status, 401, 'must require the token')

  const ok = await fetch(`${base}/search?q=invoice&limit=5&chat=49@c.us`, { headers: auth })
  assert.equal(ok.status, 200)
  assert.deepEqual((await ok.json()) as unknown, [
    {
      id: 'false_49@c.us_A',
      ts: 1789000000,
      chat: 'Rene',
      chatId: '49@c.us',
      from: '49@c.us',
      fromMe: false,
      type: 'chat',
      body: 'the invoice is paid',
    },
  ])
  assert.deepEqual(calls, [{ query: 'invoice', options: { limit: 5, chatId: '49@c.us' } }])

  // An absent limit must not reach the page as undefined — Store.Msg.search
  // returns nothing at all when the count argument is missing.
  await fetch(`${base}/search?q=invoice`, { headers: auth })
  assert.deepEqual(calls[1].options, { limit: 20, chatId: undefined })

  assert.equal((await fetch(`${base}/search?q=`, { headers: auth })).status, 400, 'empty query')
  assert.equal(
    (await fetch(`${base}/search?q=hi&limit=9999`, { headers: auth })).status,
    400,
    'limit must be capped so one call cannot serialize the whole history',
  )

  ready = false
  assert.equal((await fetch(`${base}/search?q=invoice`, { headers: auth })).status, 503)
})

test('send requires a resolved chat id and refuses a display name', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wa-notifications-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const sent: Array<[string, string, object?]> = []
  const reacted: Array<[string, string]> = []

  const server = createNotificationServer({
    client: {
      getChats: async () => [],
      listChats: async ({ unread }) =>
        [
          { id: '49111@c.us', name: 'Kambiz', isGroup: false, unread: 2, ts: 1, lastFromMe: false, last: 'hi' },
          { id: '49222@c.us', name: 'Tracy', isGroup: false, unread: 0, ts: 0, lastFromMe: true, last: 'ok' },
        ].filter(c => (unread ? c.unread > 0 : true)),
      searchMessages: async () => [],
      chatMessages: async ({ chatId }) => (chatId === '49111@c.us' ? [] : null),
      react: async (id, emoji) => {
        reacted.push([id, emoji])
        return !id.includes('GONE')
      },
      sendMessage: async (id, text, { sendSeen: _, ...options }) => {
        sent.push(Object.keys(options).length ? [id, text, options] : [id, text])
        return { id: 'message-1' }
      },
    },
    ready: () => true,
    token,
    routes: { outreach: [], 'first-lead': [] },
    journalDirectory: directory,
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(() => resolve(undefined))))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
  const post = (body: unknown) =>
    fetch(`${base}/send`, { method: 'POST', headers: auth, body: JSON.stringify(body) })

  assert.equal(
    (await post({ chatId: 'Kambiz', text: 'hello' })).status,
    400,
    'a display name must never be accepted as a destination',
  )
  assert.equal((await post({ chatId: '49111@c.us', text: '' })).status, 400, 'empty text')
  assert.deepEqual(sent, [], 'nothing may be sent on a rejected request')

  assert.equal((await post({ chatId: '49111@c.us', text: 'hello' })).status, 200)
  assert.deepEqual(sent, [['49111@c.us', 'hello']])

  const group = '120363@g.us'
  const quoted = `false_${group}_3EB0AA_27105@lid`
  assert.equal(
    (await post({ chatId: group, text: 'done', mentions: ['27105@lid'] })).status,
    400,
    'a mention without its @id in the text would not show as a tag',
  )
  assert.equal(
    (await post({ chatId: '49111@c.us', text: 'done', replyTo: quoted })).status,
    400,
    'a reply must quote a message of the same chat',
  )
  const tagged = await post({ chatId: group, text: '@27105 done', replyTo: quoted, mentions: ['27105@lid'] })
  assert.equal(tagged.status, 200)
  assert.deepEqual(sent[1], [
    group,
    '@27105 done',
    { quotedMessageId: quoted, ignoreQuoteErrors: false, mentions: ['27105@lid'] },
  ])

  const react = (body: unknown) =>
    fetch(`${base}/react`, { method: 'POST', headers: auth, body: JSON.stringify(body) })
  assert.equal((await react({ messageId: quoted, emoji: 'lol' })).status, 400, 'text is not a reaction')
  assert.equal((await react({ messageId: quoted, emoji: '😂' })).status, 200)
  assert.equal((await react({ messageId: `false_${group}_GONE_27105@lid`, emoji: '😂' })).status, 404)
  assert.deepEqual(reacted[0], [quoted, '😂'])

  assert.equal(
    (await fetch(`${base}/send`, { method: 'POST', body: '{}' })).status,
    401,
    'send must require the token',
  )

  const unread = await fetch(`${base}/chats?unread=true`, { headers: auth })
  assert.deepEqual(
    ((await unread.json()) as Array<{ name: string }>).map(c => c.name),
    ['Kambiz'],
  )
})

test('messages 404s an unknown chat rather than returning an empty thread', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wa-notifications-'))
  t.after(() => rm(directory, { recursive: true, force: true }))

  const server = createNotificationServer({
    client: {
      getChats: async () => [],
      listChats: async () => [],
      searchMessages: async () => [],
      react: async () => false,
      // null means "no such chat"; [] means "a real chat with nothing in it".
      chatMessages: async ({ chatId }) => (chatId === '49111@c.us' ? [] : null),
      sendMessage: async () => ({ id: 'x' }),
    },
    ready: () => true,
    token,
    routes: { outreach: [], 'first-lead': [] },
    journalDirectory: directory,
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(() => resolve(undefined))))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const auth = { authorization: `Bearer ${token}` }

  assert.equal((await fetch(`${base}/messages?chat=49111@c.us`, { headers: auth })).status, 200)
  assert.equal((await fetch(`${base}/messages?chat=nope@c.us`, { headers: auth })).status, 404)
  assert.equal((await fetch(`${base}/messages?chat=49111@c.us`)).status, 401)
})

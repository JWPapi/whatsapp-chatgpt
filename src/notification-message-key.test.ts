import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { restoreNotificationMessageKey } from './notification-message-key.js'

test('restores renamed IDs for existing and newly constructed outgoing message keys', () => {
  class MsgKey {
    $1 = 'serialized-id'
  }
  const existing = new MsgKey()
  const context = { Store: { MsgKey, Msg: { getModelsArray: () => [{ id: existing }] } } }
  runInNewContext(`(${restoreNotificationMessageKey.toString()})()`, context)
  assert.equal((existing as unknown as { _serialized: string })._serialized, 'serialized-id')
  assert.equal((new MsgKey() as unknown as { _serialized: string })._serialized, 'serialized-id')
  const descriptor = Object.getOwnPropertyDescriptor(MsgKey.prototype, '_serialized')
  runInNewContext(`(${restoreNotificationMessageKey.toString()})()`, context)
  assert.equal(
    Object.getOwnPropertyDescriptor(MsgKey.prototype, '_serialized')?.get,
    descriptor?.get,
  )
})

test('leaves a working upstream serialized ID untouched', () => {
  class MsgKey {
    $1 = 'renamed'
    _serialized = 'upstream'
  }
  const existing = new MsgKey()
  runInNewContext(`(${restoreNotificationMessageKey.toString()})()`, {
    Store: { MsgKey, Msg: { getModelsArray: () => [{ id: existing }] } },
  })
  assert.equal(existing._serialized, 'upstream')
  assert.equal(Object.getOwnPropertyDescriptor(MsgKey.prototype, '_serialized'), undefined)
})

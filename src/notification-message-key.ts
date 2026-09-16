/** Runs inside the linked WhatsApp browser; restores the renamed ID field used by whatsapp-web.js. */
export function restoreNotificationMessageKey() {
  type Key = { _serialized?: string; $1?: string }
  const store = (
    globalThis as unknown as {
      Store: { MsgKey: { prototype: Key }; Msg: { getModelsArray(): Array<{ id?: Key }> } }
    }
  ).Store
  const sample = store.Msg.getModelsArray().find(message => typeof message.id?.$1 === 'string')?.id
  if (!sample || '_serialized' in sample) return
  // The installed library sends successfully, then reads newMsgKey._serialized to
  // retrieve its acknowledgement. WhatsApp renamed that field to $1. Restoring
  // the alias avoids reporting delivered messages as failures (and false retries).
  Object.defineProperty(store.MsgKey.prototype, '_serialized', {
    configurable: true,
    get(this: Key) {
      return this.$1
    },
    set(this: Key, value: string) {
      Object.defineProperty(this, '_serialized', {
        value,
        writable: true,
        configurable: true,
        enumerable: true,
      })
    },
  })
}

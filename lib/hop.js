const c = require('compact-encoding')
const b4a = require('b4a')
const Hypercore = require('hypercore')

const WRITERS = 1
const LISTING = 2

module.exports = class Hop {
  constructor(store, publicKey, { join = null, update = null, block = null } = {}) {
    this.store = store
    this.boot = Hypercore.key({ version: 1, signers: [{ publicKey }] })
    this.writers = []
    this.reason = 'absent'
    this.unreachable = false

    this._join = join
    this._update = update || ((core) => core.update({ wait: true }))
    this._block = block
    this._seen = new Set()
    this._clock = c.array({
      preencode() {},
      encode() {},
      decode(state) {
        return { key: c.fixed32.decode(state), length: c.uint.decode(state) }
      }
    })

    this._queue(this.boot)
  }

  _queue(key) {
    const hex = b4a.toString(key, 'hex')
    if (this._seen.has(hex)) return
    this._seen.add(hex)
    this.writers.push(key)
  }

  _reader(buffer) {
    return { start: 0, end: buffer.byteLength, buffer }
  }

  _op(block) {
    const state = this._reader(block)
    if (c.uint.decode(state) !== 2) return null
    this._clock.decode(state)
    c.uint.decode(state)
    const value = c.optionalBuffer.decode(state)
    if (!value) return null

    let bytes = value
    try {
      bytes = c.buffer.decode(this._reader(value)) || value
    } catch {
      bytes = value
    }

    const op = this._reader(bytes)
    const kind = c.uint.decode(op)
    if (kind !== WRITERS && kind !== LISTING) return null
    return { kind, state: this._reader(c.buffer.decode(op)) }
  }

  _writers(state) {
    return c.array(c.fixed32).decode(state)
  }

  _listing(state) {
    c.string.decode(state)
    const name = c.string.decode(state)
    const key = c.fixed32.decode(state)
    const flags = c.uint.decode(state)
    return { name, key, revoked: (flags & 1) !== 0, publisher: (flags & 2) !== 0 }
  }

  // A name that was never published, a name taken down and a publisher nobody
  // is serving are three different answers. They were all `null`, so `reason`
  // says which: absent, revoked, or unreachable.
  async to(name) {
    let found = null
    this.reason = 'absent'

    for (let i = 0; i < this.writers.length; i++) {
      const row = await this._walk(this.writers[i], name)
      if (row === null) continue
      if (row.revoked) {
        this.reason = 'revoked'
        return null
      }
      if (found === null) found = row
    }

    if (found !== null) this.reason = 'found'
    else if (this.unreachable) this.reason = 'unreachable'

    return found
  }

  async _walk(key, name) {
    const core = this.store.get({ key })

    try {
      await core.ready()
      const peers = core.findingPeers()
      const joined = this._join ? this._join(key) : null
      if (joined) joined.then(peers, peers)
      else peers()

      let read = true
      await this._update(core).catch(() => {
        read = false
      })
      if (!read && core.length === 0) this.unreachable = true

      for (let i = core.length - 1; i >= 0; i--) {
        const block = this._block
          ? await this._block(core, i).catch(() => null)
          : await core.get(i).catch(() => null)
        if (!block) continue

        const op = this._op(block)
        if (op === null) continue

        if (op.kind === WRITERS) {
          for (const core of this._writers(op.state)) this._queue(core)
          continue
        }

        const row = this._listing(op.state)
        if (row.name === name) return row
      }

      return null
    } finally {
      await core.close().catch(() => {})
    }
  }
}

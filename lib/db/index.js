const { homedir } = require('os')
const { join } = require('path')
const Corestore = require('corestore')
const BlindPeering = require('blind-peering')
const Hyperswarm = require('hyperswarm')
const Wakeup = require('protomux-wakeup')
const ReadyResource = require('ready-resource')
const HyperDB = require('hyperdb')
const Id = require('hypercore-id-encoding')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const def = require('./schema/hyperdb/index')
const { Remote, GitPearLink } = require('gip-remote')
const HyperDHT = require('hyperdht')
const Hop = require('../hop')

const MAX_HOPS = 4

class GipLocalDB extends ReadyResource {
  _swarm = null
  _store = null
  _wakeup = null
  _identity = null
  _db = null
  _remotes = new Map()
  _opening = new Map() // hex(key) → in-flight openRemote
  _joined = new Map() // hex(key) → { core, discovery }
  _seedReadOnly = true // cached from config at open
  _blind = null
  _externalSwarm = null
  _keyPair = null

  constructor(opts = {}) {
    super()

    this._dir = opts.dir || join(homedir(), '.gip')

    this._serves = opts.serve !== false && !opts.readonly

    this._store = opts.store || new Corestore(this._dir, { readOnly: !!opts.readonly })
    this._externalSwarm = opts.swarm || null
    this._server = null
    this._bootstrap = opts.bootstrap
    this._timeout = opts.timeout ?? 20_000
    this._redirects = opts.redirects !== false
  }

  get remotes() {
    return this._remotes
  }

  getRemote(repo) {
    return this._remotes.get(repo)
  }

  // Defaults live here because every writer spreads this result.
  async getConfig() {
    const record = await this._db.get('@gip/config', {})
    if (!record) return { blindPeers: [], seedReadOnly: true }
    return record
  }

  async setConfig(config) {
    await this._db.insert('@gip/config', config)
    await this._db.flush()
  }

  async getBlindPeers() {
    const config = await this.getConfig()
    return (config.blindPeers || []).map((buf) => Id.normalize(buf))
  }

  async addBlindPeer(peerKey) {
    const buf = Id.decode(peerKey)
    const config = await this.getConfig()
    const peers = config.blindPeers || []

    if (peers.some((p) => b4a.equals(p, buf))) return

    peers.push(buf)
    await this.setConfig({ ...config, blindPeers: peers })
  }

  async removeBlindPeer(peerKey) {
    const buf = Id.decode(peerKey)
    const config = await this.getConfig()
    const peers = config.blindPeers || []
    const idx = peers.findIndex((p) => b4a.equals(p, buf))
    if (idx === -1) return false

    peers.splice(idx, 1)
    await this.setConfig({ ...config, blindPeers: peers })
    return true
  }

  namespace(name) {
    return this._store.namespace(name)
  }

  async getSeedReadOnly() {
    const config = await this.getConfig()
    return config.seedReadOnly
  }

  async setSeedReadOnly(enabled) {
    const value = !!enabled
    const config = await this.getConfig()
    await this.setConfig({ ...config, seedReadOnly: value })
    this._seedReadOnly = value

    // refresh() mutates the session in place; swarm.join would add a second, still-announcing one.
    if (this._swarm) {
      for (const opening of this._joined.values()) {
        const { core, discovery } = await opening
        if (core.writable || !discovery) continue
        discovery.refresh({ server: value, client: true }).catch(() => {})
        if (value) discovery.flushed().catch(() => {})
      }
    }
  }

  async _joinCore(key, opts = {}) {
    const hex = b4a.toString(key, 'hex')
    let opening = this._joined.get(hex)

    if (!opening) {
      opening = this._openCore(key)
      this._joined.set(hex, opening)
    }

    const entry = await opening
    const { core } = entry

    const server = opts.server ?? (core.writable || this._seedReadOnly)
    const client = opts.client ?? !core.writable

    if (!server && !client) return entry

    if (!entry.discovery) {
      entry.discovery = this._swarm.join(core.discoveryKey, { server, client })

      if (this._blind) {
        this._blind.resume()
        this._blind.addCoreBackground(core, { announce: true, mirrors: 2 })
      }
    } else if (server !== entry.discovery.isServer || client !== entry.discovery.isClient) {
      // Only when the flags widen — refresh is a DHT round-trip and hot routes call this per repo.
      entry.discovery.refresh({ server, client }).catch(() => {})
    }

    return entry
  }

  async _openCore(key) {
    const core = this._store.get({ key })
    await core.ready()
    return { core, discovery: null }
  }

  _parseLink(link) {
    const parsed =
      typeof link === 'string' && link.startsWith('git+pear:') ? GitPearLink.parse(link) : link

    if (parsed && parsed.drive) {
      return {
        key: parsed.drive.key,
        name: parsed.pathname?.split('/').slice(1)[0],
        fork: parsed.drive.fork,
        length: parsed.drive.length
      }
    }
    return { key: parsed.key, name: parsed.name, fork: parsed.fork, length: parsed.length }
  }

  async _createRemote(link, store = this._store.session()) {
    const remote = new Remote(store, link, { blind: this._blind })
    await remote.ready()
    const { discovery } = await this._joinCore(remote.core.key)
    if (remote.core.writable) await discovery.flushed()
    return remote
  }

  async *getRemotes(query, options = {}) {
    const knownRepos = await this._db.find('@gip/repos', query, options)

    for await (const repo of knownRepos) {
      const remote = await this._createRemote({ name: repo.name, key: repo.key })
      yield remote
    }
  }

  async openRemotes() {
    const knownRepos = await this._db.find('@gip/repos')

    const remotes = []
    for await (const repo of knownRepos) {
      remotes.push(
        this._createRemote({ name: repo.name, key: repo.key }).then((r) => {
          this._remotes.set(repo.name, r)
        })
      )
    }

    await Promise.all(remotes)
    return this._remotes
  }

  // Own namespace per repo: corestore derives keys from (primaryKey, namespace, name), so a
  // reused name never resurrects a deleted repo's key.
  async createRemote(name) {
    const remote = await this._createRemote(name, this._store.namespace(crypto.randomBytes(32)))

    await this._db.insert('@gip/repos', {
      name,
      key: remote.key
    })

    await this._db.flush()

    this._remotes.set(name, remote)

    return remote
  }

  async addRemote(link, opts = {}) {
    const { name } = this._parseLink(link)
    const existing = await this._db.get('@gip/repos', { name })
    const remote = await this.openRemote(link, opts)
    return { name, key: remote.key, remote, isNew: !existing }
  }

  async openRemote(link, opts = {}) {
    const { key, name, length } = this._parseLink(link)

    if (typeof length === 'number' && length >= 0) return this._openRemote(link, opts)

    const hex = b4a.toString(key, 'hex')
    const open = this._remotes.get(name)

    if (open && !open.pinned && b4a.equals(open.key, key)) {
      if (opts.announce !== false) await this._joinCore(key)
      return open
    }

    const opening = this._opening.get(hex) || this._openRemote(link, opts)
    this._opening.set(hex, opening)

    try {
      return await opening
    } finally {
      if (this._opening.get(hex) === opening) this._opening.delete(hex)
    }
  }

  // announce: false is for a process too short-lived to seed. It never announces, and a
  // writable core, which needs no peers, stays off the swarm.
  async _openRemote(
    link,
    { blind, blindPeerKeys, announce = true, hops = 0, chain = null, publisher = false } = {}
  ) {
    if (!blind) {
      if (blindPeerKeys?.length) this._addBlindPeerKeys(blindPeerKeys)
      blind = this._blind
    }
    const { key, name, fork, length } = this._parseLink(link)
    const join = announce ? {} : { server: false }
    const pinned = typeof length === 'number' && length >= 0

    // Sync-only session — _joinCore and the Remote each keep their own.
    const core = this._store.get({ key })
    let remote = null
    let redirect = null
    try {
      await core.ready()

      if (core.writable) {
        if (announce) await this._joinCore(key)
      } else {
        // A guard, not a barrier: update() returns as soon as any peer can upgrade us.
        const found = core.findingPeers()
        const joined = this._joinCore(key, join)
        joined.then(() => this._swarm.flush()).then(found, found)

        if (pinned === false || core.length < length) {
          redirect = await this._orRedirected(core, key, name, publisher)
        }

        // Both halves matter: _download is the stall-aware version, and a pinned remote is a
        // fixed checkout that does not want the rest of the log pulled down behind it.
        if (pinned === false && core.length > 0) {
          await this._download(core, (await joined).discovery)
        }
      }

      if (redirect === null) {
        // Session, not the store: a Remote closes whatever store it was given.
        remote = new Remote(this._store.session(), { name, key, fork, length }, { blind })

        try {
          await remote.ready()
        } catch (err) {
          await remote.close()
          remote = null
          throw err
        }
      }
    } finally {
      await core.close()
    }

    if (redirect !== null) {
      const seen = chain || new Set([b4a.toString(key, 'hex')])
      const next = b4a.toString(redirect.key, 'hex')

      if (seen.has(next)) {
        throw Object.assign(
          new Error(`The redirect for ${name} loops at ${Id.encode(redirect.key)}`),
          { code: 'REDIRECT_CYCLE' }
        )
      }

      if (hops >= MAX_HOPS) {
        throw Object.assign(
          new Error(`The redirect for ${name} passed ${MAX_HOPS} hops without resolving`),
          { code: 'REDIRECT_TOO_DEEP' }
        )
      }

      seen.add(next)

      return this.openRemote(
        { key: redirect.key, name, fork, length },
        {
          blind,
          blindPeerKeys,
          announce,
          hops: hops + 1,
          chain: seen,
          publisher: redirect.publisher === true
        }
      )
    }

    const existing = await this._db.get('@gip/repos', { name })
    if (!existing) {
      await this._db.insert('@gip/repos', { name, key })
      await this._db.flush()
    }

    this._remotes.set(name, remote)
    return remote
  }

  // `publisher` is a listing that named another publisher rather than a repo,
  // so this key is an entity and its core has a log of its own. Without that
  // the length check below reads it as a repo and hands the entity's own core
  // back as the repository.
  async _orRedirected(core, key, name, publisher = false) {
    if (this._redirects === false || (core.length > 0 && !publisher)) {
      await this._updated(core)
      return null
    }

    if (publisher) {
      const walk = new Hop(this._store, key, {
        join: (found) => this._joinCore(found, { server: false }).then(() => this._swarm.flush()),
        update: (core) => this._updated(core),
        block: (core, i) => core.get(i, { wait: true, timeout: this._timeout })
      })
      const to = await walk.to(name).catch(() => null)
      if (to === null && walk.reason === 'revoked') {
        throw Object.assign(new Error(`${name} was published here and then taken down`), {
          code: 'REPO_DELISTED'
        })
      }
      return to
    }

    const hop = new Hop(this._store, key, {
      join: (found) => this._joinCore(found, { server: false }).then(() => this._swarm.flush()),
      update: (core) => this._updated(core),
      block: (core, i) => core.get(i, { wait: true, timeout: this._timeout })
    })

    const redirect = hop.to(name).catch(() => null)

    const upgraded = this._updated(core)

    const found = await Promise.race([
      redirect.then((to) => (to ? { to } : upgraded.then(() => ({ to: null })))),
      upgraded.then(() => (core.length > 0 ? { to: null } : redirect.then((to) => ({ to }))))
    ])

    // Nothing came back and the link itself is still empty, so the walk is the
    // only thing that knows anything. A name taken down says so rather than
    // reading as an empty repository.
    if (found.to === null && core.length === 0 && hop.reason === 'revoked') {
      throw Object.assign(new Error(`${name} was published here and then taken down`), {
        code: 'REPO_DELISTED'
      })
    }

    return found.to
  }

  async _updated(core) {
    const updating = core.update({ wait: true })
    updating.catch(() => {})

    let timer = null
    let onpeer = null

    const alone = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`No peers for ${this._timeout}ms, nothing to read the repository from`))
      }, this._timeout)

      onpeer = () => clearTimeout(timer)
      core.once('peer-add', onpeer)
    })

    try {
      await Promise.race([updating, alone])
    } finally {
      clearTimeout(timer)
      core.removeListener('peer-add', onpeer)
    }
  }

  // Hyperswarm looks a topic up every ten minutes, so a seeder that leaves mid-download is
  // only replaced if we look again ourselves. With no peer for `_timeout` ms it fails.
  async _download(core, discovery) {
    const download = core.download({ start: 0, end: core.length })
    let timer = null
    let looking = false
    let alone = Date.now()

    const stalled = new Promise((resolve, reject) => {
      timer = setInterval(() => {
        if (core.peers.length > 0) {
          alone = Date.now()
          return
        }

        if (Date.now() - alone > this._timeout) {
          const missing = core.length - core.contiguousLength
          return reject(
            new Error(
              `No peers for ${this._timeout}ms, ${missing} of ${core.length} blocks missing`
            )
          )
        }

        if (looking) return
        looking = true
        discovery
          .refresh()
          .catch(() => {})
          .finally(() => (looking = false))
      }, 500)
    })

    const done = download.done()
    // Once stalled has won, destroying the download rejects it with nobody left to hear.
    done.catch(() => {})

    try {
      await Promise.race([done, stalled])
    } finally {
      clearInterval(timer)
      download.destroy()
    }
  }

  _addBlindPeerKeys(keys) {
    if (!this._blind) {
      this._wakeup = this._wakeup || new Wakeup()
      this._blind = new BlindPeering(this._swarm.dht, this._store, {
        wakeup: this._wakeup,
        keys
      })
      return
    }

    const current = this._blind.keys
    const extra = keys.filter((k) => !current.some((c) => b4a.equals(c, k)))
    if (extra.length) this._blind.setKeys([...current, ...extra])
  }

  async getRepoNames() {
    const names = []
    const repos = this._db.find('@gip/repos')
    for await (const repo of repos) names.push(repo.name)
    return names
  }

  async getCore(name, opts = {}) {
    const repo = await this._db.get('@gip/repos', { name })
    if (!repo) return null
    const { core, discovery } = await this._joinCore(repo.key, opts)
    if (opts.server) await discovery.flushed()
    return { name, key: repo.key, core }
  }

  async getRepo(name) {
    const repo = await this._db.get('@gip/repos', { name })
    if (!repo) return null

    const remote = await this._createRemote({ name: repo.name, key: repo.key })
    this._remotes.set(name, remote)
    return remote
  }

  // The record is the only durable state — drop it first, then tear down best-effort.
  async deleteRemote(name) {
    const repo = await this._db.get('@gip/repos', { name })
    if (!repo) return false

    await this._db.delete('@gip/repos', { name })
    await this._db.flush()

    try {
      const remote = this._remotes.get(name)
      if (remote) {
        this._remotes.delete(name)
        await remote.close()
      }

      // Otherwise we keep announcing, and blind-peering keeps feeding, a deleted repo.
      const hex = b4a.toString(repo.key, 'hex')
      const opening = this._joined.get(hex)
      if (opening) {
        this._joined.delete(hex)
        const { core, discovery } = await opening
        if (discovery) await discovery.destroy()
        await core.close()
      }

      await this._clearCore(repo.key)
    } catch {
      // The row is gone, so the delete succeeded as far as the caller is concerned.
    }

    return true
  }

  // clear(), never truncate: truncate is an append, forking a key that peers already mirror.
  async _clearCore(key) {
    const core = this._store.get({ key })
    try {
      await core.ready()
      if (core.length > 0) await core.clear(0, core.length)
    } finally {
      await core.close()
    }
  }

  get swarm() {
    return this._swarm
  }

  get blind() {
    return this._blind
  }

  getPublicKey() {
    return this._keyPair.publicKey
  }

  async _open() {
    this._keyPair = await this._store.createKeyPair('gip')
    this._swarm =
      this._externalSwarm ||
      new Hyperswarm({
        dht: new HyperDHT({
          keyPair: this._keyPair,
          bootstrap: this._bootstrap
        })
      })

    this._db = HyperDB.bee(this._store.get({ name: 'db' }), def)
    await this._db.ready()

    // Cached so _joinCore can read it synchronously.
    const config = await this.getConfig()
    this._seedReadOnly = config.seedReadOnly

    if (!this._externalSwarm) {
      const blindPeers = config.blindPeers || []

      if (blindPeers.length > 0) {
        this._wakeup = new Wakeup()
        this._blind = new BlindPeering(this._swarm.dht, this._store, {
          wakeup: this._wakeup,
          keys: blindPeers
        })
      }
    }

    this._swarm.on('connection', (conn) => {
      // A handshake still in flight when close() lands would replicate into a closed store.
      if (this.closing) return conn.destroy()

      try {
        this._store.replicate(conn)
      } catch {
        return conn.destroy()
      }

      if (this._wakeup) this._wakeup.addStream(conn)

      this.emit('connection', conn)
    })

    if (this._serves) {
      const { HelperServer } = require('../socket.js')
      const server = new HelperServer(this, this._dir)

      try {
        await server.listen()
        this._server = server
      } catch (err) {
        this.emit('serve-error', err)
        if (this.listenerCount('serve-error') === 0) {
          console.error(`gip: not serving ${this._dir}: ${err.message}`)
        }
      }
    }
  }

  async _close() {
    if (this._server) await this._server.close().catch(() => {})
    if (this._blind) await this._blind.close()
    if (this._swarm) await this._swarm.destroy()
    if (this._db) await this._db.close()
    for (const remote of this._remotes.values()) {
      await remote.close()
    }
    await this._store.close()
  }
}

module.exports = {
  GipLocalDB
}

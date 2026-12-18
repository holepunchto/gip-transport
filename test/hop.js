const test = require('brittle')
const createTestnet = require('hyperdht/testnet')
const Hyperswarm = require('hyperswarm')
const tmp = require('test-tmp')
const Corestore = require('corestore')
const Id = require('hypercore-id-encoding')
const crypto = require('hypercore-crypto')
const c = require('compact-encoding')
const b4a = require('b4a')
const { GipLocalDB } = require('../lib/db')

const WRITERS = 1
const LISTING = 2

const OID_BLOB1 = 'aa'.repeat(20)
const OID_TREE_ROOT = 'dd'.repeat(20)
const OID_COMMIT = 'ee'.repeat(20)

function objects() {
  const out = new Map()

  const blob = b4a.from('hello world')
  out.set(OID_BLOB1, { type: 'blob', size: blob.length, data: blob })

  const tree = b4a.concat([b4a.from('100644 README.md\0'), b4a.from(OID_BLOB1, 'hex')])
  out.set(OID_TREE_ROOT, { type: 'tree', size: tree.length, data: tree })

  const commit = b4a.from(
    [
      'tree ' + OID_TREE_ROOT,
      'author Test User <test@test.com> 1700000000 +0000',
      'committer Test User <test@test.com> 1700000000 +0000',
      '',
      'initial commit'
    ].join('\n')
  )
  out.set(OID_COMMIT, { type: 'commit', size: commit.length, data: commit })

  return out
}

const envelope = {
  preencode(state, m) {
    c.uint.preencode(state, m.kind)
    c.buffer.preencode(state, m.body)
  },
  encode(state, m) {
    c.uint.encode(state, m.kind)
    c.buffer.encode(state, m.body)
  }
}

const message = {
  preencode(state, m) {
    c.uint.preencode(state, 2)
    c.uint.preencode(state, 0)
    c.uint.preencode(state, 1)
    c.optionalBuffer.preencode(state, m)
  },
  encode(state, m) {
    c.uint.encode(state, 2)
    c.uint.encode(state, 0)
    c.uint.encode(state, 1)
    c.optionalBuffer.encode(state, m)
  }
}

function op(kind, body) {
  const inner = c.encode(c.buffer, c.encode(envelope, { kind, body }))
  return c.encode(message, inner)
}

function listing(name, key, { revoked = false, publisher = false } = {}) {
  const body = c.encode(
    {
      preencode(state, m) {
        c.string.preencode(state, 'some/namespace')
        c.string.preencode(state, m.name)
        c.fixed32.preencode(state, m.key)
        c.uint.preencode(state, 0)
      },
      encode(state, m) {
        c.string.encode(state, 'some/namespace')
        c.string.encode(state, m.name)
        c.fixed32.encode(state, m.key)
        c.uint.encode(state, (m.revoked ? 1 : 0) | (m.publisher ? 2 : 0))
      }
    },
    { name, key, revoked, publisher }
  )
  return op(LISTING, body)
}

function writers(cores) {
  return op(WRITERS, c.encode(c.array(c.fixed32), cores))
}

async function createStore(t) {
  const dir = await tmp(t)
  const store = new Corestore(dir)
  t.teardown(() => store.close(), { order: 1 })
  return store
}

async function createDB(t, bootstrap, opts = {}) {
  const db = new GipLocalDB({
    swarm: new Hyperswarm({ bootstrap }),
    store: await createStore(t),
    timeout: 5000,
    ...opts
  })
  t.teardown(() => db.close())
  await db.ready()
  return db
}

async function repo(t, bootstrap, name) {
  const db = await createDB(t, bootstrap)
  const remote = await db.createRemote(name)
  await remote.push('main', OID_COMMIT, objects())
  return { db, remote, key: remote.core.key }
}

async function publisher(t, bootstrap, blocks) {
  const keyPair = crypto.keyPair()
  const store = await createStore(t)
  const swarm = new Hyperswarm({ bootstrap })
  t.teardown(() => swarm.destroy())
  swarm.on('connection', (conn) => store.replicate(conn))

  const serve = async (manifest, pair, ops) => {
    const core = store.get(pair ? { manifest, keyPair: pair } : { manifest })
    await core.ready()
    if (ops.length) await core.append(ops)
    swarm.join(core.discoveryKey, { server: true, client: false })
    return core
  }

  const manifest = { version: 1, signers: [{ publicKey: keyPair.publicKey }] }
  const made = await blocks({ serve, keyPair })
  const boot = await serve(manifest, keyPair, made.boot ?? [])
  await swarm.flush()

  return { key: keyPair.publicKey, boot, extra: made.extra ?? null }
}

test('a link whose key publishes the repo redirects to the repo', async (t) => {
  const { bootstrap } = await createTestnet(3, t.teardown)
  const published = await repo(t, bootstrap, 'thing')

  const by = await publisher(t, bootstrap, () => ({
    boot: [listing('thing', published.key)]
  }))

  const db = await createDB(t, bootstrap)
  const remote = await db.openRemote(`git+pear://${Id.encode(by.key)}/thing`)

  t.ok(
    b4a.equals(remote.core.key, published.key),
    'the repo is what got opened, not the key asked for'
  )

  const refs = await remote.getAllRefs()
  t.ok(
    refs.map((r) => r.ref).includes('refs/heads/main'),
    'and its refs read back through the redirect'
  )
})

test('a name the key never published does not redirect', async (t) => {
  const { bootstrap } = await createTestnet(3, t.teardown)
  const published = await repo(t, bootstrap, 'thing')

  const by = await publisher(t, bootstrap, () => ({
    boot: [listing('thing', published.key)]
  }))

  const db = await createDB(t, bootstrap)
  const remote = await db.openRemote(`git+pear://${Id.encode(by.key)}/other`).then(
    (open) => open,
    () => null
  )

  if (remote === null) {
    t.pass('nothing is served at that name')
    return
  }

  t.ok(b4a.equals(remote.core.key, by.key), 'the key asked for is opened as given')
  t.alike(await remote.getAllRefs(), [], 'and serves nothing')
})

test('a delisted repo does not redirect', async (t) => {
  const { bootstrap } = await createTestnet(3, t.teardown)
  const published = await repo(t, bootstrap, 'thing')

  const by = await publisher(t, bootstrap, () => ({
    boot: [
      listing('thing', published.key, { at: 1 }),
      listing('thing', published.key, { at: 2, revoked: true })
    ]
  }))

  const db = await createDB(t, bootstrap)
  const remote = await db.openRemote(`git+pear://${Id.encode(by.key)}/thing`).then(
    (open) => open,
    () => null
  )

  t.absent(
    remote && b4a.equals(remote.core.key, published.key),
    'the repo it used to name is not handed out'
  )
})

test('a name taken down reads differently from one never published', async (t) => {
  const { bootstrap } = await createTestnet(3, t.teardown)
  const published = await repo(t, bootstrap, 'thing')

  const by = await publisher(t, bootstrap, () => ({
    boot: [
      listing('thing', published.key, { at: 1 }),
      listing('thing', published.key, { at: 2, revoked: true })
    ]
  }))

  const db = await createDB(t, bootstrap)

  const down = await db.openRemote(`git+pear://${Id.encode(by.key)}/thing`).then(
    () => null,
    (err) => err
  )
  t.is(down && down.code, 'REPO_DELISTED', 'a taken-down name says so: ' + (down && down.message))

  const never = await db.openRemote(`git+pear://${Id.encode(by.key)}/other`).then(
    () => null,
    (err) => err
  )
  t.absent(never && never.code === 'REPO_DELISTED', 'a name never published does not')
})

test('a redirect is followed onto another writer', async (t) => {
  const { bootstrap } = await createTestnet(3, t.teardown)
  const published = await repo(t, bootstrap, 'thing')

  const by = await publisher(t, bootstrap, async ({ serve, keyPair }) => {
    const second = crypto.keyPair()
    const core = await serve({ version: 1, signers: [{ publicKey: second.publicKey }] }, second, [
      listing('thing', published.key)
    ])
    return { boot: [writers([core.key])], extra: core }
  })

  const db = await createDB(t, bootstrap)
  const remote = await db.openRemote(`git+pear://${Id.encode(by.key)}/thing`)

  t.ok(
    b4a.equals(remote.core.key, published.key),
    'the listing on the writer that was linked is the one followed'
  )
})

test('a publisher listing hands the name on to the publisher it names', async (t) => {
  const { bootstrap } = await createTestnet(3, t.teardown)
  const published = await repo(t, bootstrap, 'thing')

  // Where a repo was given away: the new holder publishes it, and the old one
  // re-lists the same name pointing at the new holder rather than revoking it,
  // so an old link still resolves.
  const now = await publisher(t, bootstrap, () => ({
    boot: [listing('thing', published.key)]
  }))

  const was = await publisher(t, bootstrap, () => ({
    boot: [listing('thing', now.key, { publisher: true })]
  }))

  const db = await createDB(t, bootstrap)
  const remote = await db.openRemote(`git+pear://${Id.encode(was.key)}/thing`)

  t.ok(
    b4a.equals(remote.core.key, published.key),
    'the old link lands on the repo the new holder publishes'
  )
})

test('redirects off opens the key as a repo and nothing else', async (t) => {
  const { bootstrap } = await createTestnet(3, t.teardown)
  const published = await repo(t, bootstrap, 'thing')

  const by = await publisher(t, bootstrap, () => ({
    boot: [listing('thing', published.key)]
  }))

  const db = await createDB(t, bootstrap, { redirects: false })
  const remote = await db.openRemote(`git+pear://${Id.encode(by.key)}/thing`).then(
    (open) => open,
    () => null
  )

  t.absent(remote && b4a.equals(remote.core.key, published.key), 'the redirect was not taken')
})

test('a plain repo key is opened directly, redirects or not', async (t) => {
  const { bootstrap } = await createTestnet(3, t.teardown)
  const published = await repo(t, bootstrap, 'direct')

  const db = await createDB(t, bootstrap)
  const remote = await db.openRemote(`git+pear://${Id.encode(published.key)}/direct`)

  t.ok(b4a.equals(remote.core.key, published.key), 'the key asked for is the core opened')
  const refs = await remote.getAllRefs()
  t.ok(refs.map((r) => r.ref).includes('refs/heads/main'), 'and its refs are there')
})

test('two publishers naming each other are refused as a cycle', async (t) => {
  const { bootstrap } = await createTestnet(3, t.teardown)

  const one = crypto.keyPair()
  const two = crypto.keyPair()

  const serve = async (pair, names) => {
    const store = await createStore(t)
    const swarm = new Hyperswarm({ bootstrap })
    t.teardown(() => swarm.destroy())
    swarm.on('connection', (conn) => store.replicate(conn))
    const core = store.get({
      manifest: { version: 1, signers: [{ publicKey: pair.publicKey }] },
      keyPair: pair
    })
    await core.ready()
    await core.append(names)
    swarm.join(core.discoveryKey, { server: true, client: false })
    await swarm.flush()
  }

  await serve(one, [listing('thing', two.publicKey, { publisher: true })])
  await serve(two, [listing('thing', one.publicKey, { publisher: true })])

  const db = await createDB(t, bootstrap)
  const err = await db.openRemote(`git+pear://${Id.encode(one.publicKey)}/thing`).then(
    () => null,
    (e) => e
  )

  t.ok(err, 'the chain does not resolve')
  t.is(err.code, 'REDIRECT_CYCLE', 'and says so by name rather than after 256 hops')
})

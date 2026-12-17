#!/usr/bin/env node
'use strict'

const os = require('os')
const fs = require('fs')
const path = require('path')
const build = require('bare-build')
const HOSTS = require('./hosts')

const root = path.resolve(__dirname, '..')
const pkg = require(path.join(root, 'package.json'))

const out = path.join(root, 'out', 'make')
const bins = Object.keys(pkg.bin)
const here = `${os.platform()}-${os.arch()}`

main().catch((err) => {
  console.error(err.message)
  process.exit(1)
})

async function main() {
  const { hosts, selected } = parse(process.argv.slice(2))

  for (const host of hosts) {
    for (const bin of selected) await make(bin, host)
  }
}

function parse(argv) {
  const hosts = []
  const selected = []

  for (const arg of argv) {
    if (HOSTS.includes(arg)) hosts.push(arg)
    else if (bins.includes(arg)) selected.push(arg)
    else fail(`Unknown argument: ${arg}\nUsage: npm run make -- [host...] [bin...]`)
  }

  const { HOST } = process.env

  if (hosts.length === 0 && HOST) {
    if (HOSTS.includes(HOST) === false) fail(`HOST=${HOST} is not ${HOSTS.join(', ')}`)
    hosts.push(HOST)
  }

  if (hosts.length === 0) {
    if (HOSTS.includes(here) === false) fail(`Unsupported platform/arch: ${here}`)
    hosts.push(here)
  }

  return { hosts, selected: selected.length > 0 ? selected : bins }
}

async function make(bin, host) {
  const defer = HOSTS.filter((name) => name !== host).map((name) => `bare-build-${name}`)

  console.log(`${bin} ${host}`)

  const building = build(path.join(root, pkg.bin[bin]), {
    format: 'executable',
    name: bin,
    base: root,
    out,
    hosts: [host],
    defer
  })

  for await (const { type, path: at } of building) {
    if (type === 'executable') console.log(`  ${place(at, bin, host)}`)
  }
}

// bare-build slugifies --name, turning git-remote-git+pear into
// git-remote-git-pear, and writes Apple builds to out/make/darwin rather than
// out/make/<host>. Git only ever looks for a helper named exactly after the URL
// scheme, and the release and CI steps address every host the same way, so the
// executable is moved to out/make/<host>/<bin> once it has been built.
function place(at, bin, host) {
  const dir = path.join(out, host)
  const dst = path.join(dir, bin + path.extname(at))

  if (at === dst) return dst

  fs.mkdirSync(dir, { recursive: true })
  fs.renameSync(at, dst)

  const from = path.dirname(at)

  if (from !== dir && fs.readdirSync(from).length === 0) fs.rmdirSync(from)

  return dst
}

function fail(message) {
  console.error(message)
  process.exit(1)
}

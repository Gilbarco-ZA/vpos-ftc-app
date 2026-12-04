'use strict'

const fs = require('node:fs')
const path = require('node:path')

const ROOT = '/tmp/fccapps/vposftc'
const FILE = 'forecourt-adapter-state.json'
const STAGE = 'forecourt-adapter-state.next'
const LIMIT = 64 * 1024
const TMPFS_MAGIC = 0x01021994
const FRESH_MS = 30_000
const SNAPSHOT_MAX_AGE_MS = 60_000
const REFRESH_MS = 10_000
const GLOBAL = '__vposHostedAdapterSnapshotV1'

function isHostedAdapterState() {
  return process.env.VPOS_MANAGED_BY_START_SH === '1' &&
    process.env.VPOS_FTC_VOLATILE_ADAPTER_STATE === '1'
}

function generation(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  try {
    if (fs.statSync('/proc/' + pid).uid !== process.getuid()) return null
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8')
    const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)
    if (fields[0] === 'Z' || fields[0] === 'X' || !/^\d+$/.test(fields[19] || '')) return null
    return {
      pid,
      startTicks: fields[19],
      bootId: fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
    }
  } catch {
    return null
  }
}

function sameGeneration(a, b) {
  return Boolean(a && b && a.pid === b.pid &&
    a.startTicks === b.startTicks && a.bootId === b.bootId)
}

function ageWithin(now, value, max) {
  return typeof value === 'number' && Number.isFinite(value) &&
    now >= value && now - value <= max
}

function isFreshAdapterConnection(state, now = Date.now()) {
  return state?.connected === true &&
    ageWithin(now, state.lastMessageAt ?? state.lastConnectAt, FRESH_MS)
}

function checkedRoot(root) {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function')
    throw new Error('volatile adapter storage requires Linux')
  const st = fs.lstatSync(root)
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid() ||
      (st.mode & 0o022) !== 0 || fs.statfsSync(root).type !== TMPFS_MAGIC)
    throw new Error('unsafe or non-tmpfs adapter snapshot root')
}

function checkedFile(filename) {
  let st
  try { st = fs.lstatSync(filename) }
  catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  if (!st.isFile() || st.isSymbolicLink() || st.uid !== process.getuid() ||
      st.nlink !== 1 || (st.mode & 0o077) !== 0 ||
      fs.statfsSync(filename).type !== TMPFS_MAGIC)
    throw new Error('unsafe adapter snapshot file')
  return st
}

function readEnvelope(filename) {
  const st = checkedFile(filename)
  if (!st) return null
  const fd = fs.openSync(filename, fs.constants.O_RDONLY |
    fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const opened = fs.fstatSync(fd)
    if (!opened.isFile() || opened.uid !== process.getuid() ||
        opened.nlink !== 1 || (opened.mode & 0o077) !== 0 ||
        opened.dev !== st.dev || opened.ino !== st.ino ||
        opened.size <= 0 || opened.size > LIMIT) return null
    // Bounded even if a malformed file changes size during the read.
    const buffer = Buffer.allocUnsafe(LIMIT + 1)
    let offset = 0
    while (offset < buffer.length) {
      const n = fs.readSync(fd, buffer, offset, buffer.length - offset, null)
      if (n === 0) break
      offset += n
    }
    if (offset > LIMIT) return null
    try { return JSON.parse(buffer.subarray(0, offset).toString('utf8')) }
    catch { return null }
  } finally { fs.closeSync(fd) }
}

class AdapterSnapshotFile {
  constructor(root = ROOT) {
    this.root = root
    this.file = path.join(root, FILE)
    this.stage = path.join(root, STAGE)
    this.owner = null
    this.stationId = null
    this.fingerprint = null
    this.writtenAt = -Infinity
  }

  initialize(stationId) {
    if (!stationId) throw new Error('station ID required')
    checkedRoot(this.root)
    const owner = generation(process.pid)
    if (!owner) throw new Error('runtime generation unavailable')
    const old = readEnvelope(this.file)
    // start.sh supervises one server; do not overwrite an independently live
    // generation if a duplicate launch nevertheless reaches this code.
    if (old?.owner && sameGeneration(old.owner, generation(old.owner.pid)) &&
        !sameGeneration(old.owner, owner))
      throw new Error('adapter snapshot belongs to another live runtime')
    // Only the package-supervised server initializes, once before HTTP/JPL.
    // Retire exact known staging/live files from a previous dead generation.
    for (const file of [this.stage, this.file]) {
      if (checkedFile(file)) fs.unlinkSync(file)
    }
    this.owner = owner
    this.stationId = stationId
    this.fingerprint = null
    this.writtenAt = -Infinity
  }

  publish(stationId, state, fingerprint) {
    if (!this.owner || stationId !== this.stationId) return false
    const now = performance.now()
    if (this.fingerprint === fingerprint && now - this.writtenAt < REFRESH_MS) return false
    checkedRoot(this.root)
    checkedFile(this.file)
    const data = Buffer.from(JSON.stringify({
      version: 1, stationId, owner: this.owner, publishedAt: Date.now(), state,
    }))
    if (data.length > LIMIT) throw new Error('adapter snapshot exceeds size bound')
    let fd
    let created = false
    try {
      fd = fs.openSync(this.stage, fs.constants.O_WRONLY | fs.constants.O_CREAT |
        fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600)
      created = true
      fs.writeFileSync(fd, data)
      fs.closeSync(fd)
      fd = undefined
      fs.renameSync(this.stage, this.file)
      created = false
      this.fingerprint = fingerprint
      this.writtenAt = performance.now()
      return true
    } finally {
      if (fd !== undefined) fs.closeSync(fd)
      if (created) fs.unlinkSync(this.stage)
    }
  }

  read(stationId, now = Date.now()) {
    try {
      checkedRoot(this.root)
      const record = readEnvelope(this.file)
      if (record?.version !== 1 || record.stationId !== stationId ||
          !ageWithin(now, record.publishedAt, SNAPSHOT_MAX_AGE_MS) ||
          !sameGeneration(record.owner, generation(record.owner?.pid)) ||
          typeof record.state?.connected !== 'boolean' ||
          !Number.isFinite(record.state.reconnectAttempts)) return null
      const state = record.state
      if (state.connected && !isFreshAdapterConnection(state, now))
        return { ...state, connected: false, loggedOn: false }
      return state
    } catch { return null }
  }
}

function initializeHostedAdapterState(stationId) {
  if (!isHostedAdapterState()) return false
  // The main server initializes after bootstrap and before HTTP/JPL startup.
  // Share this marker across server and Next compiled graphs in this process.
  const existing = globalThis[GLOBAL]
  if (existing) return existing.stationId === stationId && Boolean(existing.writer)
  const entry = { stationId, writer: null }
  globalThis[GLOBAL] = entry
  const writer = new AdapterSnapshotFile()
  writer.initialize(stationId)
  entry.writer = writer
  return true
}

function ownsHostedAdapterState(stationId) {
  return isHostedAdapterState() && globalThis[GLOBAL]?.stationId === stationId
}

function publishHostedAdapterState(stationId, state, fingerprint) {
  return globalThis[GLOBAL]?.writer?.publish(stationId, state, fingerprint) ?? false
}

function readHostedAdapterState(stationId) {
  return new AdapterSnapshotFile().read(stationId)
}

module.exports = {
  AdapterSnapshotFile, isHostedAdapterState, isFreshAdapterConnection,
  initializeHostedAdapterState, ownsHostedAdapterState,
  publishHostedAdapterState, readHostedAdapterState,
}

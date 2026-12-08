/**
 * Local smoke test for the Host half. Not part of the published bundle.
 * Run: "<DSH_NODE_EXECUTABLE>" test-host.mjs
 */
import { mkdtemp, mkdir, writeFile, stat, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { Readable } from 'node:stream'
import assert from 'node:assert/strict'
const plugin = await import(new URL('./index.js', import.meta.url).href)

const root = await mkdtemp(join(tmpdir(), 'dsh-cleaner-test-'))
const projectDir = join(root, '--workspace--')
const encId = (raw) => {
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    const c = String.fromCharCode(code)
    if (c !== '~' && /^[A-Za-z0-9._-]$/.test(c)) out += c
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}
const liveId = 'session:live-1'
const missingId = 'session:ghost'
const liveDir = join(projectDir, encId(liveId))
await mkdir(liveDir, { recursive: true })
await writeFile(join(liveDir, 'session.v2.jsonl.zstd'), 'x'.repeat(4096))
const missingPath = join(projectDir, encId(missingId), 'session.v2.jsonl.zstd')

const calls = { cancel: 0, stop: 0, unarchive: [], detach: [], removed: [], disposed: [], titles: null }
const agent = { status: 'running', cancel() { calls.cancel += 1; this.status = 'idle' } }

// Mimic the in-memory registries' `store` Maps and their entry teardown — the
// same shape the Host's dsh-session / dsh-agent keep at runtime. Evicting a
// live session must drop it from the store and emit the paired disposal edges.
const sessionsStore = new Map()
const sessionEntry = {
  id: liveId,
  session: { id: liveId },
  detach() {
    if (sessionsStore.get(liveId) !== sessionEntry) return
    sessionsStore.delete(liveId)
    calls.disposed.push('session')
  },
}
sessionsStore.set(liveId, sessionEntry)
const agentsStore = new Map()
const agentEntry = { id: liveId, agent }
agentsStore.set(liveId, agentEntry)
const sessionsService = {
  store: sessionsStore,
  get: (id) => sessionsStore.get(id)?.session,
}
const agentsService = {
  store: agentsStore,
  get: (id) => agentsStore.get(id)?.agent,
  detachEntered(entry) {
    if (agentsStore.get(entry.id) !== entry) return
    agentsStore.delete(entry.id)
    calls.disposed.push('agent')
  },
}
const workspace = {
  path: 'E:\\work\\my-project',
  sessionIds: [liveId, missingId],
  async detachSession(id) { calls.detach.push(id) },
}
const registry = {
  archivedSessionIds: [liveId, missingId],
  list() { return [workspace] },
  async unarchiveSession(id) { calls.unarchive.push(id) },
}
const persistence = {
  root,
  async list() {
    return [
      { header: { id: liveId, cwd: 'E:\\work\\my-project', createdAt: 100 }, sizeBytes: 4096, location: { path: join(liveDir, 'session.v2.jsonl.zstd') } },
      { header: { id: missingId, cwd: 'E:\\work\\my-project', createdAt: 90 }, sizeBytes: 0, location: { path: missingPath } },
    ]
  },
  async resolveCurrentLog() { return undefined },
}
const injected = {
  connection: undefined,
  sessionPersistence: persistence,
  workspaceRegistry: registry,
  sessions: sessionsService,
  agents: agentsService,
  sessionQuery: {
    async readTitleSnapshots(ids) { calls.titles = ids; return ids.map((id) => ({ status: 'fulfilled', value: { title: { title: `title-${id}` } } })) },
  },
}
const ctx = {
  webServer: { register(route) { calls.route = route; return () => {} } },
  get: (name) => injected[name],
  effect(fn) { calls.dispose = fn(); return calls.dispose },
  parallel(event, payload) { if (event === 'workspace/session-stop') calls.stop += 1; return Promise.resolve() },
  emit(event, payload) { if (event === 'api-session/removed') calls.removed.push(payload) },
  logger: { warn() {}, debug() {} },
}

plugin.apply(ctx)
assert.ok(calls.route, 'route registered')

function makeRequest(route, method = 'GET', body) {
  const payload = body === undefined ? '' : JSON.stringify(body)
  return {
    method,
    url: `/archived-cleaner/api/${route}`,
    headers: {},
    async *[Symbol.asyncIterator]() { if (payload) yield Buffer.from(payload) },
  }
}
function makeResponse() {
  return {
    statusCode: 0,
    headers: {},
    setHeader(k, v) { this.headers[k] = v },
    end(body) { this.body = body },
  }
}
async function invoke(route, method, body) {
  const res = makeResponse()
  await calls.route.handler(makeRequest(route, method, body), res)
  return { status: res.statusCode, payload: JSON.parse(res.body) }
}

const described = await invoke('describe')
assert.equal(described.status, 200)
const inventory = described.payload.value
assert.equal(inventory.archivedCount, 2)
assert.equal(inventory.liveCount, 1)
assert.equal(inventory.removableCount, 2)
assert.equal(inventory.totalBytes, 4096)
assert.deepEqual(calls.titles, [liveId, missingId])
assert.equal(inventory.sessions[0].title, `title-${liveId}`)
assert.equal(inventory.sessions[0].cwd, 'E:\\work\\my-project')
assert.equal(inventory.sessions[0].located, true)

const purged = await invoke('purge', 'POST', { sessionIds: [liveId, missingId] })
assert.equal(purged.status, 200)
const report = purged.payload.value
assert.equal(report.deleted.length, 1)
assert.equal(report.freedBytes, 4096)
assert.equal(report.skipped.length, 1)
assert.equal(report.skipped[0].reason, 'no-artifact')
assert.equal(calls.cancel, 1, 'running agent cancelled')
assert.equal(calls.stop, 1, 'workspace/session-stop emitted')
// The live session is now really deleted: it is evicted from both in-memory
// stores (paired disposal edges fire) and, since no live instance remains to
// resurrect it, it is unarchived just like the file-less one.
assert.deepEqual(calls.disposed, ['session', 'agent'], 'live session + agent disposed')
assert.deepEqual(calls.unarchive, [liveId, missingId], 'both sessions unarchived')
assert.deepEqual(calls.detach, [liveId, missingId])
assert.deepEqual(calls.removed, [liveId, missingId], 'client told to drop both rows')
assert.equal(sessionsStore.has(liveId), false, 'session removed from live store')
assert.equal(agentsStore.has(liveId), false, 'agent removed from live registry')
assert.equal((await stat(join(liveDir, 'session.v2.jsonl.zstd')).catch(() => null)), null, 'log removed')
const parentEntries = await readdir(projectDir).catch(() => null)
assert.ok(parentEntries === null || parentEntries.length === 0, 'session directory removed (empty parent pruned)')
assert.equal(report.archivedRemaining, 2, 'fake registry was not mutated; that is the caller’s job')

const after = await invoke('describe')
assert.equal(after.payload.value.sessions[0].located, false)

console.log('Host smoke test passed: describe, encoded-dir removal, running-session stop, absent-artifact retirement.')

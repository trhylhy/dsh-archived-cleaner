/**
 * dsh-archived-cleaner — Host half.
 *
 * DeepSeek Harness keeps archived Sessions on disk forever: archiving only
 * flips a flag in the workspace registry, so the JSONL artifact (and every
 * byte of it) stays behind. The shipped UI offers archive/unarchive and no
 * permanent delete at all, and no service in the catalog exposes one:
 * `SessionPersistence` declares create/open/flush/stat/list only.
 *
 * This plugin adds the missing operation. It owns the whole action on the Host
 * (resolve the archived set, remove the artifact trees, drop the registry
 * rows) and exposes it to the browser over one same-origin route, so the UI
 * half stays a thin caller and there is exactly one implementation.
 *
 * @module dsh-archived-cleaner
 */
import { readdir, rmdir, rm, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

/** Route prefix owned by this plugin. Must not overlap another route. */
const ROUTE_PREFIX = '/archived-cleaner/api'

/** The per-session log filename any supported format version writes. */
const LOG_PATTERN = /^session\.v\d+\.jsonl(?:\.\w+)?$/

/** Request bodies are a single short JSON object; cap them hard. */
const BODY_LIMIT = 64 * 1024

/** How long a running session gets to come to rest before its files go away. */
const STOP_TIMEOUT_MS = 10_000

/** Poll period while waiting for a cancelled agent to leave `running`. */
const STOP_POLL_MS = 100

/** Settle time after the turn ends, so the closing events reach the disk. */
const STOP_SETTLE_MS = 250

/**
 * Host services this plugin needs. Every one is optional at the type level but
 * required in practice: without `webServer` there is no route to call, and
 * without `sessionPersistence` there is nothing to delete.
 */
export const inject = [
  'webServer',
  'connection',
  'sessionPersistence',
  'workspaceRegistry',
  'sessions',
]

/**
 * Encode a session id exactly as the JSONL backend's `encodeSegment` does.
 *
 * Safe ASCII characters pass through; everything else (including `~`, `..`,
 * separators and NUL) becomes `~XXXX` per UTF-16 code unit. Session directories
 * are named with this value, not with the raw id, so matching by raw id misses
 * every id containing a colon or other reserved character.
 *
 * @param raw - the raw session id.
 * @returns the single path segment the backend uses.
 */
function encodeSegment(raw) {
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    const character = String.fromCharCode(code)
    if (character !== '~' && /^[A-Za-z0-9._-]$/.test(character)) out += character
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

/**
 * Resolve one session artifact's removable target.
 *
 * The JSONL backend materializes one directory per Session — named with the
 * encoded session id — holding exactly one `session.vN.jsonl.zstd` file, so the
 * unit of removal is that directory: the file alone would leave the empty
 * folder behind. Backends that report a plain file are handled by removing
 * just the file.
 *
 * @param locationPath - absolute path of the session artifact.
 * @param sessionId - id of the session the artifact belongs to.
 * @returns the path to remove, or undefined when the path looks unexpected.
 */
function removableTarget(locationPath, sessionId) {
  if (typeof locationPath !== 'string' || locationPath === '') return undefined
  const directory = dirname(locationPath)
  // Only treat the parent as part of the artifact when it is exactly the
  // per-session folder the backend creates. Anything else is assumed to be a
  // shared or caller-supplied directory that must never be removed wholesale.
  if (basename(directory) === encodeSegment(sessionId)) return directory
  return locationPath
}

/**
 * Sleep for a fixed delay.
 * @param ms - milliseconds to wait.
 * @returns a promise settled after the delay.
 */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * `stat()` that reports "not there" instead of throwing.
 * @param path - absolute path to probe.
 * @returns the stats, or undefined when the path does not exist / cannot be read.
 */
async function statOrUndefined(path) {
  try {
    return await stat(path)
  } catch {
    return undefined
  }
}

/**
 * Bring a live session to rest so its artifact can be removed.
 *
 * Deleting the file under a running agent would let the driver append into a
 * tree that no longer exists, so the session is stopped first, exactly the way
 * the user's own stop button does it. `workspace/session-stop` is the shipped
 * fan-out for that: `dsh-agent` cancels the turn, `dsh-jobs` kills the jobs the
 * session owns, and `dsh-subagent` cancels its children. Cancelling the agent
 * directly covers the case where no listener is installed for that event.
 *
 * The wait is bounded: a turn that ignores the cancellation must not hang the
 * request, and a session that is still running afterwards is reported back to
 * the caller instead of being deleted.
 *
 * @param ctx - the plugin context.
 * @param sessionId - the session to stop.
 * @returns whether the session is no longer running.
 */
async function stopSession(ctx, sessionId) {
  const agents = ctx.get('agents')
  const agent = agents?.get?.(sessionId)

  if (agent?.status === 'running' && typeof agent.cancel === 'function') {
    try {
      agent.cancel({ kind: 'user' })
    } catch (error) {
      ctx.logger?.warn?.('archived-cleaner: cancel %s failed: %s', sessionId, error)
    }
  }

  try {
    await ctx.parallel('workspace/session-stop', { sessionId })
  } catch (error) {
    ctx.logger?.warn?.('archived-cleaner: session-stop %s failed: %s', sessionId, error)
  }

  if (agent === undefined) return true

  const deadline = Date.now() + STOP_TIMEOUT_MS
  while (agent.status === 'running' && Date.now() < deadline) {
    await delay(STOP_POLL_MS)
  }
  if (agent.status === 'running') return false
  // The turn's closing events are appended as the cancellation unwinds; give
  // the writer a moment so the discarded file is the complete one.
  await delay(STOP_SETTLE_MS)
  return true
}

/**
 * Whether a session is live right now.
 *
 * Two independent sources can hold one: the in-memory session store (opened but
 * possibly idle) and the agent registry (an agent that may be mid-turn). A
 * resumed archived session shows up in both, so either one is enough.
 *
 * @param ctx - the plugin context.
 * @param sessionId - the session to test.
 * @returns whether the session is currently live.
 */
function isLive(ctx, sessionId) {
  if (ctx.get('sessions')?.get?.(sessionId) !== undefined) return true
  return ctx.get('agents')?.get?.(sessionId) !== undefined
}

/**
 * Evict a live session and its agent from the in-memory registries.
 *
 * DSH exposes no public "delete by id" for a live session: the only removal
 * path is the `detach` disposer handed to the registry's own fiber. Both
 * registries do, however, keep their entries in a `store` Map — a TypeScript
 * `private` field that is an ordinary JS property at runtime — and each entry
 * is the exact instance the registry holds. Calling the same teardown the owner
 * would (`sessionEntry.detach()` / `agents.detachEntered(agentEntry)`) removes
 * the entry and emits the paired disposal synchronously:
 *
 *  - `session/disposed` → `api-session/removed` (client drops the row) and the
 *    persistence writer closes/drains;
 *  - `agent/disposed` → availability publisher, which no longer re-adds the
 *    row because the session is already gone from the session store.
 *
 * Once the session is out of `sessions.store`, `listSessions()` falls back to
 * the persisted log, so removing that log makes the session disappear for good
 * and `unarchiveSession()` can no longer resurrect it as an "Ungrouped" ghost.
 *
 * This is deliberately defensive: if a DSH version hides the stores or the
 * entries are shaped differently, we return false and the caller falls back to
 * the safe behaviour (leave the id archived instead of risking a ghost row).
 *
 * @param ctx - the plugin context.
 * @param sessionId - the session to evict.
 * @returns whether the session was actually removed from the session store.
 */
function evictLiveSession(ctx, sessionId) {
  let evicted = false
  try {
    const sessions = ctx.get('sessions')
    const store = sessions?.store
    if (store && typeof store.get === 'function') {
      const entry = store.get(sessionId)
      if (entry && typeof entry.detach === 'function') entry.detach()
      // Success means the session is no longer resident: either we just
      // detached it, or the Host's own stop teardown had already removed it.
      // Either way unarchiveSession() can no longer resurrect a live row.
      evicted = store.get(sessionId) === undefined
    }
  } catch (error) {
    ctx.logger?.warn?.('archived-cleaner: evict session %s failed: %s', sessionId, error)
  }
  try {
    const agents = ctx.get('agents')
    const entry = agents?.store?.get?.(sessionId)
    if (entry && typeof agents.detachEntered === 'function') {
      agents.detachEntered(entry)
    }
  } catch (error) {
    ctx.logger?.warn?.('archived-cleaner: evict agent %s failed: %s', sessionId, error)
  }
  return evicted
}

/**
 * Admit one HTTP request through the Host's own trust rules.
 *
 * The `dsh-app://` shell and the browser both reach this route same-origin, and
 * the connection service already knows how to reject a request that did not
 * come from an admitted Peer. When the service is missing entirely there is no
 * rule to apply, so the request is allowed; when it throws, the request is
 * refused rather than guessed at — this route deletes files.
 *
 * @param ctx - the plugin context.
 * @param req - the incoming request.
 * @returns whether the request may proceed.
 */
function admitted(ctx, req) {
  const connection = ctx.get('connection')
  if (connection === undefined) return true
  try {
    if (typeof connection.requestRejection === 'function') {
      return connection.requestRejection({ headers: req.headers }) === undefined
    }
    if (typeof connection.admit === 'function') {
      const verdict = connection.admit({ headers: req.headers })
      return !(verdict !== null && typeof verdict === 'object' && 'rejection' in verdict)
    }
  } catch (error) {
    ctx.logger?.warn?.('archived-cleaner: trust check failed, refusing request: %s', error)
    return false
  }
  return true
}

/**
 * Write one JSON response.
 * @param res - the response to own.
 * @param status - HTTP status code.
 * @param payload - JSON-serializable body.
 */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('content-length', Buffer.byteLength(body))
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

/**
 * Read and parse one JSON request body.
 * @param req - the request to drain.
 * @returns the decoded object, or an empty object for an empty body.
 */
async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > BODY_LIMIT) throw new RangeError('request body too large')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return {}
  const parsed = JSON.parse(text)
  return parsed !== null && typeof parsed === 'object' ? parsed : {}
}

/**
 * Index every known session artifact by id.
 *
 * One `list()` beats a `stat()` per session: it is the backend's own inventory
 * and it already carries `sizeBytes` and the materialized `location`.
 *
 * @param persistence - the session persistence service.
 * @returns a map from session id to its inventory row.
 */
async function inventory(persistence) {
  const rows = await persistence.list()
  const byId = new Map()
  for (const row of rows) {
    const id = row?.header?.id
    if (typeof id === 'string') byId.set(id, row)
  }
  return byId
}

/**
 * The archived session ids, deduplicated, in registry order.
 * @param registry - the workspace registry service.
 * @returns the archived ids.
 */
function archivedIds(registry) {
  const ids = registry.archivedSessionIds
  return Array.isArray(ids) ? [...new Set(ids)] : []
}

/**
 * Map every session accounted by a workspace row to that workspace's path.
 *
 * A session whose artifact is already gone has no header left to read its cwd
 * from, yet the registry row still knows which project it belonged to — that is
 * the only way the UI can name the project for such an entry.
 *
 * @param registry - the workspace registry service.
 * @returns a map from session id to the owning workspace path.
 */
function workspacePaths(registry) {
  const bySession = new Map()
  for (const workspace of registry.list()) {
    for (const sessionId of workspace.sessionIds) {
      if (!bySession.has(sessionId)) bySession.set(sessionId, workspace.path)
    }
  }
  return bySession
}

/**
 * Fold the titles of the given sessions, tolerating a missing title service.
 *
 * The client's own session list is the primary source, but it only knows about
 * sessions its corpus lists; reading the titles here keeps the rows named even
 * for a session the list dropped, and spares the dialog a second round trip.
 *
 * @param ctx - the plugin context.
 * @param ids - session ids to fold.
 * @returns a map from session id to its title text.
 */
async function titleMap(ctx, ids) {
  const titles = new Map()
  const query = ctx.get('sessionQuery')
  if (query === undefined || typeof query.readTitleSnapshots !== 'function' || ids.length === 0) {
    return titles
  }
  try {
    const results = await query.readTitleSnapshots(ids)
    for (let index = 0; index < ids.length; index += 1) {
      const result = results[index]
      if (result?.status !== 'fulfilled') continue
      const title = result.value?.title?.title
      if (typeof title === 'string' && title.trim() !== '') titles.set(ids[index], title)
    }
  } catch (error) {
    ctx.logger?.warn?.('archived-cleaner: reading titles failed: %s', error)
  }
  return titles
}

/**
 * Look for a session folder anywhere under a persistence root.
 *
 * The JSONL backend stores one folder per session (`<root>/<project>/<id>`), so
 * a session whose header and `list()` row are both gone can still be found by
 * name. This is what makes a zombie archive entry — an id the registry still
 * archives while no log exists — distinguishable from one we simply cannot
 * resolve.
 *
 * @param root - the persistence root directory, when the backend exposes one.
 * @param sessionId - the session whose folder is wanted.
 * @returns the session folder when it holds a log, `null` when the scan ran and
 * found nothing, or `undefined` when the scan could not run.
 */
async function scanForSessionDir(root, sessionId) {
  if (typeof root !== 'string' || root === '') return undefined
  let projects
  try {
    projects = await readdir(root, { withFileTypes: true })
  } catch {
    return undefined
  }
  let scanned = false
  const encoded = encodeSegment(sessionId)
  for (const project of projects) {
    if (!project.isDirectory()) continue
    scanned = true
    const directory = join(root, project.name, encoded)
    let entries
    try {
      entries = await readdir(directory)
    } catch {
      continue
    }
    const log = entries.find((name) => LOG_PATTERN.test(name))
    if (log !== undefined) return { directory, log: join(directory, log) }
  }
  return scanned ? null : undefined
}

/**
 * Work out what a session actually occupies on disk.
 *
 * `SessionPersistence.list()` omits `location` for a session this process
 * created but never flushed, and for a backend without per-session files, so a
 * missing `location` alone proves nothing. The backend can still name the path
 * it *would* materialize (`resolveCurrentLog`, the public JSONL seam), and the
 * log folder can be found by name on disk, which together let us tell
 * "the log is gone" apart from "the log was never here".
 *
 * @param ctx - the plugin context.
 * @param persistence - the session persistence service.
 * @param sessionId - the session being probed.
 * @param row - the inventory row for this session, when `list()` reported one.
 * @returns `{ kind: 'file', target, bytes }`, `{ kind: 'absent' }` when the log
 * is provably gone, or `{ kind: 'unknown' }` when neither holds.
 */
async function resolveArtifact(ctx, persistence, sessionId, row) {
  const candidates = []
  if (typeof row?.location?.path === 'string') candidates.push(row.location.path)

  if (typeof persistence.resolveCurrentLog === 'function') {
    try {
      const predicted = await persistence.resolveCurrentLog(sessionId)
      if (typeof predicted === 'string') candidates.push(predicted)
    } catch (error) {
      // An unsupported future format is reported like any other locator error;
      // a found-but-unusable path still names where the artifact lives.
      ctx.logger?.warn?.('archived-cleaner: resolving %s failed: %s', sessionId, error)
    }
  }

  for (const candidate of candidates) {
    const target = removableTarget(candidate, sessionId)
    if (target === undefined) continue
    const stats = await statOrUndefined(target)
    if (stats === undefined) continue
    const bytes = typeof row?.sizeBytes === 'number' && row.sizeBytes > 0
      ? row.sizeBytes
      : (stats.isFile() ? stats.size : 0)
    return { kind: 'file', target, bytes }
  }

  // A candidate path that is not on disk names where the log belongs, so its
  // absence is real: the log was deleted by hand or by an earlier run.
  if (candidates.length > 0) return { kind: 'absent' }

  // Nothing named a path. Fall back to looking the session folder up by name,
  // which also settles the zombie entries the registry still archives.
  const found = await scanForSessionDir(persistence.root, sessionId)
  if (found === null) return { kind: 'absent' }
  if (found !== undefined) {
    const bytes = (await statOrUndefined(found.log))?.size ?? 0
    return { kind: 'file', target: found.directory, bytes }
  }
  return { kind: 'unknown' }
}

/**
 * Remove a session directory that the file deletion just emptied.
 * @param ctx - the plugin context.
 * @param target - the path that was deleted.
 */
async function pruneEmptyParent(ctx, target) {
  const directory = dirname(target)
  // `removableTarget()` already took the whole directory when it was a session
  // folder; this only cleans up wrappers holding a bare artifact file.
  if (basename(directory) === basename(target)) return
  try {
    const left = await readdir(directory)
    if (left.length === 0) await rmdir(directory)
  } catch {
    // Not empty, already gone, or not ours to remove.
    ctx.logger?.debug?.('archived-cleaner: keeping %s', directory)
  }
}

/**
 * Report what a cleanup would remove, without touching anything.
 * @param ctx - the plugin context.
 * @returns the snapshot sent to the client.
 */
async function describe(ctx) {
  const registry = ctx.get('workspaceRegistry')
  const persistence = ctx.get('sessionPersistence')
  if (registry === undefined || persistence === undefined) {
    return { archivedCount: 0, liveCount: 0, removableCount: 0, totalBytes: 0, sessions: [] }
  }
  const ids = archivedIds(registry)
  const byId = await inventory(persistence)
  const owners = workspacePaths(registry)
  const titles = await titleMap(ctx, ids)
  const sessions = []
  for (const sessionId of ids) {
    const row = byId.get(sessionId)
    const artifact = await resolveArtifact(ctx, persistence, sessionId, row)
    sessions.push({
      sessionId,
      title: titles.get(sessionId) ?? null,
      cwd: row?.header?.cwd ?? owners.get(sessionId) ?? null,
      createdAt: row?.header?.createdAt ?? null,
      bytes: artifact.kind === 'file' ? artifact.bytes : 0,
      live: isLive(ctx, sessionId),
      located: artifact.kind === 'file',
      // `absent` entries still get retired, so the buttons stay enabled for them;
      // only `unknown` entries are refused outright.
      removable: artifact.kind !== 'unknown',
    })
  }
  return {
    archivedCount: sessions.length,
    liveCount: sessions.filter((entry) => entry.live).length,
    missingCount: sessions.filter((entry) => !entry.located).length,
    // A running session is removable too: the Host stops it first.
    removableCount: sessions.filter((entry) => entry.removable).length,
    totalBytes: sessions.reduce((sum, entry) => sum + entry.bytes, 0),
    sessions,
  }
}

/**
 * Permanently delete the selected archived sessions.
 *
 * Per session the order is: stop a running one, remove the artifact, then
 * unarchive, then detach from every workspace row that accounts it. Removing
 * before the registry edits means a failure leaves the session archived and
 * untouched rather than half-forgotten; the registry edits are cheap and cannot
 * fail on their own.
 *
 * A session that is currently live is cancelled first and given a bounded
 * moment to come to rest, because its writer still owns the file. A turn that
 * refuses to stop is reported as `running` and left alone.
 *
 * @param ctx - the plugin context.
 * @param requested - optional explicit id list; the whole archived set otherwise.
 * @returns a per-session outcome report.
 */
async function purge(ctx, requested) {
  const registry = ctx.get('workspaceRegistry')
  const persistence = ctx.get('sessionPersistence')
  if (registry === undefined || persistence === undefined) {
    throw new Error('workspace or session storage is unavailable in this profile')
  }

  const archived = new Set(archivedIds(registry))
  const targets = Array.isArray(requested) && requested.length > 0
    ? requested.filter((id) => typeof id === 'string' && archived.has(id))
    : [...archived]

  const byId = await inventory(persistence)

  // Capture membership BEFORE removing files: `Workspace.sessionIds` filters
  // against the live header index, so a deleted artifact drops out of the
  // getter and the row would be left accounting a session nobody can see.
  const owners = new Map()
  for (const workspace of registry.list()) {
    for (const sessionId of workspace.sessionIds) {
      const bucket = owners.get(sessionId)
      if (bucket === undefined) owners.set(sessionId, [workspace])
      else bucket.push(workspace)
    }
  }

  const deleted = []
  const skipped = []
  const failed = []
  let freedBytes = 0

  for (const sessionId of targets) {
    // Remember liveness BEFORE stopping: `cancel()` does not evict the Session
    // from the in-memory store, so we must know now whether an eviction is due.
    const live = isLive(ctx, sessionId)
    if (live) {
      const stopped = await stopSession(ctx, sessionId)
      if (!stopped) {
        skipped.push({ sessionId, reason: 'running' })
        continue
      }
    }
    // The inventory is a single `list()` taken before any of the above, so a
    // session that was merely pending by then may have flushed since — and one
    // the Host just stopped may have flushed too. Re-resolve per session.
    const artifact = await resolveArtifact(ctx, persistence, sessionId, byId.get(sessionId))
    if (artifact.kind === 'unknown') {
      // Neither `list()` nor the backend could name an artifact. Retiring now
      // would unarchive a session whose log we never touched, which is exactly
      // the bug this guard exists to prevent: leave it archived and report it.
      skipped.push({ sessionId, reason: 'unknown-artifact' })
      continue
    }

    // Evict a live session from the in-memory stores BEFORE touching the file.
    // Once it is out of `sessions.store`, `listSessions()` falls back to the
    // persisted log, so deleting that log next makes it disappear outright —
    // and `unarchiveSession()` can no longer resurrect it as an Ungrouped row.
    // Eviction also emits `session/disposed`, which drops the client row and
    // drains/closes the persistence writer while its buffer is still empty.
    const evicted = live ? evictLiveSession(ctx, sessionId) : false
    if (live && !evicted) {
      ctx.logger?.warn?.('archived-cleaner: could not evict %s; keeping it archived', sessionId)
    }
    // `session/disposed` closes the writer fire-and-forget; give its final drain
    // a moment to finish before the file beneath it is removed.
    if (evicted) await delay(STOP_SETTLE_MS)

    if (artifact.kind === 'absent') {
      // The log is provably gone, so the registry rows are the only remains.
      await retire(ctx, registry, owners.get(sessionId), sessionId, live && !evicted)
      announceRemoved(ctx, sessionId)
      skipped.push({ sessionId, reason: 'no-artifact' })
      continue
    }
    try {
      await rm(artifact.target, { recursive: true, force: true })
    } catch (error) {
      failed.push({
        sessionId,
        path: artifact.target,
        reason: error instanceof Error ? error.message : String(error),
      })
      continue
    }
    await pruneEmptyParent(ctx, artifact.target)
    await retire(ctx, registry, owners.get(sessionId), sessionId, live && !evicted)
    announceRemoved(ctx, sessionId)
    freedBytes += artifact.bytes
    deleted.push({ sessionId, path: artifact.target, bytes: artifact.bytes })
  }

  return {
    deleted,
    skipped,
    failed,
    freedBytes,
    archivedRemaining: archivedIds(registry).length,
  }
}

/**
 * Drop a removed session from its workspace rows and from the archive set.
 *
 * Normally the caller has already evicted the session from the in-memory stores
 * (see `evictLiveSession`), so `listSessions()` can no longer resurrect it from
 * a live instance and `unarchiveSession()` is safe: the id leaves the archive
 * set and the session disappears for good.
 *
 * The `live` flag is the defensive fallback for when eviction failed. A still
 * live session must KEEP its id in `archivedSessionIds`: DSH's workspace UI
 * hides archived rows via `!archivedSessionIds.includes(id)`, while the live
 * store still holds the instance (`listSessions()` gives live sessions
 * precedence over persisted ones). Unarchiving such an id would surface the
 * session again as an "Ungrouped" ghost even though its log is gone, so in that
 * case we leave it archived and rely on the `api-session/removed` emission.
 *
 * @param ctx - the plugin context.
 * @param registry - the workspace registry service.
 * @param workspaces - rows accounting this session, if any.
 * @param sessionId - the session being retired.
 * @param live - whether eviction failed and the session is still in memory.
 */
async function retire(ctx, registry, workspaces, sessionId, live = false) {
  for (const workspace of workspaces ?? []) {
    try {
      await workspace.detachSession(sessionId)
    } catch (error) {
      ctx.logger?.warn?.('archived-cleaner: detach %s failed: %s', sessionId, error)
    }
  }
  if (live) {
    // Keep the id archived so the UI keeps hiding this session. The durable
    // archive set is the only handle we have over a live, file-less session.
    ctx.logger?.debug?.('archived-cleaner: keeping %s archived while live', sessionId)
    return
  }
  try {
    await registry.unarchiveSession(sessionId)
  } catch (error) {
    ctx.logger?.warn?.('archived-cleaner: unarchive %s failed: %s', sessionId, error)
  }
}

/**
 * Tell the client to drop a session row immediately.
 *
 * `sessionQuery.listSessions()` gives live sessions precedence over persisted
 * ones, so refreshing alone cannot remove a live session whose log was just
 * deleted — it would come straight back. The `api-session/removed` event is the
 * Host bridge the shipped client listens to: it applies a `remove` mutation at
 * once and replays it over any in-flight list pull, which is exactly the
 * "delete it outright, don't show it in the workspace" behaviour requested.
 *
 * @param ctx - the plugin context.
 * @param sessionId - the session whose row should disappear.
 */
function announceRemoved(ctx, sessionId) {
  try {
    ctx.emit('api-session/removed', sessionId)
  } catch (error) {
    ctx.logger?.warn?.('archived-cleaner: emit removed %s failed: %s', sessionId, error)
  }
}

/**
 * Plugin entry point.
 * @param ctx - the plugin context.
 */
export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: async (req, res) => {
      if (!admitted(ctx, req)) {
        sendJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
        return
      }
      const method = req.method ?? 'GET'
      const route = new URL(req.url ?? '/', 'http://dsh.internal').pathname
        .slice(ROUTE_PREFIX.length)
        .replace(/^\/+/, '')
        .replace(/\/+$/, '')

      try {
        if (route === '' || route === 'describe') {
          if (method !== 'GET' && method !== 'HEAD') {
            sendJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: method } })
            return
          }
          sendJson(res, 200, { ok: true, value: await describe(ctx) })
          return
        }
        if (route === 'purge') {
          if (method !== 'POST') {
            sendJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: method } })
            return
          }
          const body = await readJsonBody(req)
          const sessionIds = Array.isArray(body.sessionIds) ? body.sessionIds : undefined
          sendJson(res, 200, { ok: true, value: await purge(ctx, sessionIds) })
          return
        }
        sendJson(res, 404, { ok: false, error: { code: 'not-found', message: route } })
      } catch (error) {
        ctx.logger?.warn?.('archived-cleaner: %s failed: %s', route || 'describe', error)
        sendJson(res, 500, {
          ok: false,
          error: {
            code: 'internal',
            message: error instanceof Error ? error.message : String(error),
          },
        })
      }
    },
  }), 'dsh-archived-cleaner: routes')
}

import { createHash, randomBytes } from 'node:crypto'
import { StorageError } from './storage.mjs'

const PROJECT_ID = /^[A-Za-z0-9_-]{1,128}$/
const USER_ID = /^[a-f0-9-]{36}$/
const LEASE_MS = 90_000
const digest = (token) => createHash('sha256').update(token).digest('hex')

function assertProjectId(id) {
  if (typeof id !== 'string' || !PROJECT_ID.test(id)) throw new StorageError(400, 'Invalid project id.')
}

function send(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  response.end(JSON.stringify(value))
}

async function bodyJson(request) {
  if (String(request.headers['content-type'] ?? '').split(';')[0].trim() !== 'application/json') {
    throw new StorageError(415, 'Content-Type must be application/json.')
  }
  const chunks = []
  let length = 0
  for await (const chunk of request) {
    length += chunk.length
    if (length > 4096) throw new StorageError(413, 'Request is too large.')
    chunks.push(chunk)
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid body')
    return body
  } catch {
    throw new StorageError(400, 'Invalid JSON body.')
  }
}

export function createCollaboration({ db, getStorage, now = () => Date.now() }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_shares (
      owner_id TEXT NOT NULL, project_id TEXT NOT NULL, user_id TEXT NOT NULL,
      PRIMARY KEY (owner_id, project_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS project_shares_user ON project_shares(user_id, project_id);
    CREATE TABLE IF NOT EXISTS project_leases (
      owner_id TEXT NOT NULL, project_id TEXT NOT NULL, user_id TEXT NOT NULL,
      token_hash TEXT NOT NULL, expires_at INTEGER NOT NULL,
      PRIMARY KEY (owner_id, project_id)
    );
  `)
  let queue = Promise.resolve()
  function serialized(action) {
    const next = queue.catch(() => undefined).then(action)
    queue = next
    return next
  }
  const storage = (id) => getStorage({ id })
  async function exists(owner, id) {
    try {
      await storage(owner).getProjectMetadata(id)
      return true
    } catch (error) {
      if (error instanceof StorageError && error.statusCode === 404) return false
      throw error
    }
  }
  async function ownerFor(userId, id) {
    assertProjectId(id)
    if (await exists(userId, id)) return userId
    const share = db.prepare('SELECT owner_id FROM project_shares WHERE user_id = ? AND project_id = ?').get(userId, id)
    if (share && await exists(share.owner_id, id)) return share.owner_id
    throw new StorageError(404, 'Project not found.')
  }
  function currentLease(owner, id) {
    const lease = db.prepare(`
      SELECT project_leases.*, users.username
      FROM project_leases LEFT JOIN users ON users.id = project_leases.user_id
      WHERE owner_id = ? AND project_id = ? AND expires_at > ?
    `).get(owner, id, now())
    return lease ?? null
  }
  function ownsLease(lease, userId, token) {
    return Boolean(lease && lease.user_id === userId && typeof token === 'string' &&
      /^[a-f0-9]{64}$/.test(token) && digest(token) === lease.token_hash)
  }
  function checkLease(owner, id, userId, token, mcp) {
    const lease = currentLease(owner, id)
    if (mcp ? Boolean(lease) : !ownsLease(lease, userId, token)) {
      throw new StorageError(423, lease
        ? `Project is being edited by ${lease.username ?? 'another user'}.`
        : 'An editing lock is required.', { code: 'PROJECT_LOCKED', editor: lease?.username ?? null })
    }
  }
  function forUser(user, request, { mcp = false } = {}) {
    const token = request?.headers['x-condui-project-lock']
    const privateStorage = storage(user.id)
    return {
      ...privateStorage,
      listProjects: () => serialized(async () => {
        const own = (await privateStorage.listProjects()).map((item) => ({ ...item, ownerId: user.id }))
        const shares = db.prepare('SELECT owner_id, project_id FROM project_shares WHERE user_id = ?').all(user.id)
        const shared = []
        for (const share of shares) {
          try {
            const metadata = await storage(share.owner_id).getProjectMetadata(share.project_id)
            const owner = db.prepare('SELECT username FROM users WHERE id = ?').get(share.owner_id)
            shared.push({ ...metadata, ownerId: share.owner_id, ownerName: owner?.username ?? null })
          } catch (error) {
            if (!(error instanceof StorageError && error.statusCode === 404)) throw error
          }
        }
        return [...own, ...shared]
      }),
      getProject: (id, options) => serialized(async () => storage(await ownerFor(user.id, id)).getProject(id, options)),
      getProjectMetadata: (id) => serialized(async () => storage(await ownerFor(user.id, id)).getProjectMetadata(id)),
      putProject: (id, options) => serialized(async () => {
        assertProjectId(id)
        let owner
        try {
          owner = await ownerFor(user.id, id)
        } catch (error) {
          if (!(error instanceof StorageError && error.statusCode === 404)) throw error
          if (options.baseRevision !== null && options.baseRevision !== undefined) throw error
          owner = user.id
        }
        if (await exists(owner, id)) checkLease(owner, id, user.id, token, mcp)
        return storage(owner).putProject(id, options)
      }),
      deleteProject: (id) => serialized(async () => {
        const owner = await ownerFor(user.id, id)
        const lease = currentLease(owner, id)
        if (lease && !ownsLease(lease, user.id, token)) {
          throw new StorageError(423, `Project is being edited by ${lease.username ?? 'another user'}.`, { code: 'PROJECT_LOCKED' })
        }
        await storage(owner).deleteProject(id)
        db.prepare('DELETE FROM project_shares WHERE owner_id = ? AND project_id = ?').run(owner, id)
        db.prepare('DELETE FROM project_leases WHERE owner_id = ? AND project_id = ?').run(owner, id)
      }),
    }
  }

  async function handle(request, response, pathname, user) {
    if (pathname !== '/api/collaboration/users' && !pathname.startsWith('/api/collaboration/projects/')) return false
    try {
      const method = request.method ?? 'GET'
      if (pathname === '/api/collaboration/users') {
        if (method !== 'GET') throw new StorageError(405, 'Method not allowed.')
        const users = db.prepare('SELECT id, username FROM users WHERE disabled = 0 AND id <> ? ORDER BY username').all(user.id)
        send(response, 200, { users })
        return true
      }
      const segments = pathname.slice('/api/collaboration/projects/'.length).split('/')
      if (segments.length !== 2) throw new StorageError(404, 'Not found.')
      let id
      try { id = decodeURIComponent(segments[0]) } catch { throw new StorageError(400, 'Invalid project id.') }
      assertProjectId(id)
      const action = segments[1]
      const body = method === 'POST' ? await bodyJson(request) : null
      const result = await serialized(async () => {
        const owner = await ownerFor(user.id, id)
        if (action === 'shares') {
          if (method === 'GET') {
            const shares = db.prepare(`
              SELECT users.id, users.username FROM project_shares
              JOIN users ON users.id = project_shares.user_id
              WHERE owner_id = ? AND project_id = ? ORDER BY username
            `).all(owner, id)
            return { shares, ownerId: owner }
          }
          if (method !== 'POST') throw new StorageError(405, 'Method not allowed.')
          if (!body || typeof body.userId !== 'string' || !USER_ID.test(body.userId) || typeof body.share !== 'boolean') {
            throw new StorageError(400, 'Invalid sharing request.')
          }
          if (body.userId === owner) throw new StorageError(400, 'Cannot remove the project owner.')
          const target = db.prepare('SELECT id FROM users WHERE id = ? AND disabled = 0').get(body.userId)
          if (!target) throw new StorageError(404, 'User not found.')
          if (body.share) {
            const conflictingShare = db.prepare('SELECT owner_id FROM project_shares WHERE user_id = ? AND project_id = ? AND owner_id <> ?').get(body.userId, id, owner)
            if (await exists(body.userId, id) || conflictingShare) throw new StorageError(409, 'That user already has a project with this id.')
            db.prepare('INSERT OR IGNORE INTO project_shares (owner_id, project_id, user_id) VALUES (?, ?, ?)').run(owner, id, body.userId)
          } else {
            db.prepare('DELETE FROM project_shares WHERE owner_id = ? AND project_id = ? AND user_id = ?').run(owner, id, body.userId)
            db.prepare('DELETE FROM project_leases WHERE owner_id = ? AND project_id = ? AND user_id = ?').run(owner, id, body.userId)
          }
          return { ok: true }
        }
        if (action !== 'lock') throw new StorageError(404, 'Not found.')
        const token = request.headers['x-condui-project-lock']
        const lease = currentLease(owner, id)
        if (method === 'GET') return { editing: Boolean(lease), editor: lease?.username ?? null, mine: ownsLease(lease, user.id, token) }
        if (method === 'POST') {
          if (lease && !ownsLease(lease, user.id, token)) {
            return { editing: true, editor: lease.username ?? null, mine: false }
          }
          if (!lease && token) return { editing: false, editor: null, mine: false, reason: 'expired' }
          const newToken = lease ? token : randomBytes(32).toString('hex')
          db.prepare(`
            INSERT INTO project_leases (owner_id, project_id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(owner_id, project_id) DO UPDATE SET user_id = excluded.user_id, token_hash = excluded.token_hash, expires_at = excluded.expires_at
          `).run(owner, id, user.id, digest(newToken), now() + LEASE_MS)
          return { editing: true, editor: user.username, mine: true, token: newToken, leaseMs: LEASE_MS }
        }
        if (method === 'DELETE') {
          if (ownsLease(lease, user.id, token)) {
            db.prepare('DELETE FROM project_leases WHERE owner_id = ? AND project_id = ?').run(owner, id)
          }
          return { ok: true }
        }
        throw new StorageError(405, 'Method not allowed.')
      })
      send(response, 200, result)
    } catch (error) {
      if (error instanceof StorageError) send(response, error.statusCode, { error: error.message, ...error.details })
      else {
        console.error('Collaboration request failed:', error)
        send(response, 500, { error: 'Collaboration request failed.' })
      }
    }
    return true
  }
  return { forUser, handle }
}

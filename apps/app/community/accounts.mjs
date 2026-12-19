import { randomBytes, randomUUID, scrypt as scryptCallback, createHash, timingSafeEqual } from 'node:crypto'
import { mkdirSync, existsSync } from 'node:fs'
import { cp, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import { openStorage } from './storage.mjs'
import { createCollaboration } from './collaboration.mjs'

const scrypt = promisify(scryptCallback)
const SESSION_SECONDS = 12 * 60 * 60
const MAX_BODY_BYTES = 16 * 1024
const USERNAME = /^[A-Za-z0-9._-]{3,64}$/

class AccountError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex')
}

async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex')
  const hash = await scrypt(password, salt, 64)
  return `${salt}:${hash.toString('hex')}`
}

async function verifyPassword(password, stored) {
  const [salt, encoded] = stored.split(':')
  if (!salt || !encoded) return false
  const expected = Buffer.from(encoded, 'hex')
  const actual = await scrypt(password, salt, 64)
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

function validateUsername(username) {
  if (typeof username !== 'string' || !USERNAME.test(username)) {
    throw new AccountError(400, 'Username must be 3–64 letters, numbers, dots, underscores or hyphens.')
  }
}

function validatePassword(password) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 256) {
    throw new AccountError(400, 'Password must be 12–256 characters.')
  }
}

function validateRole(role) {
  if (role !== 'admin' && role !== 'user') throw new AccountError(400, 'Invalid role.')
}

function publicUser(user) {
  return { id: user.id, username: user.username, role: user.role, disabled: Boolean(user.disabled) }
}

function sendJson(response, status, value, headers = {}) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers })
  response.end(JSON.stringify(value))
}

function sendEmpty(response, status, headers = {}) {
  response.writeHead(status, { 'Cache-Control': 'no-store', ...headers })
  response.end()
}

async function readJson(request) {
  if (String(request.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new AccountError(415, 'Content-Type must be application/json.')
  }
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new AccountError(413, 'Request is too large.')
    chunks.push(chunk)
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid body')
    return body
  } catch {
    throw new AccountError(400, 'Invalid JSON body.')
  }
}

function cookieToken(request, cookieName) {
  const cookies = String(request.headers.cookie ?? '').split(';')
  const value = cookies.map((cookie) => cookie.trim()).find((cookie) => cookie.startsWith(`${cookieName}=`))
  const token = value?.slice(cookieName.length + 1)
  return token && /^[a-f0-9]{64}$/.test(token) ? token : null
}

export async function createAccounts({ dataDirectory, env = process.env }) {
  const accountsDir = join(dataDirectory, 'accounts')
  mkdirSync(accountsDir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(accountsDir, 'accounts.sqlite'))
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, username TEXT NOT NULL COLLATE NOCASE UNIQUE,
      password_hash TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('user', 'admin')),
      disabled INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `)

  const usersCount = db.prepare('SELECT COUNT(*) AS count FROM users').get().count
  if (!usersCount) {
    validateUsername(env.CONDUI_ADMIN_USERNAME)
    validatePassword(env.CONDUI_ADMIN_PASSWORD)
    const id = randomUUID()
    const passwordHash = await hashPassword(env.CONDUI_ADMIN_PASSWORD)
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare('INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, ?, ?)').run(
        id, env.CONDUI_ADMIN_USERNAME, passwordHash, 'admin',
      )
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run('initial_admin', id)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  // Copy legacy data only into the first administrator's private area; leave originals untouched.
  if (!db.prepare('SELECT value FROM config WHERE key = ?').get('legacy_import_done')) {
    const initialAdmin = db.prepare('SELECT value FROM config WHERE key = ?').get('initial_admin')?.value
    if (!initialAdmin) throw new Error('Initial administrator is missing; cannot import legacy data.')
    const usersDir = join(accountsDir, 'users')
    const destination = join(usersDir, initialAdmin)
    const staging = join(usersDir, `${initialAdmin}.importing`)
    mkdirSync(usersDir, { recursive: true, mode: 0o700 })
    if (!existsSync(destination)) {
      await rm(staging, { recursive: true, force: true })
      mkdirSync(staging, { recursive: true, mode: 0o700 })
      for (const name of ['projects', 'settings.json']) {
        const source = join(dataDirectory, name)
        if (existsSync(source)) await cp(source, join(staging, name), { recursive: true })
      }
      await rename(staging, destination)
    }
    db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run('legacy_import_done', '1')
  }

  const secure = env.CONDUI_SECURE_COOKIES === 'true'
  const cookieName = secure ? '__Host-condui_session' : 'condui_session'
  let publicOrigin = null
  if (env.CONDUI_PUBLIC_ORIGIN) {
    const parsed = new URL(env.CONDUI_PUBLIC_ORIGIN)
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== env.CONDUI_PUBLIC_ORIGIN) {
      throw new Error('CONDUI_PUBLIC_ORIGIN must be an HTTP(S) origin without a trailing slash.')
    }
    if (parsed.protocol === 'https:' && !secure) {
      throw new Error('HTTPS multi-user installations must set CONDUI_SECURE_COOKIES=true.')
    }
    publicOrigin = parsed.origin
  }
  const cookie = (value, age) =>
    `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? '; Secure' : ''}`
  const failures = new Map()
  const stores = new Map()
  let mcpQueue = Promise.resolve()

  function getMcpUser() {
    const selected = db.prepare("SELECT value FROM config WHERE key = 'mcp_user'").get()?.value
    if (!selected) return null
    const user = db.prepare('SELECT id, username, role, disabled FROM users WHERE id = ? AND disabled = 0').get(selected)
    return user ? publicUser(user) : null
  }

  function clearMcpUser(id) {
    db.prepare("DELETE FROM config WHERE key = 'mcp_user' AND value = ?").run(id)
  }

  function getUser(request) {
    const token = cookieToken(request, cookieName)
    if (!token) return null
    const user = db.prepare(`
      SELECT users.id, users.username, users.role, users.disabled
      FROM sessions JOIN users ON users.id = sessions.user_id
      WHERE sessions.token_hash = ? AND sessions.expires_at > ? AND users.disabled = 0
    `).get(hashToken(token), Date.now())
    return user ? publicUser(user) : null
  }

  function checkOrigin(request) {
    if (['GET', 'HEAD', 'OPTIONS'].includes(request.method ?? 'GET')) return
    const origin = request.headers.origin
    const expected = publicOrigin ?? `http://${request.headers.host ?? ''}`
    if (typeof origin !== 'string' || origin !== expected) throw new AccountError(403, 'Invalid request origin.')
  }

  function getStorage(user) {
    let storage = stores.get(user.id)
    if (!storage) {
      const directory = join(accountsDir, 'users', user.id)
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      storage = openStorage(directory)
      if (!storage) throw new Error('User storage is unavailable.')
      stores.set(user.id, storage)
    }
    return storage
  }

  async function handle(request, response, pathname, routesForUser) {
    if (pathname !== '/api/auth/session' && pathname !== '/api/auth/login' &&
        pathname !== '/api/auth/logout' && pathname !== '/api/admin/mcp' && pathname !== '/api/admin/users' &&
        !pathname.startsWith('/api/admin/users/')) return false
    try {
      checkOrigin(request)
      const method = request.method ?? 'GET'
      const user = getUser(request)
      if (pathname === '/api/auth/session') {
        if (method !== 'GET') throw new AccountError(405, 'Method not allowed.')
        if (!user) throw new AccountError(401, 'Sign in required.')
        sendJson(response, 200, { multiUser: true, user })
      } else if (pathname === '/api/auth/login') {
        if (method !== 'POST') throw new AccountError(405, 'Method not allowed.')
        const address = request.socket.remoteAddress ?? ''
        const now = Date.now()
        const previous = failures.get(address)
        const entry = previous && now - previous.since < 600_000 ? previous : { since: now, count: 0 }
        if (entry.count >= 10) throw new AccountError(429, 'Too many sign-in attempts. Try again later.')
        const body = await readJson(request)
        if (typeof body.username !== 'string' || typeof body.password !== 'string' || body.password.length > 256) {
          throw new AccountError(400, 'Invalid credentials.')
        }
        const found = db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE').get(body.username)
        const valid = await verifyPassword(
          body.password,
          found?.password_hash ?? `00000000000000000000000000000000:${'0'.repeat(128)}`,
        )
        if (!found || !valid || found.disabled) {
          entry.count += 1
          failures.set(address, entry)
          throw new AccountError(401, 'Invalid username or password.')
        }
        failures.delete(address)
        const token = randomBytes(32).toString('hex')
        db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now)
        db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(
          hashToken(token), found.id, now + SESSION_SECONDS * 1000,
        )
        sendJson(response, 200, { multiUser: true, user: publicUser(found) }, { 'Set-Cookie': cookie(token, SESSION_SECONDS) })
      } else if (pathname === '/api/auth/logout') {
        if (method !== 'POST') throw new AccountError(405, 'Method not allowed.')
        if (user && request.headers['x-condui-user'] !== user.id) throw new AccountError(409, 'Session changed. Reload this tab.')
        const token = cookieToken(request, cookieName)
        if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token))
        sendEmpty(response, 204, { 'Set-Cookie': cookie('', 0) })
      } else {
        if (!user) throw new AccountError(401, 'Sign in required.')
        if (request.headers['x-condui-user'] !== user.id) throw new AccountError(409, 'Session changed. Reload this tab.')
        if (user.role !== 'admin') throw new AccountError(403, 'Administrator access required.')
        if (pathname === '/api/admin/mcp' && method === 'GET') {
          const selected = getMcpUser()
          sendJson(response, 200, { userId: selected?.id ?? null, enabled: Boolean(selected) })
        } else if (pathname === '/api/admin/mcp' && method === 'POST') {
          const body = await readJson(request)
          if (body.userId !== null && (typeof body.userId !== 'string' || !/^[a-f0-9-]{36}$/.test(body.userId))) {
            throw new AccountError(400, 'Invalid user.')
          }
          const change = mcpQueue.catch(() => undefined).then(async () => {
            if (body.userId === null) {
              db.prepare("DELETE FROM config WHERE key = 'mcp_user'").run()
              return { userId: null, enabled: false }
            }
            const target = db.prepare('SELECT id, username, role, disabled FROM users WHERE id = ? AND disabled = 0').get(body.userId)
            if (!target) throw new AccountError(404, 'Active user not found.')
            const result = await routesForUser(publicUser(target)).runAction('create')
            if (!result?.enabled || typeof result.token !== 'string') throw new Error('MCP token creation failed.')
            const active = db.prepare('SELECT id FROM users WHERE id = ? AND disabled = 0').get(body.userId)
            if (!active) throw new AccountError(409, 'User is no longer active.')
            db.prepare("INSERT INTO config (key, value) VALUES ('mcp_user', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(body.userId)
            return { userId: body.userId, enabled: true, token: result.token }
          })
          mcpQueue = change
          sendJson(response, 200, await change)
        } else if (pathname === '/api/admin/users' && method === 'GET') {
          const users = db.prepare('SELECT id, username, role, disabled FROM users ORDER BY username').all().map(publicUser)
          sendJson(response, 200, { users })
        } else if (pathname === '/api/admin/users' && method === 'POST') {
          const body = await readJson(request)
          validateUsername(body.username)
          validatePassword(body.password)
          validateRole(body.role)
          if (db.prepare('SELECT id FROM users WHERE username = ? COLLATE NOCASE').get(body.username)) {
            throw new AccountError(409, 'Username already exists.')
          }
          const id = randomUUID()
          const passwordHash = await hashPassword(body.password)
          try {
            db.prepare('INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, ?, ?)').run(
              id, body.username, passwordHash, body.role,
            )
          } catch (error) {
            if (db.prepare('SELECT id FROM users WHERE username = ? COLLATE NOCASE').get(body.username)) {
              throw new AccountError(409, 'Username already exists.')
            }
            throw error
          }
          sendJson(response, 201, { user: { id, username: body.username, role: body.role, disabled: false } })
        } else {
          const id = pathname.slice('/api/admin/users/'.length)
          if (!/^[a-f0-9-]{36}$/.test(id)) throw new AccountError(404, 'User not found.')
          const target = db.prepare('SELECT * FROM users WHERE id = ?').get(id)
          if (!target) throw new AccountError(404, 'User not found.')
          if (method === 'DELETE') {
            if (id === user.id) throw new AccountError(400, 'You cannot delete your own account.')
            if (target.role === 'admin' && !target.disabled &&
                db.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND disabled = 0").get().count <= 1) {
              throw new AccountError(400, 'At least one active administrator is required.')
            }
            clearMcpUser(id)
            db.prepare('DELETE FROM users WHERE id = ?').run(id)
            stores.delete(id)
            sendEmpty(response, 204)
          } else if (method === 'PATCH') {
            const body = await readJson(request)
            const username = body.username ?? target.username
            const role = body.role ?? target.role
            const disabled = body.disabled ?? Boolean(target.disabled)
            validateUsername(username)
            validateRole(role)
            if (typeof disabled !== 'boolean') throw new AccountError(400, 'Invalid account status.')
            if (body.password !== undefined) validatePassword(body.password)
            if (id === user.id && (disabled || role !== 'admin')) {
              throw new AccountError(400, 'You cannot disable or demote your own account.')
            }
            const duplicate = db.prepare('SELECT id FROM users WHERE username = ? COLLATE NOCASE AND id <> ?').get(username, id)
            if (duplicate) throw new AccountError(409, 'Username already exists.')
            const passwordHash = body.password === undefined ? target.password_hash : await hashPassword(body.password)
            db.prepare('UPDATE users SET username = ?, role = ?, disabled = ?, password_hash = ? WHERE id = ?').run(
              username, role, Number(disabled), passwordHash, id,
            )
            if (disabled) clearMcpUser(id)
            if (body.password !== undefined || disabled) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id)
            sendJson(response, 200, { user: { id, username, role, disabled } })
          } else {
            throw new AccountError(405, 'Method not allowed.')
          }
        }
      }
    } catch (error) {
      if (error instanceof AccountError) sendJson(response, error.status, { error: error.message })
      else {
        console.error('Account request failed:', error)
        sendJson(response, 500, { error: 'Account request failed.' })
      }
    }
    return true
  }

  const collaboration = createCollaboration({ db, getStorage })
  return { handle, getUser, getStorage, getMcpUser, checkOrigin, collaboration, close: () => db.close() }
}

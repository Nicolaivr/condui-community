import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { authRequest, AuthRequestError, forgetSessionUser, getSessionUserId, installSessionFetch, rememberSessionUser, setMultiUserMode, validSession } from '../communityAuth.ts'

const originalFetch = globalThis.fetch
const data = new Map()
globalThis.sessionStorage = {
  getItem: key => data.get(key) ?? null,
  setItem: (key, value) => data.set(key, value),
  removeItem: key => data.delete(key),
}
afterEach(() => { globalThis.fetch = originalFetch; data.clear() })

test('validates disabled and signed-in sessions and rejects malformed successes', () => {
  assert.equal(validSession({ multiUser: false }), true)
  assert.equal(validSession({ multiUser: true, user: { id: '1', username: 'admin', role: 'admin' } }), true)
  for (const body of [null, {}, { multiUser: true }, { multiUser: true, user: { id: '1', username: 'a', role: 'root' } }]) {
    assert.equal(validSession(body), false)
  }
})

test('sends JSON requests with same-origin credentials and handles empty logout', async () => {
  rememberSessionUser('account-a')
  globalThis.fetch = async (path, options) => {
    assert.equal(path, '/api/auth/logout')
    assert.equal(options.credentials, 'same-origin')
    assert.equal(options.method, 'POST')
    assert.equal(options.cache, 'no-store')
    assert.equal(options.headers.get('X-Condui-User'), 'account-a')
    return new Response(null, { status: 204 })
  }
  assert.equal(await authRequest('/api/auth/logout', { method: 'POST' }), null)
})

test('admin requests use the per-tab user and logout cleanup removes it', async () => {
  rememberSessionUser('account-a')
  rememberSessionUser('account-b')
  globalThis.fetch = async (_path, options) => {
    assert.equal(options.headers.get('X-Condui-User'), 'account-b')
    return Response.json({ users: [] })
  }
  await authRequest('/api/admin/users')
  forgetSessionUser()
  assert.throws(getSessionUserId, /Session user is unavailable/)
  await assert.rejects(authRequest('/api/admin/users'), /Session user is unavailable/)
})

test('protected same-origin API fetches retain the pinned tab user', async () => {
  const seen = []
  globalThis.window = {
    location: { href: 'https://app.example/en', origin: 'https://app.example' },
    fetch: async (input, init) => { seen.push([input, init]); return new Response(null, { status: 204 }) },
  }
  rememberSessionUser('tab-user')
  setMultiUserMode(true)
  installSessionFetch()
  await window.fetch('/api/storage/projects', { headers: { 'X-Existing': 'yes' } })
  assert.equal(seen[0][1].headers.get('X-Condui-User'), 'tab-user')
  assert.equal(seen[0][1].headers.get('X-Existing'), 'yes')
  await window.fetch('/api/auth/session')
  await window.fetch('https://other.example/api/storage')
  assert.equal(seen[1][1], undefined)
  assert.equal(seen[2][1], undefined)
  setMultiUserMode(false)
  delete globalThis.window
})

test('preserves server errors and does not swallow network errors', async () => {
  globalThis.fetch = async () => Response.json({ error: 'Session expired' }, { status: 401 })
  await assert.rejects(authRequest('/api/auth/session'), error => error instanceof AuthRequestError && error.status === 401 && error.message === 'Session expired')
  globalThis.fetch = async () => { throw new TypeError('Network failure') }
  await assert.rejects(authRequest('/api/auth/session'), /Network failure/)
})

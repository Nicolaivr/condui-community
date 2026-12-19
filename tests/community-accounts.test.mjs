import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'

async function unusedPort() {
  const server = createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  return port
}

test('multi-user accounts isolate projects and limit MCP to the selected user', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'condui-accounts-test-'))
  await mkdir(join(data, 'projects'))
  const legacy = { project: { id: 'legacy', name: 'Existing project' } }
  await writeFile(join(data, 'projects', 'legacy.json'), JSON.stringify(legacy))
  const port = await unusedPort()
  const origin = `http://127.0.0.1:${port}`
  const child = spawn(process.execPath, ['apps/app/community/server.mjs'], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      CONDUI_DATA_DIR: data,
      CONDUI_MULTI_USER: 'true',
      CONDUI_ADMIN_USERNAME: 'admin',
      CONDUI_ADMIN_PASSWORD: 'a-long-admin-password',
      CONDUI_PUBLIC_ORIGIN: origin,
      CONDUI_PASSWORD: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let logs = ''
  child.stdout.on('data', (chunk) => { logs += chunk })
  child.stderr.on('data', (chunk) => { logs += chunk })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      await once(child, 'exit')
    }
    await rm(data, { recursive: true, force: true })
  })
  let ready = false
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) break
    try {
      ready = (await fetch(`${origin}/healthz`)).ok
      if (ready) break
    } catch {}
    await delay(50)
  }
  assert.ok(ready, `Server failed to start: ${logs}`)

  const identities = new Map()
  async function request(path, { method = 'GET', body, cookie, requestOrigin = origin, token, headers = {} } = {}) {
    if (method !== 'GET') headers.Origin = requestOrigin
    if (cookie) headers.Cookie = cookie
    if (cookie && identities.has(cookie) && !headers['X-Condui-User']) headers['X-Condui-User'] = identities.get(cookie)
    if (token) headers.Authorization = `Bearer ${token}`
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    const response = await fetch(`${origin}${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    let json
    try { json = JSON.parse(text) } catch { json = null }
    return { status: response.status, cookie: response.headers.get('set-cookie')?.split(';')[0], session: response.headers.get('mcp-session-id'), json, text }
  }

  assert.equal((await request('/api/storage/projects')).status, 401)
  assert.equal((await request('/api/auth/login', {
    method: 'POST', requestOrigin: 'https://other.example',
    body: { username: 'admin', password: 'a-long-admin-password' },
  })).status, 403)
  const admin = await request('/api/auth/login', {
    method: 'POST', body: { username: 'admin', password: 'a-long-admin-password' },
  })
  assert.equal(admin.status, 200)
  assert.ok(admin.cookie)
  const adminCookie = admin.cookie
  identities.set(adminCookie, admin.json.user.id)
  const adminProjects = await request('/api/storage/projects', { cookie: adminCookie })
  assert.deepEqual(adminProjects.json.projects.map((project) => project.id), ['legacy'])
  assert.deepEqual(JSON.parse(await readFile(join(data, 'projects', 'legacy.json'), 'utf8')), legacy)

  const created = await request('/api/admin/users', {
    method: 'POST', cookie: adminCookie,
    body: { username: 'alice', password: 'alice-long-password', role: 'user' },
  })
  assert.equal(created.status, 201)
  const aliceId = created.json.user.id
  const aliceLogin = await request('/api/auth/login', {
    method: 'POST', body: { username: 'alice', password: 'alice-long-password' },
  })
  assert.equal(aliceLogin.status, 200)
  const aliceCookie = aliceLogin.cookie
  identities.set(aliceCookie, aliceId)
  assert.equal((await request('/api/storage/projects', {
    cookie: aliceCookie, headers: { 'X-Condui-User': admin.json.user.id },
  })).status, 409)
  assert.deepEqual((await request('/api/storage/projects', { cookie: aliceCookie })).json.projects, [])
  assert.equal((await request('/api/storage/projects/legacy', { cookie: aliceCookie })).status, 404)
  assert.equal((await request('/api/admin/users', { cookie: aliceCookie })).status, 403)
  assert.equal((await request('/api/storage/settings/editorPreferences', {
    method: 'PUT', cookie: aliceCookie, body: { value: { language: 'fr' } },
  })).status, 200)
  assert.equal((await request('/api/storage/settings/editorPreferences', { cookie: adminCookie })).status, 404)

  const aliceProject = { project: { id: 'alice-project', name: 'Alice project' } }
  assert.equal((await request('/api/storage/projects/alice-project', {
    method: 'PUT', cookie: aliceCookie, body: { project: aliceProject },
  })).status, 200)
  assert.equal((await request('/api/storage/projects/alice-project', { cookie: adminCookie })).status, 404)
  assert.equal((await request('/api/mcp/settings', { cookie: aliceCookie })).json.available, false)
  assert.equal((await request('/api/admin/mcp', { method: 'POST', cookie: aliceCookie, body: { userId: aliceId } })).status, 403)
  const mcp = await request('/api/admin/mcp', { method: 'POST', cookie: adminCookie, body: { userId: aliceId } })
  assert.equal(mcp.status, 200)
  assert.equal(mcp.json.userId, aliceId)
  assert.ok(mcp.json.token)
  assert.equal((await request('/api/admin/mcp', { cookie: adminCookie })).json.userId, aliceId)
  const initialization = {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
  }
  const mcpHeaders = { Accept: 'application/json, text/event-stream' }
  const enabled = await request('/mcp', { method: 'POST', token: mcp.json.token, body: initialization, headers: mcpHeaders })
  assert.equal(enabled.status, 200, enabled.text)
  assert.ok(enabled.session)
  const list = await request('/mcp', {
    method: 'POST', token: mcp.json.token,
    headers: { ...mcpHeaders, 'Mcp-Session-Id': enabled.session },
    body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_projects', arguments: {} } },
  })
  assert.equal(list.status, 200, list.text)
  assert.match(list.text, /alice-project/)
  assert.doesNotMatch(list.text, /legacy/)
  const bob = await request('/api/admin/users', {
    method: 'POST', cookie: adminCookie,
    body: { username: 'bob', password: 'bob-long-password', role: 'user' },
  })
  assert.equal(bob.status, 201)
  const bobId = bob.json.user.id
  const bobLogin = await request('/api/auth/login', {
    method: 'POST', body: { username: 'bob', password: 'bob-long-password' },
  })
  identities.set(bobLogin.cookie, bobId)
  const bobCookie = bobLogin.cookie
  const sharesPath = '/api/collaboration/projects/legacy/shares'
  const lockPath = '/api/collaboration/projects/legacy/lock'
  assert.equal((await request(sharesPath, {
    method: 'POST', cookie: aliceCookie, body: { userId: bobId, share: true },
  })).status, 404)
  assert.equal((await request(sharesPath, {
    method: 'POST', cookie: adminCookie, body: { userId: aliceId, share: true },
  })).status, 200)
  assert.equal((await request(sharesPath, {
    method: 'POST', cookie: aliceCookie, body: { userId: bobId, share: true },
  })).status, 200)
  assert.deepEqual((await request('/api/storage/projects', { cookie: bobCookie })).json.projects.map((item) => item.id), ['legacy'])
  const [adminLock, aliceLock] = await Promise.all([
    request(lockPath, { method: 'POST', cookie: adminCookie, body: {} }),
    request(lockPath, { method: 'POST', cookie: aliceCookie, body: {} }),
  ])
  assert.equal([adminLock, aliceLock].filter((result) => result.json.mine).length, 1)
  const winnerCookie = adminLock.json.mine ? adminCookie : aliceCookie
  const loserCookie = adminLock.json.mine ? aliceCookie : adminCookie
  const lease = adminLock.json.mine ? adminLock.json : aliceLock.json
  assert.ok(lease.token)
  assert.ok((adminLock.json.mine ? aliceLock : adminLock).json.editor)
  const base = (await request('/api/storage/projects/legacy', { cookie: loserCookie })).json.metadata.revision
  assert.equal((await request('/api/storage/projects/legacy', {
    method: 'PUT', cookie: loserCookie, body: { project: legacy, baseRevision: base, force: true },
  })).status, 423)
  assert.equal((await request('/api/storage/projects/legacy', { method: 'DELETE', cookie: bobCookie })).status, 423)
  assert.equal((await request('/api/storage/projects/legacy', {
    method: 'PUT', cookie: winnerCookie, headers: { 'X-Condui-Project-Lock': lease.token },
    body: { project: legacy, baseRevision: base },
  })).status, 200)
  assert.equal((await request(lockPath, {
    method: 'DELETE', cookie: loserCookie, headers: { 'X-Condui-Project-Lock': lease.token },
  })).status, 200)
  assert.equal((await request(lockPath, { method: 'POST', cookie: loserCookie, body: {} })).json.mine, false)
  assert.equal((await request(lockPath, {
    method: 'DELETE', cookie: winnerCookie, headers: { 'X-Condui-Project-Lock': lease.token },
  })).status, 200)
  const aliceLease = await request(lockPath, { method: 'POST', cookie: aliceCookie, body: {} })
  assert.equal(aliceLease.json.mine, true)
  assert.equal((await request(sharesPath, {
    method: 'POST', cookie: bobCookie, body: { userId: aliceId, share: false },
  })).status, 200)
  assert.equal((await request('/api/storage/projects/legacy', { cookie: aliceCookie })).status, 404)
  assert.equal((await request('/api/storage/projects/legacy', {
    method: 'PUT', cookie: aliceCookie, headers: { 'X-Condui-Project-Lock': aliceLease.json.token },
    body: { project: legacy, baseRevision: base + 1 },
  })).status, 404)
  assert.equal((await request('/api/storage/projects/legacy', { method: 'DELETE', cookie: bobCookie })).status, 204)
  assert.equal((await request('/api/storage/projects/legacy', { cookie: adminCookie })).status, 404)
  const switched = await request('/api/admin/mcp', {
    method: 'POST', cookie: adminCookie, body: { userId: admin.json.user.id },
  })
  assert.equal(switched.status, 200)
  assert.ok(switched.json.token)
  assert.equal((await request('/mcp', {
    method: 'POST', token: mcp.json.token, body: initialization, headers: mcpHeaders,
  })).status, 401)
  const reselected = await request('/api/admin/mcp', {
    method: 'POST', cookie: adminCookie, body: { userId: aliceId },
  })
  assert.equal(reselected.status, 200)
  assert.notEqual(reselected.json.token, mcp.json.token)
  assert.equal((await request('/mcp', {
    method: 'POST', token: mcp.json.token, body: initialization, headers: mcpHeaders,
  })).status, 401)
  assert.equal((await request('/api/admin/users/' + aliceId, {
    method: 'PATCH', cookie: adminCookie, body: { disabled: true },
  })).status, 200)
  assert.equal((await request('/api/storage/projects', { cookie: aliceCookie })).status, 401)
  assert.equal((await request('/mcp', { method: 'POST', token: mcp.json.token, body: initialization })).status, 404)
  assert.equal((await request('/api/admin/mcp', { cookie: adminCookie })).json.enabled, false)
  assert.equal((await request('/api/admin/users/' + admin.json.user.id, {
    method: 'DELETE', cookie: adminCookie,
  })).status, 400)
})

test('single-user mode keeps existing network access and server storage', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'condui-single-user-test-'))
  const port = await unusedPort()
  const origin = `http://127.0.0.1:${port}`
  const child = spawn(process.execPath, ['apps/app/community/server.mjs'], {
    env: {
      ...process.env, HOST: '127.0.0.1', PORT: String(port), CONDUI_DATA_DIR: data,
      CONDUI_MULTI_USER: '', CONDUI_PASSWORD: '',
    },
    stdio: 'ignore',
  })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      await once(child, 'exit')
    }
    await rm(data, { recursive: true, force: true })
  })
  let ready = false
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) break
    try {
      ready = (await fetch(`${origin}/healthz`)).ok
      if (ready) break
    } catch {}
    await delay(50)
  }
  assert.ok(ready, 'Single-user server failed to start.')
  assert.deepEqual(await (await fetch(`${origin}/api/auth/session`)).json(), { multiUser: false })
  assert.deepEqual(await (await fetch(`${origin}/api/storage`)).json(), { enabled: true, multiUser: false })
})

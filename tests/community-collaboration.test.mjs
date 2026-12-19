import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createCollaboration } from '../apps/app/community/collaboration.mjs'
import { StorageError } from '../apps/app/community/storage.mjs'

test('leases expire and block MCP and stale writers', async () => {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, disabled INTEGER)')
  const owner = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', username: 'owner' }
  const guest = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', username: 'guest' }
  for (const user of [owner, guest]) db.prepare('INSERT INTO users VALUES (?, ?, 0)').run(user.id, user.username)
  let time = 1000
  let revision = 1
  const stores = new Map()
  function getStorage(user) {
    if (!stores.has(user.id)) stores.set(user.id, {
      async getProjectMetadata(id) {
        if (user.id !== owner.id || id !== 'doc') throw new StorageError(404, 'Project not found.')
        return { id, revision }
      },
      async putProject() { return { revision: ++revision } },
    })
    return stores.get(user.id)
  }
  const collaboration = createCollaboration({ db, getStorage, now: () => time })
  async function call(user, action, method, body, token) {
    const request = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
    request.method = method
    request.headers = { 'content-type': 'application/json', ...(token ? { 'x-condui-project-lock': token } : {}) }
    let status
    let result
    const response = {
      writeHead(value) { status = value },
      end(value) { result = JSON.parse(value) },
    }
    await collaboration.handle(request, response, `/api/collaboration/projects/doc/${action}`, user)
    return { status, body: result }
  }
  assert.equal((await call(owner, 'shares', 'POST', { userId: guest.id, share: true })).status, 200)
  const lock = await call(owner, 'lock', 'POST', {})
  assert.equal(lock.body.mine, true)
  await assert.rejects(
    collaboration.forUser(owner, null, { mcp: true }).putProject('doc', { baseRevision: 1 }),
    (error) => error instanceof StorageError && error.statusCode === 423,
  )
  const ownerStore = collaboration.forUser(owner, { headers: { 'x-condui-project-lock': lock.body.token } })
  assert.equal((await ownerStore.putProject('doc', { baseRevision: 1 })).revision, 2)
  time += 90_001
  await assert.rejects(ownerStore.putProject('doc', { baseRevision: 2 }), (error) => error.statusCode === 423)
  assert.equal((await call(owner, 'lock', 'POST', {}, lock.body.token)).body.reason, 'expired')
  assert.equal((await collaboration.forUser(owner, null, { mcp: true }).putProject('doc', { baseRevision: 2 })).revision, 3)
  const guestLock = await call(guest, 'lock', 'POST', {})
  assert.equal(guestLock.body.mine, true)
  await call(owner, 'lock', 'DELETE', undefined, lock.body.token)
  assert.equal((await call(owner, 'lock', 'GET')).body.editor, 'guest')
  db.close()
})

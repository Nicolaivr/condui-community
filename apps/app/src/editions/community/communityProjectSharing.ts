import { getSessionUserId } from './communityAuth'

export type CollaborationUser = { id: string; username: string }
export type ProjectLock = { editing: boolean; editor: string | null; mine: boolean; token?: string; leaseMs?: number; reason?: 'expired' }

const tokens = new Map<string, string>()
const pendingLocks = new Map<string, Promise<ProjectLock>>()
const retainCounts = new Map<string, number>()
const projectUrl = (id: string, action: string) => `/api/collaboration/projects/${encodeURIComponent(id)}/${action}`

export function projectLockToken(id: string): string | undefined {
  return tokens.get(id)
}

async function request<T>(url: string, init: RequestInit = {}, projectId?: string): Promise<T> {
  const headers = new Headers(init.headers)
  headers.set('Accept', 'application/json')
  headers.set('X-Condui-User', getSessionUserId())
  if (init.body) headers.set('Content-Type', 'application/json')
  const token = projectId ? tokens.get(projectId) : undefined
  if (token) headers.set('X-Condui-Project-Lock', token)
  const response = await fetch(url, { ...init, headers, cache: 'no-store' })
  const body: unknown = await response.json()
  if (!response.ok) {
    const error = body && typeof body === 'object' && 'error' in body && typeof body.error === 'string'
      ? body.error : `Request failed (${response.status}).`
    throw new Error(error)
  }
  return body as T
}

export function acquireProjectLock(id: string): Promise<ProjectLock> {
  const pending = pendingLocks.get(id)
  if (pending) return pending
  const task = request<ProjectLock>(projectUrl(id, 'lock'), { method: 'POST', body: '{}' }, id)
    .then((result) => {
      if (result.mine && result.token) tokens.set(id, result.token)
      else tokens.delete(id)
      return result
    })
    .finally(() => pendingLocks.delete(id))
  pendingLocks.set(id, task)
  return task
}

export async function releaseProjectLock(id: string): Promise<void> {
  await pendingLocks.get(id)?.catch(() => undefined)
  if (!tokens.has(id)) return
  try {
    await request(projectUrl(id, 'lock'), { method: 'DELETE', keepalive: true }, id)
  } finally {
    tokens.delete(id)
  }
}

export function retainProjectLock(id: string): () => void {
  retainCounts.set(id, (retainCounts.get(id) ?? 0) + 1)
  return () => {
    const remaining = (retainCounts.get(id) ?? 1) - 1
    if (remaining > 0) retainCounts.set(id, remaining)
    else {
      retainCounts.delete(id)
      window.setTimeout(() => {
        if (!retainCounts.has(id)) {
          void releaseProjectLock(id).catch((error: unknown) => console.error('Failed to release project lock:', error))
        }
      }, 250)
    }
  }
}

export function listCollaborationUsers(): Promise<{ users: CollaborationUser[] }> {
  return request('/api/collaboration/users')
}

export function listProjectShares(id: string): Promise<{ shares: CollaborationUser[]; ownerId: string }> {
  return request(projectUrl(id, 'shares'))
}

export function setProjectShare(id: string, userId: string, share: boolean): Promise<{ ok: boolean }> {
  return request(projectUrl(id, 'shares'), { method: 'POST', body: JSON.stringify({ userId, share }) })
}

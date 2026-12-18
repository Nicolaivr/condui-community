export type CommunityRole = 'user' | 'admin'
export type CommunityUser = { id: string; username: string; role: CommunityRole }
export type ManagedUser = CommunityUser & { disabled: boolean }
export type CommunitySession = { multiUser: false } | { multiUser: true; user: CommunityUser }

let multiUser = false
export function setMultiUserMode(value: boolean) { multiUser = value }
export function isMultiUserMode() { return multiUser }
let offlineSingleUser = false
export function setOfflineSingleUser(value: boolean) { offlineSingleUser = value }
export function isOfflineSingleUser() { return offlineSingleUser }

export const SESSION_USER_KEY = 'condui:session-user-id'
export function rememberSessionUser(id: string) { sessionStorage.setItem(SESSION_USER_KEY, id) }
export function forgetSessionUser() { sessionStorage.removeItem(SESSION_USER_KEY) }
export function getSessionUserId(): string {
  const id = sessionStorage.getItem(SESSION_USER_KEY)
  if (!id) throw new Error('Session user is unavailable. Reload the page and sign in again.')
  return id
}

let fetchInstalled = false
export function installSessionFetch() {
  if (fetchInstalled) return
  const originalFetch = window.fetch.bind(window)
  window.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href)
    if (!isMultiUserMode() || url.origin !== window.location.origin || !url.pathname.startsWith('/api/') ||
      url.pathname === '/api/auth/session' || url.pathname === '/api/auth/login') {
      return originalFetch(input, init)
    }
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    headers.set('X-Condui-User', getSessionUserId())
    return originalFetch(input, { ...init, headers })
  }
  fetchInstalled = true
}

export class AuthRequestError extends Error {
  readonly status: number
  constructor(message: string, status: number) { super(message); this.status = status }
}

export async function authRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers)
  headers.set('Accept', 'application/json')
  if (init.body) headers.set('Content-Type', 'application/json')
  if (path.startsWith('/api/admin/') || path === '/api/auth/logout') {
    headers.set('X-Condui-User', getSessionUserId())
  }
  const response = await fetch(path, {
    ...init,
    credentials: 'same-origin',
    cache: 'no-store',
    headers,
  })
  const body: unknown = response.status === 204 ? null : await response.json().catch(() => null)
  if (!response.ok) {
    const message = body && typeof body === 'object' && 'error' in body && typeof body.error === 'string'
      ? body.error : `HTTP ${response.status}`
    throw new AuthRequestError(message, response.status)
  }
  return body as T
}

export function validSession(value: unknown): value is CommunitySession {
  if (!value || typeof value !== 'object' || !('multiUser' in value)) return false
  if (value.multiUser === false) return true
  if (value.multiUser !== true || !('user' in value) || !value.user || typeof value.user !== 'object') return false
  const user = value.user as Record<string, unknown>
  return typeof user.id === 'string' && typeof user.username === 'string' && (user.role === 'user' || user.role === 'admin')
}

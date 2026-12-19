/**
 * Client for the optional Community server storage (`apps/app/community/storage.mjs`). The server
 * enables it when a data folder is mapped; otherwise every call site keeps using browser storage.
 */
import { isOfflineSingleUser } from './communityAuth'
import { projectLockToken } from './communityProjectSharing'

export interface ServerProjectMetadata {
  id: string
  name: string
  createdAt: string
  updatedAt: string
  lastOpened?: string
  revision: number
  ownerName?: string | null
}

export const SERVER_STORAGE_CONFLICT_EVENT = 'condui-community:storage-conflict'

export type ServerStorageConflictDetail = { projectId: string }

export class ServerStorageConflictError extends Error {
  constructor(readonly projectId: string) {
    super('The project was changed on another device.')
    this.name = 'ServerStorageConflictError'
  }
}

const API_ROOT = '/api/storage'

let storageModePromise: Promise<{ enabled: boolean; multiUser: boolean }> | null = null
// Revision of each project as this browser last read or wrote it; saves are rejected when the
// server holds a newer one, so two devices cannot silently overwrite each other.
const knownRevisions = new Map<string, number>()
const conflictedProjects = new Set<string>()
const forcedProjects = new Set<string>()
const savingProjects = new Map<string, number>()

function sessionHeaders(): Record<string, string> {
  const userId = typeof window === 'undefined' ? null : window.sessionStorage.getItem('condui:session-user-id')
  return userId ? { 'X-Condui-User': userId } : {}
}

function getStorageMode(): Promise<{ enabled: boolean; multiUser: boolean }> {
  storageModePromise ??= fetch(API_ROOT, { cache: 'no-store', headers: { Accept: 'application/json', ...sessionHeaders() } })
    .catch((error: unknown) => {
      if (error instanceof TypeError && isOfflineSingleUser()) return null
      throw error
    })
    .then(async (response) => {
      if (!response) return { enabled: false, multiUser: false }
      if (!response.ok) throw new Error(`Server storage check failed (${response.status}).`)
      const body = (await response.json()) as { enabled?: unknown; multiUser?: unknown } | null
      if (!body || typeof body.enabled !== 'boolean') throw new Error('Invalid server storage response.')
      return { enabled: body.enabled === true, multiUser: body.multiUser === true }
    })
    .catch((error: unknown) => {
      storageModePromise = null
      throw error
    })
  return storageModePromise
}

export async function isServerStorageEnabled(): Promise<boolean> {
  return (await getStorageMode()).enabled
}

export async function isMultiUserModeEnabled(): Promise<boolean> {
  return (await getStorageMode()).multiUser
}

export function resetServerStorageStateForTests(): void {
  storageModePromise = null
  knownRevisions.clear()
  conflictedProjects.clear()
  forcedProjects.clear()
  savingProjects.clear()
}

async function request<T>(path: string, init?: RequestInit, projectId?: string): Promise<{ status: number; body: T }> {
  const lockToken = projectId ? projectLockToken(projectId) : undefined
  const response = await fetch(`${API_ROOT}${path}`, {
    cache: 'no-store',
    ...init,
    headers: { Accept: 'application/json', ...sessionHeaders(), ...(lockToken ? { 'X-Condui-Project-Lock': lockToken } : {}), ...(init?.body ? { 'Content-Type': 'application/json' } : {}) },
  })
  const text = response.status === 204 ? '' : await response.text()
  const body = (text ? JSON.parse(text) : null) as T
  if ((body as { code?: string } | null)?.code === 'SESSION_CHANGED') {
    throw new Error('Your session changed in another tab. Reload this tab before continuing.')
  }
  if (!response.ok && response.status !== 404 && response.status !== 409) {
    const message = (body as { error?: string } | null)?.error ?? `Server storage failed (${response.status}).`
    throw new Error(message)
  }
  return { status: response.status, body }
}

const projectPath = (id: string) => `/projects/${encodeURIComponent(id)}`

export async function listServerProjects(): Promise<ServerProjectMetadata[]> {
  const { body } = await request<{ projects: ServerProjectMetadata[] }>('/projects')
  return body.projects
}

export async function getServerProject(
  id: string,
  options: { touch?: boolean } = {},
): Promise<{ project: unknown; metadata: ServerProjectMetadata } | undefined> {
  const { status, body } = await request<{ project: unknown; metadata: ServerProjectMetadata }>(
    `${projectPath(id)}${options.touch ? '?touch=1' : ''}`,
  )
  if (status === 404) return undefined
  trackServerRevision(id, body.metadata.revision)
  return body
}

/** Bases later saves on this revision; restores an earlier one when a loaded version is discarded. */
export function trackServerRevision(id: string, revision: number): void {
  knownRevisions.set(id, revision)
  conflictedProjects.delete(id)
}

/**
 * Saves a project. A new project (no known revision) may not replace an existing one; an open
 * project may only replace the revision it was loaded from, unless the user chose to overwrite.
 */
export async function putServerProject(
  id: string,
  project: unknown,
  options: { lastOpened?: string; createOnly?: boolean } = {},
): Promise<ServerProjectMetadata> {
  if (conflictedProjects.has(id)) throw new ServerStorageConflictError(id)
  const force = forcedProjects.has(id) && !options.createOnly
  savingProjects.set(id, (savingProjects.get(id) ?? 0) + 1)
  let response: { status: number; body: { metadata: ServerProjectMetadata } }
  try {
    response = await request<{ metadata: ServerProjectMetadata }>(projectPath(id), {
      method: 'PUT',
      body: JSON.stringify({
        project,
        baseRevision: options.createOnly ? null : (knownRevisions.get(id) ?? null),
        force,
        lastOpened: options.lastOpened,
      }),
    }, id)
  } finally {
    const remaining = (savingProjects.get(id) ?? 1) - 1
    if (remaining > 0) savingProjects.set(id, remaining)
    else savingProjects.delete(id)
  }
  const { status, body } = response
  if (status === 409) {
    if (!options.createOnly) {
      conflictedProjects.add(id)
      window.dispatchEvent(
        new CustomEvent<ServerStorageConflictDetail>(SERVER_STORAGE_CONFLICT_EVENT, { detail: { projectId: id } }),
      )
    }
    throw new ServerStorageConflictError(id)
  }
  forcedProjects.delete(id)
  knownRevisions.set(id, body.metadata.revision)
  return body.metadata
}

/** The project's current revision on the server, without loading the project. */
export async function getServerProjectRevision(id: string): Promise<number | undefined> {
  const { status, body } = await request<{ metadata: ServerProjectMetadata }>(`${projectPath(id)}/metadata`)
  return status === 404 ? undefined : body.metadata.revision
}

/** Revision this browser last read or wrote, and whether it is writing one right now. */
export function getKnownServerRevision(id: string): number | undefined {
  return knownRevisions.get(id)
}

export function isServerProjectSaving(id: string): boolean {
  return savingProjects.has(id)
}

/** Lets the next save replace the newer version on the server. */
export function overwriteServerProjectOnNextSave(id: string): void {
  conflictedProjects.delete(id)
  forcedProjects.add(id)
}

export async function deleteServerProject(id: string): Promise<void> {
  await request(projectPath(id), { method: 'DELETE' }, id)
  knownRevisions.delete(id)
  conflictedProjects.delete(id)
  forcedProjects.delete(id)
}

export async function getServerSetting<T>(key: string): Promise<T | undefined> {
  const { status, body } = await request<{ value: T }>(`/settings/${encodeURIComponent(key)}`)
  return status === 404 ? undefined : body.value
}

export async function putServerSetting(key: string, value: unknown): Promise<void> {
  await request(`/settings/${encodeURIComponent(key)}`, { method: 'PUT', body: JSON.stringify({ value }) })
}

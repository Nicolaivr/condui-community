import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { authRequest, type ManagedUser } from './communityAuth'

type McpState = { userId: string | null; enabled: boolean }
const button = 'rounded bg-sky-700 px-4 py-2 font-semibold text-white hover:bg-sky-800 disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600'
function validState(value: unknown): value is McpState {
  if (!value || typeof value !== 'object') return false
  const state = value as Record<string, unknown>
  return (typeof state.userId === 'string' || state.userId === null) && typeof state.enabled === 'boolean'
}
export function CommunityAdminMcp({ users, usersLoading, usersRevision }: { users: ManagedUser[]; usersLoading: boolean; usersRevision: number }) {
  const { t } = useTranslation()
  const [state, setState] = useState<McpState | null>(null)
  const [selection, setSelection] = useState('')
  const [token, setToken] = useState('')
  const [error, setError] = useState('')
  const [copyStatus, setCopyStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let active = true
    setToken('')
    void authRequest<unknown>('/api/admin/mcp').then(result => {
      if (!validState(result)) throw new Error(t('multiUser.invalidResponse'))
      if (active) { setState(result); setSelection(result.userId ?? ''); setError('') }
    }).catch(e => { if (active) setError(e instanceof Error ? e.message : String(e)) })
    return () => { active = false }
  }, [attempt, t, usersRevision])
  async function change(userId: string | null) {
    setBusy(true); setError(''); setToken(''); setCopyStatus('')
    try {
      const result = await authRequest<unknown>('/api/admin/mcp', { method: 'POST', body: JSON.stringify({ userId }) })
      if (!validState(result)) throw new Error(t('multiUser.invalidResponse'))
      setState(result); setSelection(result.userId ?? '')
      if ('token' in result && typeof result.token === 'string') setToken(result.token)
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) } finally { setBusy(false) }
  }
  const activeUsers = users.filter(user => !user.disabled)
  return <section className="space-y-3 rounded-lg bg-white p-4 shadow dark:bg-slate-900" aria-labelledby="admin-mcp-title">
    <h2 id="admin-mcp-title" className="text-lg font-semibold">{t('multiUser.mcpTitle')}</h2>
    <p>{t('multiUser.mcpWarning')}</p>
    {error && <p role="alert" className="text-red-700 dark:text-red-300">{error}</p>}
    {!state ? <button className={button} onClick={() => setAttempt(a => a + 1)}>{t('multiUser.retry')}</button> : <>
      <p>{state.enabled ? t('multiUser.mcpEnabled', { username: users.find(user => user.id === state.userId)?.username ?? state.userId }) : t('multiUser.mcpDisabled')}</p>
      <label className="block space-y-1"><span>{t('multiUser.mcpUser')}</span><select className="block w-full rounded border border-slate-400 bg-white px-3 py-2 text-slate-900 dark:border-slate-600 dark:bg-slate-800 dark:text-white" value={activeUsers.some(user => user.id === selection) ? selection : ''} onChange={e => setSelection(e.target.value)} disabled={busy || usersLoading}><option value="">{t('multiUser.mcpChoose')}</option>{activeUsers.map(user => <option key={user.id} value={user.id}>{user.username}</option>)}</select></label>
      <div className="flex flex-wrap gap-2"><button className={button} disabled={busy || usersLoading || !activeUsers.some(user => user.id === selection)} onClick={() => void change(selection)}>{t('multiUser.mcpSet')}</button><button className={button} disabled={busy || !state.enabled} onClick={() => void change(null)}>{t('multiUser.mcpDisable')}</button></div>
      {token && <div className="space-y-2"><p>{t('multiUser.mcpTokenOnce')}</p><code className="block break-all">{token}</code><button className={button} onClick={() => { void (async () => { try { await navigator.clipboard.writeText(token); setCopyStatus(t('multiUser.mcpCopied')) } catch { setCopyStatus(t('multiUser.mcpCopyFailed')) } })() }}>{t('multiUser.mcpCopy')}</button><p role="status">{copyStatus}</p></div>}
    </>}
  </section>
}

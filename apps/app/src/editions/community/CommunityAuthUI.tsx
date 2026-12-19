import { createContext, useContext, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocalizedNavigate } from '@/hooks/useLocalizedNavigate'
import { isServerStorageEnabled } from './communityServerStorage'
import { authRequest, AuthRequestError, forgetSessionUser, installSessionFetch, rememberSessionUser, setMultiUserMode, setOfflineSingleUser, validSession, type CommunitySession, type CommunityUser, type ManagedUser } from './communityAuth'
import { CommunityAdminMcp } from './CommunityAdminMcp'
import { resetMultiUserEditorPreferences } from './communityEditorPreferences'
import { useLibraryStore } from '@/stores/libraryStore'
import { ConduiLogo } from '@/components/branding/ConduiLogo'
import { ThemeToggleButton } from '@/components/settings/ThemeToggleButton'
import { useSettingsStore } from '@/stores/settingsStore'
import { applyThemeToDocument } from '@/utils/userPreferences'

const input = 'w-full rounded border border-slate-400 bg-white px-3 py-2 text-slate-900 dark:border-slate-600 dark:bg-slate-800 dark:text-white'
const button = 'rounded bg-sky-700 px-4 py-2 font-semibold text-white hover:bg-sky-800 disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600'
const shell = 'h-dvh overflow-y-auto bg-slate-50 p-4 text-slate-900 dark:bg-slate-950 dark:text-slate-100 sm:p-8'
const card = 'mx-auto max-w-md space-y-4 rounded-lg bg-white p-6 shadow dark:bg-slate-900'
const AuthContext = createContext<CommunityUser | null>(null)
const message = (error: unknown) => error instanceof Error ? error.message : String(error)
const SINGLE_USER_MARKER = 'condui:confirmed-single-user'

export function CommunityAuthGate({ children }: { children: ReactNode }) {
  const { t } = useTranslation()
  const [session, setSession] = useState<CommunitySession | 'login' | 'loading' | 'storageError' | 'offline'>('loading')
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const translate = useRef(t)
  translate.current = t
  useEffect(() => {
    let active = true
    setSession('loading'); setError('')
    void (async () => {
      try {
        const result = await authRequest<unknown>('/api/auth/session')
        if (!validSession(result)) throw new Error(translate.current('multiUser.invalidResponse'))
        if (!active) return
        setOfflineSingleUser(false)
        if (result.multiUser) {
          try { localStorage.removeItem(SINGLE_USER_MARKER) } catch { /* Optional offline marker. */ }
          rememberSessionUser(result.user.id)
          setMultiUserMode(true)
          installSessionFetch()
        } else {
          try { localStorage.setItem(SINGLE_USER_MARKER, 'true') } catch { /* Optional offline marker. */ }
          try { forgetSessionUser() } catch { /* Single-user mode does not require session storage. */ }
          setMultiUserMode(false)
        }
        if (result.multiUser && !(await isServerStorageEnabled())) {
          if (active) setSession('storageError')
          return
        }
        if (result.multiUser) {
          resetMultiUserEditorPreferences()
          useLibraryStore.setState({ favoriteSymbols: [], recentSymbols: [] })
        }
        if (active) { setMultiUserMode(result.multiUser); setSession(result) }
      } catch (e) {
        if (!active) return
        if (e instanceof AuthRequestError && e.status === 401) {
          try { localStorage.removeItem(SINGLE_USER_MARKER) } catch { /* Optional offline marker. */ }
          setSession('login')
        } else if (e instanceof TypeError) {
          let confirmedSingleUser = false
          try { confirmedSingleUser = localStorage.getItem(SINGLE_USER_MARKER) === 'true' } catch { /* Stay fail-closed. */ }
          if (confirmedSingleUser) {
            setMultiUserMode(false)
            setOfflineSingleUser(true)
            setSession('offline')
          } else {
            setError(message(e))
            setSession('loading')
          }
        } else { setError(message(e)); setSession('loading') }
      }
    })()
    return () => { active = false }
  }, [attempt])
  if (error || session === 'storageError') return <main className={shell}><div className={card}><h1 className="text-xl font-bold">{t('multiUser.unavailable')}</h1><p role="alert">{session === 'storageError' ? t('multiUser.storageRequired') : error}</p><button className={button} onClick={() => session === 'storageError' ? window.location.reload() : setAttempt(a => a + 1)}>{t('multiUser.retry')}</button></div></main>
  if (session === 'loading') return <main className={shell}><p role="status">{t('multiUser.loading')}</p></main>
  if (session === 'login') return <Login />
  if (session === 'offline') return <AuthContext.Provider value={null}><div role="status" className="bg-amber-100 px-4 py-2 text-sm text-amber-950">{t('multiUser.offlineSingleUser')}</div>{children}</AuthContext.Provider>
  return <AuthContext.Provider value={session.multiUser ? session.user : null}>{children}</AuthContext.Provider>
}

function Login() {
  const { t } = useTranslation()
  const themeMode = useSettingsStore((state) => state.theme.mode)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    applyThemeToDocument(themeMode)
  }, [themeMode])

  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError('')
    try {
      const result = await authRequest<unknown>('/api/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) })
      if (!validSession(result) || !result.multiUser) throw new Error(t('multiUser.invalidResponse'))
      rememberSessionUser(result.user.id)
      window.location.reload()
    } catch (e) { setError(message(e)); setBusy(false) }
  }
  return (
    <main className="flex h-dvh justify-center overflow-y-auto bg-gradient-to-br from-sky-50 via-slate-50 to-sky-100 p-4 text-slate-900 dark:from-gray-900 dark:via-gray-800 dark:to-slate-900 dark:text-slate-100">
      <form onSubmit={submit} className={`${card} my-auto w-full border border-slate-200 shadow-xl dark:border-slate-700 sm:p-8`}>
        <div className="flex items-start justify-between gap-4 pb-3">
          <div className="space-y-2">
            <ConduiLogo heightPx={32} />
            <p className="text-sm text-slate-600 dark:text-slate-400">{t('views.eendraad')} + {t('views.plan')} Designer</p>
          </div>
          <ThemeToggleButton />
        </div>
        <h1 className="text-2xl font-bold">{t('multiUser.signIn')}</h1>
        <label className="block space-y-1">
          <span>{t('multiUser.username')}</span>
          <input className={input} autoComplete="username" required value={username} onChange={e => setUsername(e.target.value)} />
        </label>
        <label className="block space-y-1">
          <span>{t('multiUser.password')}</span>
          <input className={input} type="password" autoComplete="current-password" required value={password} onChange={e => setPassword(e.target.value)} />
        </label>
        {error && <p role="alert" className="text-red-700 dark:text-red-300">{error}</p>}
        <button className={`${button} w-full`} disabled={busy}>{t('multiUser.signIn')}</button>
      </form>
    </main>
  )
}

export function CommunityAccount() {
  const user = useContext(AuthContext)
  const { t } = useTranslation()
  const navigate = useLocalizedNavigate()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  if (!user) return null
  async function logout() {
    setBusy(true); setError('')
    try { await authRequest('/api/auth/logout', { method: 'POST' }); forgetSessionUser(); window.location.reload() }
    catch (e) { setError(message(e)); setBusy(false) }
  }
  return <div className="flex flex-wrap items-center gap-2 text-sm"><span className="font-medium text-slate-700 dark:text-slate-200">{t('multiUser.signedInAs', { username: user.username })}</span>{user.role === 'admin' && <button className={button} onClick={() => navigate('/admin/users')}>{t('multiUser.manageUsers')}</button>}<button className={button} disabled={busy} onClick={() => void logout()}>{t('multiUser.signOut')}</button>{error && <p role="alert" className="text-red-700 dark:text-red-300">{error}</p>}</div>
}

export function CommunityUsers() {
  const currentUser = useContext(AuthContext)
  const { t } = useTranslation()
  const navigate = useLocalizedNavigate()
  const [users, setUsers] = useState<ManagedUser[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [usersRevision, setUsersRevision] = useState(0)
  const [editing, setEditing] = useState<ManagedUser | null>(null)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [role, setRole] = useState<'user' | 'admin'>('user')
  const reset = () => { setEditing(null); setUsername(''); setPassword(''); setRole('user') }
  async function load() {
    try { const result = await authRequest<{ users: ManagedUser[] }>('/api/admin/users'); if (!Array.isArray(result?.users)) throw new Error(t('multiUser.invalidResponse')); setUsers(result.users); setError('') }
    catch (e) { setError(message(e)) } finally { setLoading(false) }
  }
  useEffect(() => { if (currentUser?.role === 'admin') void load() }, [currentUser?.role])
  async function change(path: string, method: string, body?: object) {
    setBusy(true); setError('')
    try {
      await authRequest(path, { method, ...(body ? { body: JSON.stringify(body) } : {}) })
      if (path === `/api/admin/users/${encodeURIComponent(currentUser?.id ?? '')}`) { window.location.reload(); return }
      reset(); await load(); setUsersRevision(value => value + 1)
    } catch (e) { setError(message(e)) } finally { setBusy(false) }
  }
  function submit(e: FormEvent) {
    e.preventDefault()
    const body = { username, role, ...(password ? { password } : {}) }
    void change(editing ? `/api/admin/users/${encodeURIComponent(editing.id)}` : '/api/admin/users', editing ? 'PATCH' : 'POST', body)
  }
  if (currentUser?.role !== 'admin') return <main className={shell}><p role="alert">{t('multiUser.forbidden')}</p><button className={button} onClick={() => navigate('/')}>{t('multiUser.back')}</button></main>
  return <main className={shell}><div className="mx-auto max-w-4xl space-y-6"><button className={button} onClick={() => navigate('/')}>{t('multiUser.back')}</button><h1 className="text-2xl font-bold">{t('multiUser.manageUsers')}</h1>{error && <p role="alert" className="text-red-700 dark:text-red-300">{error}</p>}<form onSubmit={submit} className="grid gap-3 rounded-lg bg-white p-4 shadow dark:bg-slate-900 sm:grid-cols-2"><h2 className="text-lg font-semibold sm:col-span-2">{editing ? t('multiUser.editUser') : t('multiUser.createUser')}</h2><label>{t('multiUser.username')}<input className={input} required value={username} onChange={e => setUsername(e.target.value)} autoComplete="off" /></label><label>{editing ? t('multiUser.newPassword') : t('multiUser.password')}<input className={input} type="password" required={!editing} value={password} onChange={e => setPassword(e.target.value)} autoComplete="new-password" /></label><label>{t('multiUser.role')}<select className={input} value={role} onChange={e => setRole(e.target.value as 'user' | 'admin')}><option value="user">{t('multiUser.user')}</option><option value="admin">{t('multiUser.admin')}</option></select></label><div className="flex items-end gap-2"><button className={button} disabled={busy}>{editing ? t('multiUser.save') : t('multiUser.createUser')}</button>{editing && <button className={button} type="button" onClick={reset}>{t('multiUser.cancel')}</button>}</div></form>{loading ? <p role="status">{t('multiUser.loading')}</p> : <ul className="space-y-3">{users.map(user => <li key={user.id} className="flex flex-wrap items-center justify-between gap-3 rounded bg-white p-4 shadow dark:bg-slate-900"><div><strong>{user.username}</strong><p>{t(`multiUser.${user.role}`)} · {user.disabled ? t('multiUser.disabled') : t('multiUser.enabled')}</p></div><div className="flex flex-wrap gap-2"><button className={button} disabled={busy} onClick={() => { setEditing(user); setUsername(user.username); setPassword(''); setRole(user.role) }}>{t('multiUser.edit')}</button><button className={button} disabled={busy} onClick={() => void change(`/api/admin/users/${encodeURIComponent(user.id)}`, 'PATCH', { disabled: !user.disabled })}>{user.disabled ? t('multiUser.enable') : t('multiUser.disable')}</button><button className={button} disabled={busy} onClick={() => { if (window.confirm(t('multiUser.confirmDelete', { username: user.username }))) void change(`/api/admin/users/${encodeURIComponent(user.id)}`, 'DELETE') }}>{t('multiUser.delete')}</button></div></li>)}</ul>}<CommunityAdminMcp users={users} usersLoading={loading} usersRevision={usersRevision} /></div></main>
}

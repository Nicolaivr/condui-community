import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  listCollaborationUsers,
  listProjectShares,
  setProjectShare,
  type CollaborationUser,
} from './communityProjectSharing'

export function CommunityProjectShareDialog({ projectId }: { projectId: string }) {
  const { t } = useTranslation()
  const [users, setUsers] = useState<CollaborationUser[]>([])
  const [shared, setShared] = useState<string[]>([])
  const [ownerId, setOwnerId] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let active = true
    void Promise.all([listCollaborationUsers(), listProjectShares(projectId)]).then(([all, access]) => {
      if (!active) return
      setUsers(all.users)
      setShared(access.shares.map((user) => user.id))
      setOwnerId(access.ownerId)
    }).catch((failure: unknown) => {
      if (active) setError(failure instanceof Error ? failure.message : String(failure))
    }).finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [projectId])

  async function toggle(userId: string, share: boolean) {
    setBusy(true)
    setError('')
    try {
      await setProjectShare(projectId, userId, share)
      setShared((previous) => share ? [...previous, userId] : previous.filter((id) => id !== userId))
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-4 text-slate-800 dark:text-slate-200">
      <p>{t('sharing.permissions')}</p>
      {error && <p role="alert" className="text-red-700 dark:text-red-300">{error}</p>}
      {loading ? <p role="status">{t('multiUser.loading')}</p> : users.length === 0 ? (
        <p>{t('sharing.noUsers')}</p>
      ) : (
        <ul className="space-y-3">
          {users.map((user) => (
            <li key={user.id} className="flex items-center justify-between gap-3">
              <span>{user.username}</span>
              {user.id === ownerId ? <span>{t('sharing.owner')}</span> : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void toggle(user.id, !shared.includes(user.id))}
                  className="rounded border border-slate-300 px-3 py-1 text-sm hover:bg-slate-100 disabled:opacity-50 dark:border-slate-600 dark:hover:bg-slate-700"
                >
                  {shared.includes(user.id) ? t('sharing.remove') : t('sharing.share')}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

import { useCallback, useEffect, useRef, useState } from 'react'
import { useBlocker, useParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { loadProject } from '@/lib/db'
import { preloadProjectRasterImages } from '@/lib/preloadProjectRasterImages'
import { selectProjectBuildingFloors } from '@/lib/projectV2/buildingFloors'
import { loadLocalProjectEditorState, saveLocalProjectEditorState } from '@/lib/projectStorage/localProjectEditorState'
import { getPreferredDefaultLayout, sanitizeViewportLayoutSnapshot, viewportLayoutForPersistence } from '@/lib/viewport/viewportLayoutPersistence'
import { useProjectStore } from '@/stores/projectStore'
import { useUIStore } from '@/stores/uiStore'
import { useValidationStore } from '@/stores/validationStore'
import CommunityLayout from './CommunityLayout'
import CommunityStorageConflictDialog from './CommunityStorageConflictDialog'
import { getKnownServerRevision, isServerProjectSaving, trackServerRevision } from './communityServerStorage'
import { isServerProjectClean, useServerProjectWatch } from './useServerProjectWatch'
import { isMultiUserMode } from './communityAuth'
import { acquireProjectLock, retainProjectLock, type ProjectLock } from './communityProjectSharing'
import { saveBeforeLeavingProject } from './communityProjectNavigation'

function saveEditorState(projectId: string): void {
  const ui = useUIStore.getState()
  saveLocalProjectEditorState(projectId, {
    activeFloorId: ui.activeFloorId,
    activePanelId: ui.activePanelId,
    panelCanvasMode: ui.panelCanvasMode,
    planFloorOverlayVisibleByBaseFloorId: useProjectStore.getState().planFloorOverlayVisibleByBaseFloorId,
    viewportLayout: viewportLayoutForPersistence(ui.viewportLayout),
    canvasViews: {
      eendraad: { zoom: ui.eendraadView.zoom, pan: { ...ui.eendraadView.pan } },
      plan: { zoom: ui.planView.zoom, pan: { ...ui.planView.pan } },
      panel: { zoom: ui.panelView.zoom, pan: { ...ui.panelView.pan } },
    },
  })
}

export default function CommunityProjectPage() {
  const { id } = useParams<{ id: string }>()
  const { t } = useTranslation()
  const [phase, setPhase] = useState<'opening' | 'ready' | 'missing'>('opening')
  const currentProject = useProjectStore((state) => state.currentProject)
  // Bumped when the server holds a newer version (MCP or another device); re-runs the open below.
  const [reloadCount, setReloadCount] = useState(0)
  const [showReloaded, setShowReloaded] = useState(false)
  const [lock, setLock] = useState<ProjectLock | null>(isMultiUserMode() ? null : { editing: false, editor: null, mine: true })
  const [lockId, setLockId] = useState<string | undefined>(isMultiUserMode() ? undefined : id)
  const [lockError, setLockError] = useState('')
  const active = useRef(false)
  const currentId = useRef(id)
  currentId.current = id
  const discardOnReload = useRef(false)
  const lockDeadline = useRef(0)
  const lockRef = useRef<ProjectLock | null>(lock)
  lockRef.current = lock
  const savingBeforeNavigation = useRef(false)
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (currentLocation.pathname === nextLocation.pathname) return false
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    const state = useProjectStore.getState()
    return !!id &&
      state.currentProject?.project.id === id && (state.isDirty || isServerProjectSaving(id))
  })
  const requestReload = useCallback(() => setReloadCount((count) => count + 1), [])
  useServerProjectWatch(id, phase === 'ready', requestReload)

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      const state = useProjectStore.getState()
      if (!id || state.currentProject?.project.id !== id || (!state.isDirty && !isServerProjectSaving(id))) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [id])

  useEffect(() => {
    if (blocker.state !== 'blocked' || savingBeforeNavigation.current) return
    savingBeforeNavigation.current = true
    void saveBeforeLeavingProject({
      hasUnsavedChanges: useProjectStore.getState().isDirty,
      canEdit: !!lockRef.current?.mine,
      confirmDiscard: () => window.confirm(t('sharing.discardOnLeave')),
      save: () => useProjectStore.getState().saveCurrentProject(),
    }).then((leave) => {
      savingBeforeNavigation.current = false
      if (leave) blocker.proceed()
      else blocker.reset()
    }).catch((error: unknown) => {
      savingBeforeNavigation.current = false
      blocker.reset()
      window.alert(t('sharing.saveBeforeLeaveFailed', { error: error instanceof Error ? error.message : String(error) }))
    })
  }, [blocker, t])

  useEffect(() => {
    if (!id || !isMultiUserMode()) return
    let cancelled = false
    active.current = true
    setPhase('opening')
    const release = retainProjectLock(id)
    const update = () => {
      const started = Date.now()
      void acquireProjectLock(id).then((next) => {
        if (cancelled) return
        if (next.mine) {
          lockDeadline.current = started + (next.leaseMs ?? 0) - 5000
          if (Date.now() >= lockDeadline.current) {
            setLock({ editing: false, editor: null, mine: false })
            setLockId(id)
            setLockError(t('sharing.lockExpired'))
            return
          }
        }
        setLock(next)
        setLockId(id)
        setLockError(next.reason === 'expired' ? t('sharing.lockExpired') : '')
      }).catch((error: unknown) => {
        if (cancelled) return
        setLock({ editing: false, editor: null, mine: false })
        setLockId(id)
        setLockError(error instanceof Error ? error.message : String(error))
      })
    }
    update()
    const timer = window.setInterval(() => {
      if (!lockRef.current?.mine) return
      if (Date.now() >= lockDeadline.current) {
        setLock({ editing: false, editor: null, mine: false })
        setLockError(t('sharing.lockExpired'))
      } else update()
    }, 20_000)
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || !lockRef.current?.mine) return
      if (Date.now() >= lockDeadline.current) {
        setLock({ editing: false, editor: null, mine: false })
        setLockError(t('sharing.lockExpired'))
      } else update()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      active.current = false
      cancelled = true
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
      release()
    }
  }, [id])

  useEffect(() => {
    if (!id || !lock || (isMultiUserMode() && lockId !== id)) return
    let cancelled = false
    let noticeTimer: number | undefined
    const reloading = reloadCount > 0
    const open = async () => {
      const knownRevision = getKnownServerRevision(id)
      const project = await loadProject(id)
      if (cancelled) return
      if (!project) {
        if (!reloading || discardOnReload.current) setPhase('missing')
        return
      }
      // Edits made while the newer version loaded win; their next save reports the conflict.
      if (reloading && !discardOnReload.current && !isServerProjectClean(id)) {
        if (knownRevision !== undefined) trackServerRevision(id, knownRevision)
        return
      }
      const projectStore = useProjectStore.getState()
      const ui = useUIStore.getState()
      projectStore.setCurrentProjectStorageMode('local')
      projectStore.setProject(project)
      discardOnReload.current = false
      useValidationStore.getState().markProjectOpened()
      const saved = loadLocalProjectEditorState(id)
      if (saved?.canvasViews?.eendraad) ui.setEendraadView(saved.canvasViews.eendraad)
      if (saved?.canvasViews?.plan) ui.setPlanView(saved.canvasViews.plan)
      if (saved?.canvasViews?.panel) ui.setPanelView(saved.canvasViews.panel)
      const floorId = saved?.activeFloorId ?? project.project.lastActiveFloorId ?? null
      ui.setActiveFloor(selectProjectBuildingFloors(project).some((floor) => floor.id === floorId) ? floorId : null)
      ui.setActivePanelId(saved?.activePanelId ?? project.project.lastActivePanelId ?? null)
      ui.setPanelCanvasMode(saved?.panelCanvasMode ?? { kind: 'all' })
      projectStore.setPlanFloorOverlayVisibleByBaseFloorId(saved?.planFloorOverlayVisibleByBaseFloorId ?? {})
      ui.setViewportLayout(
        sanitizeViewportLayoutSnapshot(saved?.viewportLayout) ??
          sanitizeViewportLayoutSnapshot(project.project.lastViewportLayout) ??
          getPreferredDefaultLayout(),
      )
      if (reloading) {
        setShowReloaded(true)
        noticeTimer = window.setTimeout(() => setShowReloaded(false), 3000)
      }
      await preloadProjectRasterImages(project, { concurrency: 2 })
      if (!cancelled) setPhase('ready')
    }
    void open().catch(() => {
      if (!cancelled && (!reloading || discardOnReload.current)) setPhase('missing')
    })
    return () => {
      cancelled = true
      window.clearTimeout(noticeTimer)
      saveEditorState(id)
    }
  }, [id, reloadCount, lockId])

  useEffect(() => {
    if (!id || !currentProject || currentProject.project.id !== id) return
    const timer = window.setTimeout(() => saveEditorState(id), 250)
    return () => window.clearTimeout(timer)
  }, [currentProject, id])

  if (phase === 'ready' && id && (!isMultiUserMode() || lockId === id)) {
    const readOnly = !lock?.mine
    const lockMessage = lockError
      ? t('sharing.lockUnavailable', { error: lockError })
      : t('sharing.editingBy', { username: lock?.editor ?? t('sharing.anotherUser') })
    const requestEdit = () => {
      if (useProjectStore.getState().isDirty && !window.confirm(t('sharing.discardUnsaved'))) return
      const started = Date.now()
      void acquireProjectLock(id).then((next) => {
        if (!active.current || currentId.current !== id) return
        if (next.mine) {
          lockDeadline.current = started + (next.leaseMs ?? 0) - 5000
          if (Date.now() >= lockDeadline.current) {
            setLock({ editing: false, editor: null, mine: false })
            setLockError(t('sharing.lockExpired'))
            return
          }
        }
        setLock(next)
        setLockError(next.reason === 'expired' ? t('sharing.lockExpired') : '')
        if (next.mine) {
          discardOnReload.current = true
          setPhase('opening')
          requestReload()
        }
      }).catch((error: unknown) => {
        if (active.current && currentId.current === id) {
          setLockError(error instanceof Error ? error.message : String(error))
        }
      })
    }
    return (
      <>
        <CommunityLayout readOnly={readOnly} lockMessage={lockMessage} onRequestEdit={readOnly ? requestEdit : undefined} />
        <CommunityStorageConflictDialog projectId={id} />
        {showReloaded && (
          <div
            role="status"
            className="pointer-events-none fixed bottom-4 left-1/2 z-[90] -translate-x-1/2 rounded-md bg-gray-900/90 px-3 py-1.5 text-sm text-white shadow-lg dark:bg-gray-700/95"
          >
            {t('project.serverReloaded', 'Updated with changes saved elsewhere')}
          </div>
        )}
      </>
    )
  }
  return (
    <main className="flex min-h-dvh items-center justify-center bg-slate-100 p-6 dark:bg-slate-950">
      <p className="text-slate-700 dark:text-slate-200">
        {phase === 'opening' || (isMultiUserMode() && lockId !== id)
          ? t('project.openingTitle', 'Opening project…')
          : t('project.notFound', 'Project not found.')}
      </p>
    </main>
  )
}

import { createBrowserRouter, createRoutesFromElements, Outlet, Route, RouterProvider } from 'react-router-dom'
import { lazy, Suspense } from 'react'
import './i18n'
import Home from '@/editions/community/CommunityHome'
import ProjectPage from '@/editions/community/CommunityProjectPage'
import DemoProjectPage from '@/editions/community/CommunityDemoProjectPage'
import { Dialog } from '@/components/common'
import { DeployRefreshBanner } from '@/components/deploy/DeployRefreshBanner'
import { OfflineConnectivityNotice } from '@/components/connectivity/OfflineConnectivityNotice'
import {
  LanguageRouteShell,
  UnprefixedLanguageRedirect,
} from '@/components/routing/LanguageRouteShell'
import { useBaseAppEffects } from '@/hooks/useBaseAppEffects'
import { useCommunitySymbolFavoritesSync } from '@/editions/community/communitySymbolFavorites'
import { useCommunityEditorPreferencesSync } from '@/editions/community/communityEditorPreferences'
import { CommunityAuthGate, CommunityUsers } from '@/editions/community/CommunityAuthUI'

const OneWireForkDevPage = import.meta.env.DEV
  ? lazy(() => import('./pages/dev/OneWireForkDevPage'))
  : null

export default function CommunityApp() {
  return <CommunityAuthGate><CommunityRoutes /></CommunityAuthGate>
}

function CommunityPreferenceSync() {
  useCommunitySymbolFavoritesSync()
  useCommunityEditorPreferencesSync()
  return null
}

function CommunityRouteLayout() {
  useBaseAppEffects()
  return (
    <>
      <CommunityPreferenceSync />
      <OfflineConnectivityNotice />
      <DeployRefreshBanner />
      <Outlet />
      <Dialog />
    </>
  )
}

const router = createBrowserRouter(
  createRoutesFromElements(
    <Route element={<CommunityRouteLayout />}>
      <Route path="/:lang" element={<LanguageRouteShell />}>
        <Route index element={<Home />} />
        <Route path="demo" element={<DemoProjectPage />} />
        <Route path="project/:id" element={<ProjectPage />} />
        <Route path="admin/users" element={<CommunityUsers />} />
        {OneWireForkDevPage ? (
          <Route path="dev/onewire-forks" element={<Suspense fallback={null}><OneWireForkDevPage /></Suspense>} />
        ) : null}
      </Route>
      <Route path="*" element={<UnprefixedLanguageRedirect />} />
    </Route>,
  ),
  { basename: import.meta.env.BASE_URL ?? '/' },
)

function CommunityRoutes() {
  return <RouterProvider router={router} />
}

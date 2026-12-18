import { useEffect } from 'react'
import { normalizeFavoriteSymbols, startSymbolFavoritesSync } from '@/lib/library/symbolFavoritesSync'
import { useLibraryStore } from '@/stores/libraryStore'
import { getServerSetting, isMultiUserModeEnabled, isServerStorageEnabled, putServerSetting } from './communityServerStorage'

const SYMBOL_FAVORITES_SETTING_KEY = 'symbolFavorites'

/** With server storage, favourite symbols live in the server's settings like the folders do. */
export function useCommunitySymbolFavoritesSync(): void {
  useEffect(() => {
    let stop: (() => void) | null = null
    let cancelled = false
    void isServerStorageEnabled().then(async (enabled) => {
      if (!enabled || cancelled) return
      const multiUser = await isMultiUserModeEnabled()
      if (cancelled) return
      if (multiUser) useLibraryStore.setState({ favoriteSymbols: [], recentSymbols: [] })
      stop = startSymbolFavoritesSync({
        scope: 'community-server',
        load: async () => normalizeFavoriteSymbols(await getServerSetting<unknown>(SYMBOL_FAVORITES_SETTING_KEY)),
        save: (favorites) => putServerSetting(SYMBOL_FAVORITES_SETTING_KEY, favorites),
      }, !multiUser)
    })
    return () => {
      cancelled = true
      stop?.()
    }
  }, [])
}

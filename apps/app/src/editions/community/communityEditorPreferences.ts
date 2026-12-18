import { useEffect } from 'react'
import { startEditorPreferenceSync } from '@/lib/preferences/editorPreferenceSync'
import {
  COMMUNITY_EDITOR_PREFERENCE_FIELDS,
  subscribeToSettingsChanges,
} from '@/lib/preferences/editorPreferenceFields'
import { getPathLanguagePrefix } from '@/utils/languageRouting'
import { getServerSetting, isMultiUserModeEnabled, isServerStorageEnabled, putServerSetting } from './communityServerStorage'

const EDITOR_PREFERENCES_SETTING_KEY = 'editorPreferences'
let multiUserDefaults: Record<string, unknown> = {
  language: 'nl-BE',
  themeMode: 'light',
  placePlanSymbolsManually: false,
  defaultLayoutPreset: 'sideBySide',
  labelStyles: [],
}

export function resetMultiUserEditorPreferences(): void {
  multiUserDefaults = {
    ...multiUserDefaults,
    language: getPathLanguagePrefix(window.location.pathname) ?? 'nl-BE',
  }
  for (const field of COMMUNITY_EDITOR_PREFERENCE_FIELDS) {
    const value = multiUserDefaults[field.key]
    if (field.isValid(value)) field.apply(value)
  }
}

/** With server storage, language, theme and workflow preferences live in the server settings. */
export function useCommunityEditorPreferencesSync(): void {
  useEffect(() => {
    let stop: (() => void) | null = null
    let cancelled = false
    void isServerStorageEnabled().then(async (enabled) => {
      if (!enabled || cancelled) return
      const multiUser = await isMultiUserModeEnabled()
      if (cancelled) return
      const defaults = multiUser ? multiUserDefaults : undefined
      stop = startEditorPreferenceSync(
        {
          load: async () => {
            const value = await getServerSetting<unknown>(EDITOR_PREFERENCES_SETTING_KEY)
            return value && typeof value === 'object' && !Array.isArray(value)
              ? (value as Record<string, unknown>)
              : null
          },
          save: (values) => putServerSetting(EDITOR_PREFERENCES_SETTING_KEY, values),
        },
        COMMUNITY_EDITOR_PREFERENCE_FIELDS,
        subscribeToSettingsChanges,
        defaults,
      )
    })
    return () => {
      cancelled = true
      stop?.()
    }
  }, [])
}

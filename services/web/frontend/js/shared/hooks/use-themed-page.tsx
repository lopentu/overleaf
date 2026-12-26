import { useLayoutEffect } from 'react'
import { getOverlopeCssVariables } from '@shared/overall-themes.mjs'
import { useUserSettingsContext } from '@/shared/context/user-settings-context'
import { useActiveOverallTheme } from './use-active-overall-theme'

export default function useThemedPage(featureFlag?: string) {
  const activeOverallTheme = useActiveOverallTheme(featureFlag)
  const {
    userSettings: { overallTheme },
  } = useUserSettingsContext()

  useLayoutEffect(() => {
    const { body } = document
    body.dataset.theme = activeOverallTheme === 'dark' ? 'default' : 'light'
    if (body.hasAttribute('data-overlope')) {
      const variables = getOverlopeCssVariables(
        overallTheme,
        activeOverallTheme
      )
      for (const [name, value] of Object.entries(variables)) {
        body.style.setProperty(name, value)
      }
    }
    // Drop the server-rendered first-paint hint after applying preferences.
    delete body.dataset.initialTheme
  }, [activeOverallTheme, overallTheme])
}

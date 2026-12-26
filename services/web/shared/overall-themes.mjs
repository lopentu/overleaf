// @ts-check

import { overlopePalettes } from './overlope-palettes.mjs'

const SYSTEM_THEME = { name: 'System', val: 'system' }

const standardOptions = [
  { name: 'Dark', val: '' },
  { name: 'Light', val: 'light-' },
  SYSTEM_THEME,
]

/** @typedef {keyof typeof overlopePalettes} OverlopePalette */

const colorRoles = /** @type {const} */ ([
  'paper',
  'surface',
  'ink',
  'subtle',
  'accent',
  'border',
  'muted',
  'scheme',
])

const overlopeOptions = [
  ...Object.entries(overlopePalettes).map(([palette, { name }]) => ({
    name,
    val: palette === 'light' ? 'light-' : palette === 'dark' ? '' : palette,
  })),
  SYSTEM_THEME,
]

/** @param {string} appName */
export function isOverlope(appName) {
  return appName === 'OverLOPE'
}

/** @param {boolean} branded */
export function getOverallThemeOptions(branded) {
  return branded ? overlopeOptions : standardOptions
}

/**
 * @param {unknown} preference
 * @returns {OverlopePalette | undefined}
 */
export function getStoredPalette(preference) {
  if (preference === 'light-') return 'light'
  if (preference === '') return 'dark'
  if (
    typeof preference === 'string' &&
    preference !== 'light' &&
    preference !== 'dark' &&
    Object.hasOwn(overlopePalettes, preference)
  ) {
    return /** @type {OverlopePalette} */ (preference)
  }
}

/**
 * @param {unknown} preference
 * @returns {'light' | 'dark' | 'system'}
 */
export function getThemeScheme(preference) {
  if (preference === 'system') return preference

  const palette = getStoredPalette(preference)
  return palette && overlopePalettes[palette].scheme === 'light'
    ? 'light'
    : 'dark'
}

/**
 * @param {unknown} preference
 * @param {'light' | 'dark'} systemScheme
 */
export function getOverlopeCssVariables(preference, systemScheme) {
  const paletteId =
    preference === 'system' ? systemScheme : getStoredPalette(preference)
  const palette = overlopePalettes[paletteId ?? 'light']
  return Object.fromEntries(
    colorRoles.map(role => [`--overlope-base-${role}`, palette[role]])
  )
}

/** @param {unknown} preference */
export function getInitialOverlopeAppearance(preference) {
  const lightVariables = getOverlopeCssVariables(preference, 'light')
  if (preference === 'system') {
    // The CSS media query supplies the dark palette before scripts can read it.
    const darkVariables = getOverlopeCssVariables(preference, 'dark')
    return {
      scheme: 'system',
      style: {
        ...lightVariables,
        ...Object.fromEntries(
          Object.entries(darkVariables).map(([key, value]) => [
            key.replace('--overlope-base-', '--overlope-system-dark-'),
            value,
          ])
        ),
      },
    }
  }
  return {
    scheme: lightVariables['--overlope-base-scheme'],
    style: lightVariables,
  }
}

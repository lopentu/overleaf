import { isMac } from '@/shared/utils/os'

export const citationPickerShortcut = 'Mod-Shift-Space'
export const citationPickerShortcutLabel = isMac
  ? '⌘⇧Space'
  : 'Ctrl+Shift+Space'

export type CitationRange = {
  braceFrom: number
  braceTo: number
}

export type CitationPickerInvocation = {
  range?: CitationRange
  returnFocus?: () => HTMLElement
}

export function requestCitationPicker(detail: CitationPickerInvocation) {
  return !window.dispatchEvent(
    new CustomEvent('reference:openPicker', { cancelable: true, detail })
  )
}

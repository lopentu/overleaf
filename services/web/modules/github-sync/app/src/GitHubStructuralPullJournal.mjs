// @ts-check
import {
  readStructuralPullJournal,
  isStructuralPullTransition,
} from './GitHubStructuralPullEvidence.mjs'
import {
  readScheduledStructuralPullJournal,
  isScheduledStructuralPullTransition,
} from './GitHubStructuralPullScheduleEvidence.mjs'

/** @typedef {import('./GitHubStructuralPullEvidence.mjs').StructuralPullJournal | import('./GitHubStructuralPullScheduleEvidence.mjs').ScheduledStructuralPullJournal} StoredStructuralPullJournal */

/** @param {unknown} input @returns {StoredStructuralPullJournal|null} */
export function readStoredStructuralPullJournal(input) {
  return (
    readStructuralPullJournal(input) ??
    readScheduledStructuralPullJournal(input)
  )
}

/** @param {StoredStructuralPullJournal} current @param {StoredStructuralPullJournal} next */
export function isStoredStructuralPullTransition(current, next) {
  if ('parentBindings' in current.intent && 'parentBindings' in next.intent) {
    // The persisted discriminant is expressly different in v2.
    const first = readStructuralPullJournal(current)
    const second = readStructuralPullJournal(next)
    return !!first && !!second && isStructuralPullTransition(first, second)
  }
  if (
    'baseStructureVersion' in current.intent &&
    'baseStructureVersion' in next.intent
  )
    return isScheduledStructuralPullTransition(current, next)
  return false
}

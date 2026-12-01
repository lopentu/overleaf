import { FetchError } from '@/infrastructure/fetch-json'
import type { TFunction } from 'i18next'
import type {
  GitSyncSelection,
  ProjectSyncState,
} from '../types/git-sync-types'

const delegatedSyncProblems = {
  'mixed-changes': (t: TFunction) => t('github_sync_delegated_mixed_changes'),
  'manual-conflict': (t: TFunction) =>
    t('github_sync_delegated_manual_conflict'),
  'pull-pending': (t: TFunction) => t('github_sync_delegated_pull_pending'),
  'ref-pending': (t: TFunction) => t('github_sync_delegated_ref_pending'),
  'personal-sync-pending': (t: TFunction) =>
    t('github_sync_delegated_personal_pending'),
  'checkpoint-changed': (t: TFunction) =>
    t('github_sync_delegated_checkpoint_changed'),
  'empty-diff': (t: TFunction) => t('github_sync_delegated_empty_diff'),
}

export function delegatedSyncProblem(error: unknown) {
  if (!(error instanceof FetchError) || error.response?.status !== 409)
    return undefined
  const code: unknown = error.data?.code
  if (typeof code === 'string' && Object.hasOwn(delegatedSyncProblems, code))
    return delegatedSyncProblems[code as keyof typeof delegatedSyncProblems]
}

export function canCleanSyncWithProjectAccess(
  state: ProjectSyncState | null,
  selection?: GitSyncSelection | null
) {
  const capability = state?.capability?.delegated
  return (
    selection?.mode === 'delegated' &&
    state?.mergeStatus === 'clean' &&
    capability?.revision === selection.revision &&
    capability.cleanWrites === true
  )
}

export function gitSyncCredentialQuery(selection?: GitSyncSelection | null) {
  if (selection?.mode !== 'delegated') return ''

  return `?${new URLSearchParams({
    mode: selection.mode,
    revision: selection.revision,
  })}`
}

export function isGitSyncAccessError(error: unknown) {
  return (
    error instanceof FetchError &&
    [401, 403, 404, 409].includes(error.response?.status ?? 0)
  )
}

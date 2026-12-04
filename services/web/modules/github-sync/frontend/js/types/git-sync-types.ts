export type GitSyncModalStatus =
  | 'loading'
  | 'need-export'
  | 'cannot-export'
  | 'need-auth'
  | 'need-permission'
  | 'merge-overview'
  | 'confirm-unlink'
  | 'unlink-unavailable'
  | 'run-merge'
  | 'run-merge-resolved'
  | 'show-conflict'
  | 'manage-delegation'
  | 'bind-repository'
  | 'delegated-unavailable'
  | 'personal-unavailable'

export type GitSyncSelection =
  | { mode: 'personal' }
  | { mode: 'delegated'; revision: string }

export type GitSyncLegacyBindingSelection = {
  linkId: string
  expectedRevision: string | null
  repoFullName: string
  defaultBranchName: string
  lastSyncCommit: string
}

export type GitSyncDelegationSettings = {
  revision: string | null
  editorIds: string[]
  legacyBinding?: GitSyncLegacyBindingSelection
  mixedRecovery?: true
}

export type GitSyncCapability = {
  personal: 'ready' | 'connect' | 'no-permission' | 'unchecked'
  delegated: { revision: string; cleanWrites?: true } | null
  manage: GitSyncDelegationSettings | null
  personalAppendRecovery?: true
}

export type ProjectSyncState = {
  mergeStatus:
    | 'clean'
    | 'conflict'
    | 'diverged'
    | 'need-export'
    | 'need-permission'
  repoFullName: string
  unmergedBranchName: string | null
  ownerEmail?: string
  capability?: GitSyncCapability
}

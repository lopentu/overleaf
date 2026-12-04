// @ts-check
import OError from '@overleaf/o-error'
import Settings from '@overleaf/settings'
import { z } from 'zod'

import { writeDelegatedFastForwardCommit } from './GitHubDelegatedCommit.mjs'
import { updateDelegatedRefWithCheckpoint } from './GitHubDelegatedRefLedger.mjs'
import { planGitExportChanges } from './GitHubExportPlan.mjs'
import { outgoingRefAuthority } from './GitHubOutgoingRefAuthority.mjs'
import GitHubProjectDelegation from './GitHubProjectDelegation.mjs'
import SyncStateManager from './SyncStateManager.mjs'

const objectId = z.string().regex(/^[0-9a-f]{24}$/)
const version = z.number().int().nonnegative()
const requestSchema = z.strictObject({
  projectId: objectId,
  editorId: objectId,
  linkId: objectId,
  expectedRevision: z.uuid(),
  currentVersion: version,
  message: z.string().min(1).max(16_384),
})
const cleanLink = z.object({
  lastSyncCommit: z.string().regex(/^[0-9a-f]{40}$/),
  lastSyncVersion: version,
  mergeStatus: z.literal('clean'),
  unmergedBranchName: z.null().optional(),
  unmergedBranchHead: z.null().optional(),
  conflictVersion: z.null().optional(),
})

/**
 * The caller supplies a persisted server-side history version, never one
 * selected by a browser. Files exported from it are immutable. New edits
 * appearing later remain beyond the exact checkpoint.
 * @param {Parameters<typeof writeDelegatedFastForwardCommit>[0]} client
 * @param {z.infer<typeof requestSchema>} input
 * @returns {Promise<{mergeStatus: 'clean', repoFullName: string, unmergedBranchName: null} | null>}
 *   null means there is no outgoing change to publish or checkpoint.
 */
export async function runDelegatedCleanOutgoing(client, input) {
  if (Settings.githubSync?.projectDelegationEnabled !== true)
    throw new OError('Delegated GitHub writes are unavailable', { status: 404 })

  const parsed = requestSchema.safeParse(input)
  if (!parsed.success)
    throw new OError('Invalid delegated GitHub sync request', { status: 400 })
  const { currentVersion, message, ...authority } = parsed.data
  return GitHubProjectDelegation.runAuthorizedMutation(
    authority,
    async (scope, leases) =>
      runDelegatedCleanOutgoingUnderLease(
        client,
        scope,
        leases,
        await SyncStateManager.getProjectState(authority.projectId),
        { currentVersion, message }
      )
  )
}

/**
 * Continue through the exact project and owner leases held by the dispatcher.
 * @param {Parameters<typeof writeDelegatedFastForwardCommit>[0]} client
 * @param {import('./GitHubProjectDelegation.mjs').AuthorizedInstallation} scope
 * @param {import('./GitHubProjectDelegation.mjs').BoundMutationAuthority} leases
 * @param {Awaited<ReturnType<typeof SyncStateManager.getProjectState>>} link
 * @param {Pick<z.infer<typeof requestSchema>, 'currentVersion' | 'message'>} change
 * @returns {Promise<{mergeStatus: 'clean', repoFullName: string, unmergedBranchName: null} | null>}
 */
export async function runDelegatedCleanOutgoingUnderLease(
  client,
  scope,
  leases,
  link,
  { currentVersion, message }
) {
  if (Settings.githubSync?.projectDelegationEnabled !== true)
    throw new OError('Delegated GitHub writes are unavailable', { status: 404 })
  const authority = leases.binding
  const { projectId, linkId, expectedRevision } = authority
  const baseline = cleanLink.safeParse(link)
  const grant = link?.delegation
  const recoveryAuthority = outgoingRefAuthority.safeParse({
    ownerId: grant?.ownerId,
    ownershipRevision: grant?.ownershipRevision ?? null,
    connectionGeneration: grant?.connectionGeneration,
    installationId: grant?.installationId,
  })
  if (
    !recoveryAuthority.success ||
    recoveryAuthority.data.installationId !== scope.installationId ||
    !link ||
    !baseline.success ||
    link._id.toString() !== linkId ||
    link.repoId !== scope.repoId ||
    link.repoFullName !== scope.repoFullName ||
    link.defaultBranchName !== scope.defaultBranchName ||
    link.delegationRevision !== expectedRevision ||
    scope.revision !== expectedRevision ||
    'pendingPull' in link ||
    currentVersion < baseline.data.lastSyncVersion
  )
    throw new OError(
      'GitHub project cannot fast-forward from its saved checkpoint',
      {
        status: 409,
      }
    )

  const { lastSyncCommit, lastSyncVersion } = baseline.data
  const ref = `refs/heads/${scope.defaultBranchName}`
  const ledger = await SyncStateManager.getRefUpdateLedger(scope.repoId, ref)
  if (ledger?.pending || ledger?.personal)
    throw new OError('GitHub ref requires settlement', {
      status: 409,
      githubDelegationProblem: 'ref-pending',
    })
  if (currentVersion === lastSyncVersion) return null

  const plan = await planGitExportChanges(
    projectId,
    lastSyncVersion,
    currentVersion
  )
  const commit = await writeDelegatedFastForwardCommit(client, scope, leases, {
    ...plan,
    parentCommit: lastSyncCommit,
    message,
  })
  if (!commit) return null

  const result = await updateDelegatedRefWithCheckpoint(
    client,
    scope,
    leases,
    {
      ...authority,
      repoFullName: link.repoFullName,
      expectedHead: lastSyncCommit,
      intendedHead: commit,
      expectedVersion: lastSyncVersion,
      intendedVersion: currentVersion,
    },
    recoveryAuthority.data
  )
  if (result.outcome === 'uncertain')
    throw new OError('GitHub ref requires settlement', {
      status: 409,
      githubDelegationProblem: 'ref-pending',
    })
  if (result.outcome !== 'confirmed')
    throw new OError('GitHub ref was not updated', { status: 409 })
  return {
    mergeStatus: 'clean',
    repoFullName: link.repoFullName,
    unmergedBranchName: null,
  }
}

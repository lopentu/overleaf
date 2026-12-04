// @ts-check
import { performance } from 'node:perf_hooks'
import { isDeepStrictEqual } from 'node:util'
import OError from '@overleaf/o-error'
import Settings from '@overleaf/settings'
import { fetchJsonWithResponse } from '@overleaf/fetch-utils'
import { z } from 'zod'

import { withProviderHttpsAgent } from '../../../../app/src/Features/Integrations/ProviderHttpsAgent.mjs'
import { GitHubSyncProjectStates } from '../models/githubSyncProjectStates.mjs'
import { repositoryRoute } from './GitHubAppInstallationClient.mjs'
import GitHubProjectDelegation from './GitHubProjectDelegation.mjs'
import { outgoingRefAuthority } from './GitHubOutgoingRefAuthority.mjs'
import SyncStateManager from './SyncStateManager.mjs'
import TokenManager from './TokenManager.mjs'

const objectId = z.string().regex(/^[0-9a-f]{24}$/)
const sha = z.string().regex(/^[0-9a-f]{40}$/)
const version = z.number().int().nonnegative()
const requestSchema = z.strictObject({
  projectId: objectId,
  editorId: objectId,
  linkId: objectId,
  expectedRevision: z.uuid(),
  attemptId: z.uuid(),
})
const ownerRequestSchema = requestSchema
  .omit({ editorId: true })
  .extend({ ownerId: objectId })
const outgoingIntent = requestSchema.extend({
  repoId: z.number().int().positive(),
  repoFullName: z.string().min(1).max(140),
  ref: z.string(),
  expectedHead: sha,
  intendedHead: sha,
  expectedVersion: version,
  intendedVersion: version,
  recoveryAuthority: outgoingRefAuthority.optional(),
})
const githubRef = z.object({
  ref: z.string(),
  object: z.object({ type: z.literal('commit'), sha }),
})
const requestTimeoutMs = 10_000
const readBudgetMs = requestTimeoutMs + 250
const settlementBudgetMs = 5_000

/** @typedef {z.infer<typeof requestSchema>} RecoveryRequest */
/** @typedef {z.infer<typeof ownerRequestSchema>} OwnerSettlementRequest */
/** @typedef {z.infer<typeof outgoingIntent>} Intent */
/** @typedef {NonNullable<Awaited<ReturnType<typeof SyncStateManager.getProjectState>>>} Link */
/** @typedef {import('./GitHubDelegatedRefUpdate.mjs').InstallationClient} InstallationClient */
/** @typedef {import('./GitHubAppInstallationClient.mjs').VerifiedRepositoryInstallation} Installation */
/** @typedef {import('./GitHubProjectDelegation.mjs').AuthorizedInstallation} AuthorizedInstallation */
/** @typedef {import('./GitHubProjectDelegation.mjs').MutationAuthority} MutationAuthority */
/** @typedef {'expected' | 'intended' | 'other'} ObservedState */

function pendingChanged() {
  return new OError('Matching GitHub pending intent is unavailable', {
    status: 409,
  })
}

function requireAvailable() {
  if (Settings.githubSync?.projectDelegationEnabled !== true)
    throw new OError('Delegated GitHub ref inspection is unavailable', {
      status: 404,
    })
}

/** @param {Installation} current @param {Installation} expected */
function matchesInstallation(current, expected) {
  return (
    current.installationId === expected.installationId &&
    current.repoId === expected.repoId &&
    current.repoFullName === expected.repoFullName &&
    current.defaultBranchName === expected.defaultBranchName
  )
}

/** @param {number} repoId @param {string} ref */
async function readPendingRef(repoId, ref) {
  const record = await SyncStateManager.getRefUpdateLedger(repoId, ref)
  const parsed = outgoingIntent.safeParse(record?.pending)
  if (
    !parsed.success ||
    parsed.data.repoId !== repoId ||
    parsed.data.ref !== ref ||
    parsed.data.expectedHead === parsed.data.intendedHead ||
    parsed.data.expectedVersion >= parsed.data.intendedVersion
  )
    return null
  return parsed.data
}

/**
 * @param {RecoveryRequest} input
 * @param {AuthorizedInstallation} scope
 */
async function readExactIntent(input, scope) {
  const attempt = await readPendingRef(
    scope.repoId,
    `refs/heads/${scope.defaultBranchName}`
  )
  if (
    !attempt ||
    attempt.projectId !== input.projectId ||
    attempt.editorId !== input.editorId ||
    attempt.linkId !== input.linkId ||
    attempt.attemptId !== input.attemptId ||
    attempt.expectedRevision !== input.expectedRevision ||
    attempt.expectedRevision !== scope.revision ||
    attempt.repoFullName !== scope.repoFullName
  )
    throw pendingChanged()
  return attempt
}

/** @param {OwnerSettlementRequest} input @param {Link} link @param {Intent} intent */
function matchesOwnerLink(input, link, intent) {
  return (
    link._id.toString() === input.linkId &&
    link.delegationRevision === input.expectedRevision &&
    link.repoId === intent.repoId &&
    link.repoFullName === intent.repoFullName &&
    `refs/heads/${link.defaultBranchName}` === intent.ref
  )
}

/** @param {OwnerSettlementRequest} input @param {Link} link */
async function readOwnerIntent(input, link) {
  if (!link.repoId || !link.defaultBranchName) return null
  const attempt = await readPendingRef(
    link.repoId,
    `refs/heads/${link.defaultBranchName}`
  )
  if (
    !attempt ||
    attempt.attemptId !== input.attemptId ||
    attempt.projectId !== input.projectId ||
    attempt.linkId !== input.linkId ||
    attempt.recoveryAuthority?.ownerId !== input.ownerId ||
    !matchesOwnerLink(input, link, attempt)
  )
    return null
  return attempt
}

/**
 * @param {AuthorizedInstallation} scope
 * @param {MutationAuthority} leases
 * @param {number} minimumMs
 */
async function checkReadAuthority(scope, leases, minimumMs) {
  const current = await leases.reauthorize()
  if (
    current.revision !== scope.revision ||
    !matchesInstallation(current, scope)
  )
    throw pendingChanged()
  const deadlines = await Promise.all([
    leases.project.assertHeldFor(minimumMs),
    leases.owner.assertHeldFor(minimumMs),
  ])
  if (!(Math.min(...deadlines) - performance.now() >= minimumMs))
    throw pendingChanged()
  requireAvailable()
}

/**
 * @param {string} url
 * @param {string} ref
 * @param {string} token
 */
async function readGitHubRef(url, ref, token) {
  try {
    const { json, response } = await fetchJsonWithResponse(
      url,
      withProviderHttpsAgent('github', url, {
        method: 'GET',
        redirect: 'error',
        size: 64 * 1024,
        signal: AbortSignal.timeout(requestTimeoutMs),
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'Overleaf-CEP-GitHub-Sync',
        },
      })
    )
    const result = githubRef.safeParse(json)
    if (response.status === 200 && result.success && result.data.ref === ref)
      return result.data.object.sha
  } catch {
    // Transport failures and raw provider bodies cannot establish a ref.
  }
  throw new OError('GitHub pending ref could not be verified', { status: 502 })
}

/**
 * @param {InstallationClient} client
 * @param {AuthorizedInstallation} scope
 * @param {MutationAuthority} leases
 * @param {string} ref
 */
async function observeRemoteHead(client, scope, leases, ref) {
  const verified = await client.verifyRepositoryInstallation({
    repoId: scope.repoId,
    repoFullName: scope.repoFullName,
    defaultBranchName: scope.defaultBranchName,
  })
  const branch = verified.defaultBranchName
  const route = repositoryRoute(verified.repoFullName)
  if (
    !route ||
    !branch ||
    branch === '.' ||
    branch === '..' ||
    !matchesInstallation(verified, scope)
  )
    throw pendingChanged()
  const grant = await client.mintToken({
    installationId: verified.installationId,
    repositoryId: verified.repoId,
    contents: 'read',
  })
  if (grant.contents !== 'read' || grant.repositoryId !== verified.repoId)
    throw pendingChanged()

  const url = `https://api.github.com/repos/${route.path}/git/ref/heads/${encodeURIComponent(branch)}`
  await checkReadAuthority(scope, leases, readBudgetMs)
  if (!(grant.expiresAt - Date.now() >= readBudgetMs)) throw pendingChanged()
  return readGitHubRef(url, ref, grant.getAccessToken())
}

/**
 * @param {Intent} intent
 * @param {AuthorizedInstallation} scope
 * @returns {Promise<ObservedState>}
 */
async function readLocalCheckpoint(intent, scope) {
  const link = await GitHubSyncProjectStates.findOne(
    {
      _id: intent.linkId,
      projectId: intent.projectId,
      repoId: intent.repoId,
      repoFullName: intent.repoFullName,
      defaultBranchName: scope.defaultBranchName,
      delegationRevision: scope.revision,
    },
    {
      mergeStatus: 1,
      unmergedBranchName: 1,
      unmergedBranchHead: 1,
      conflictVersion: 1,
      pendingPull: 1,
      personalMergeId: 1,
      lastSyncCommit: 1,
      lastSyncVersion: 1,
    },
    { maxTimeMS: 3_000 }
  )
    .read('primary')
    .readConcern('majority')
    .lean()
  if (!link) throw pendingChanged()
  if (
    link.mergeStatus !== 'clean' ||
    link.unmergedBranchName != null ||
    link.unmergedBranchHead != null ||
    link.conflictVersion != null ||
    'pendingPull' in link ||
    'personalMergeId' in link
  )
    return 'other'
  if (
    link.lastSyncCommit === intent.expectedHead &&
    link.lastSyncVersion === intent.expectedVersion
  )
    return 'expected'
  if (
    link.lastSyncCommit === intent.intendedHead &&
    link.lastSyncVersion === intent.intendedVersion
  )
    return 'intended'
  return 'other'
}

/**
 * Inspect an unresolved outgoing attempt for its original, still-authorized
 * editor. The ref and checkpoint are observations at different boundaries.
 * Neither proves when an earlier PATCH took effect or can permit a replay.
 * @param {InstallationClient} client
 * @param {RecoveryRequest} input
 * @returns {Promise<{remoteRef: ObservedState, localCheckpoint: ObservedState}>}
 */
export async function inspectPendingOutgoingRef(client, input) {
  requireAvailable()
  const parsed = requestSchema.safeParse(input)
  if (!parsed.success) throw pendingChanged()
  const { attemptId, ...authority } = parsed.data
  return GitHubProjectDelegation.runAuthorizedMutation(
    authority,
    async (scope, leases) => {
      const request = { ...authority, attemptId }
      const initial = await readExactIntent(request, scope)
      const head = await observeRemoteHead(client, scope, leases, initial.ref)
      const latest = await readExactIntent(request, scope)
      if (!isDeepStrictEqual(initial, latest)) throw pendingChanged()
      const localCheckpoint = await readLocalCheckpoint(initial, scope)
      await checkReadAuthority(scope, leases, 1)
      return {
        remoteRef:
          head === initial.expectedHead
            ? 'expected'
            : head === initial.intendedHead
              ? 'intended'
              : 'other',
        localCheckpoint,
      }
    }
  )
}

/**
 * Server-internal owner action. It only closes a ledger receipt when both
 * already-committed anchors match. It makes no provider write and advances
 * no local checkpoint.
 * @param {InstallationClient} client
 * @param {OwnerSettlementRequest} input
 * @returns {Promise<boolean>}
 */
export async function settlePendingOutgoingRefAsOwner(client, input) {
  requireAvailable()
  const parsed = ownerRequestSchema.safeParse(input)
  if (!parsed.success) throw pendingChanged()
  const request = parsed.data
  const { projectId, ownerId, expectedRevision } = request
  return GitHubProjectDelegation.runAuthorizedOwnerRecovery(
    { projectId, ownerId, expectedRevision },
    async (link, leases) => {
      const initial = await readOwnerIntent(request, link)
      const original = initial?.recoveryAuthority
      if (
        !initial ||
        !original ||
        original.ownershipRevision !== leases.ownershipRevision ||
        !link.defaultBranchName
      )
        return false
      const scope = {
        repoId: initial.repoId,
        repoFullName: initial.repoFullName,
        defaultBranchName: link.defaultBranchName,
        installationId: original.installationId,
        revision: expectedRevision,
      }
      const reauthorize = async () => {
        const latest = await leases.reauthorize()
        if (
          !matchesOwnerLink(request, latest, initial) ||
          (await TokenManager.getConnectionGeneration(ownerId)) !==
            original.connectionGeneration
        )
          throw pendingChanged()
        return scope
      }
      const scopedLeases = { ...leases, reauthorize }
      await reauthorize()
      if ((await readLocalCheckpoint(initial, scope)) !== 'intended')
        return false
      const head = await observeRemoteHead(
        client,
        scope,
        scopedLeases,
        initial.ref
      )
      if (head !== initial.intendedHead) return false
      const observedAt = performance.now()
      const latest = await readOwnerIntent(request, link)
      if (!isDeepStrictEqual(initial, latest)) throw pendingChanged()
      const authorizeCommit = async () => {
        await checkReadAuthority(scope, scopedLeases, settlementBudgetMs)
        if (!(performance.now() - observedAt < requestTimeoutMs))
          throw pendingChanged()
      }
      await authorizeCommit()
      try {
        return await SyncStateManager.settleConfirmedOutgoingRef(
          initial,
          { ownerId, linkRevision: expectedRevision },
          authorizeCommit
        )
      } catch {
        // A lost commit acknowledgement may leave both transactional writes
        // committed. Report uncertainty without another provider observation.
        throw new OError('GitHub outgoing settlement could not be confirmed', {
          status: 409,
        })
      }
    }
  )
}

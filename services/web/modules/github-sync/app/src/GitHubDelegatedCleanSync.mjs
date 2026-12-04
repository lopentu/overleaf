// @ts-check
import { performance } from 'node:perf_hooks'
import OError from '@overleaf/o-error'
import Settings from '@overleaf/settings'
import { z } from 'zod'

import DocumentUpdaterHandler from '../../../../app/src/Features/DocumentUpdater/DocumentUpdaterHandler.mjs'
import {
  createGitHubAppSnapshotReader,
  pullSnapshotSchema,
} from './GitHubAppSnapshotReader.mjs'
import { classifyDelegatedChanges } from './GitHubDelegatedChangePlan.mjs'
import GitHubProjectDelegation from './GitHubProjectDelegation.mjs'
import { requireNoPendingPull } from './GitSyncErrors.mjs'
import HistoryManager from './HistoryManager.mjs'
import SyncStateManager from './SyncStateManager.mjs'

const objectId = z.string().regex(/^[0-9a-f]{24}$/)
const historyVersion = z.number().int().nonnegative()
const request = z.strictObject({
  mode: z.literal('delegated'),
  projectId: z.string().toLowerCase().pipe(objectId),
  editorId: objectId,
  expectedRevision: z.uuid(),
  claimConflictIsResolved: z.boolean().optional(),
  message: z.string().min(1).max(16_384),
})
const checkpoint = z.object({
  lastSyncCommit: z.string().regex(/^[0-9a-f]{40}$/),
  lastSyncVersion: historyVersion,
  mergeStatus: z.literal('clean'),
  unmergedBranchName: z.null().optional(),
  unmergedBranchHead: z.null().optional(),
  conflictVersion: z.null().optional(),
})
const flushBudgetMs = 30_250

function requireFeature() {
  if (Settings.githubSync?.projectDelegationEnabled !== true)
    throw new OError('Delegated GitHub writes are unavailable', { status: 404 })
}

function changedCheckpoint() {
  return new OError('GitHub project cannot sync from its saved checkpoint', {
    status: 409,
    githubDelegationProblem: 'checkpoint-changed',
  })
}

/** @param {ReturnType<typeof classifyDelegatedChanges>} plan */
function mixedChanges(plan) {
  const lead = 'The Overleaf project and GitHub branch both changed.'
  let detail
  if (plan.kind === 'base-unproven')
    detail = 'Their saved common file checkpoint could not be proven.'
  else if (plan.kind !== 'classified')
    detail = 'Some file changes could not be safely classified.'
  else if (plan.conflicting || plan.ancestorCollision)
    detail = 'The changes overlap and require review.'
  else if (
    plan.local.added ||
    plan.local.deleted ||
    plan.remote.added ||
    plan.remote.deleted ||
    plan.remote.mode
  )
    detail = 'File structure or permissions changed and require review.'
  else if (plan.matching && !plan.localOnly && !plan.remoteOnly)
    detail =
      'The file changes match. The checkpoints still require reconciliation.'
  else if (plan.localOnly && plan.remoteOnly)
    detail =
      'Some changes are on independent files. Two-sided sync is unavailable.'
  else detail = 'The checkpoints require reconciliation before syncing.'
  return new OError(`${lead} ${detail}`, {
    status: 409,
    githubDelegationProblem: 'mixed-changes',
  })
}

/**
 * The session actor and exact project come from route authorization.
 * Neither checkpoint nor link identity is accepted from the browser.
 * @param {Parameters<typeof createGitHubAppSnapshotReader>[0]} client
 * @param {unknown} input
 * @returns {Promise<{mergeStatus: 'clean', repoFullName: string, unmergedBranchName: null}>}
 */
export async function runDelegatedCleanSync(client, input) {
  requireFeature()
  const parsed = request.safeParse(input)
  if (!parsed.success)
    throw new OError('Invalid delegated GitHub sync request', { status: 400 })
  const {
    projectId,
    editorId,
    expectedRevision,
    message,
    claimConflictIsResolved,
  } = parsed.data
  if (claimConflictIsResolved)
    throw new OError(
      'Delegated GitHub sync cannot claim manual conflict resolution',
      { status: 409, githubDelegationProblem: 'manual-conflict' }
    )

  const selected = await SyncStateManager.getProjectState(projectId, { _id: 1 })
  if (!selected) throw changedCheckpoint()

  return GitHubProjectDelegation.runAuthorizedMutation(
    { projectId, editorId, expectedRevision, linkId: selected._id.toString() },
    async (scope, leases) => {
      const link = await SyncStateManager.getProjectState(projectId)
      requireNoPendingPull(link)
      const saved = checkpoint.safeParse(link)
      if (
        !link ||
        !saved.success ||
        link._id.toString() !== leases.binding.linkId ||
        link.repoId !== scope.repoId ||
        link.repoFullName !== scope.repoFullName ||
        link.defaultBranchName !== scope.defaultBranchName ||
        link.delegationRevision !== scope.revision ||
        scope.revision !== expectedRevision
      )
        throw changedCheckpoint()
      const baseline = link
      const { lastSyncCommit, lastSyncVersion } = saved.data
      const ref = `refs/heads/${scope.defaultBranchName}`

      async function requireNoPendingRef() {
        const ledger = await SyncStateManager.getRefUpdateLedger(
          scope.repoId,
          ref
        )
        if (ledger?.pending || ledger?.personal)
          throw new OError('GitHub ref requires settlement', {
            status: 409,
            githubDelegationProblem: 'ref-pending',
          })
      }

      /** @param {number} budget */
      async function authorizeCheckpoint(budget) {
        requireFeature()
        const current = await leases.reauthorize()
        if (
          current.repoId !== scope.repoId ||
          current.repoFullName !== scope.repoFullName ||
          current.defaultBranchName !== scope.defaultBranchName ||
          current.installationId !== scope.installationId ||
          current.revision !== scope.revision ||
          !(await SyncStateManager.matchesDelegatedPullState(
            projectId,
            baseline
          ))
        )
          throw changedCheckpoint()
        await requireNoPendingRef()
        const deadlines = await Promise.all([
          leases.project.assertHeldFor(budget),
          leases.owner.assertHeldFor(budget),
        ])
        if (!(Math.min(...deadlines) - performance.now() >= budget))
          throw changedCheckpoint()
      }

      await authorizeCheckpoint(10_250)
      const read = await createGitHubAppSnapshotReader(client)(
        scope,
        lastSyncCommit
      )
      const proof = pullSnapshotSchema.safeParse(read.snapshot)
      if (!proof.success || proof.data.baseCommit !== lastSyncCommit)
        throw changedCheckpoint()

      await authorizeCheckpoint(flushBudgetMs)
      await DocumentUpdaterHandler.promises.flushProjectToMongo(projectId)
      await authorizeCheckpoint(flushBudgetMs)
      const latest = historyVersion.safeParse(
        await HistoryManager.latestVersion(projectId)
      )
      if (!latest.success || latest.data < lastSyncVersion)
        throw changedCheckpoint()
      await authorizeCheckpoint(10_250)

      const currentVersion = latest.data
      const remoteChanged = proof.data.remoteCommit !== lastSyncCommit
      const localChanged = currentVersion !== lastSyncVersion
      if (remoteChanged && localChanged) {
        const [previous, current] = await Promise.allSettled([
          HistoryManager.getCheckpointSnapshot(projectId, lastSyncVersion),
          HistoryManager.getCheckpointSnapshot(projectId, currentVersion),
        ])
        /** @type {ReturnType<typeof classifyDelegatedChanges>} */
        const plan =
          previous.status === 'fulfilled' && current.status === 'fulfilled'
            ? classifyDelegatedChanges(
                proof.data,
                previous.value,
                current.value
              )
            : { kind: 'unsupported' }
        await authorizeCheckpoint(10_250)
        if (
          Settings.githubSync?.projectDelegationMixedWritesEnabled === true &&
          previous.status === 'fulfilled' &&
          current.status === 'fulfilled'
        ) {
          const { runDelegatedMixedUnderLease } =
            await import('./GitHubDelegatedMixedSync.mjs')
          const result = await runDelegatedMixedUnderLease(
            client,
            scope,
            leases,
            {
              link: baseline,
              read,
              previous: previous.value,
              current: current.value,
              baseVersion: lastSyncVersion,
              currentVersion,
              message,
              authorizeCheckpoint,
            }
          )
          if (result) return result
        }
        throw mixedChanges(plan)
      }

      if (localChanged) {
        const { runDelegatedCleanOutgoingUnderLease } =
          await import('./GitHubDelegatedOutgoing.mjs')
        const result = await runDelegatedCleanOutgoingUnderLease(
          client,
          scope,
          leases,
          baseline,
          {
            currentVersion,
            message,
          }
        )
        if (!result)
          throw new OError(
            'The local checkpoint has no exportable file changes',
            { status: 409, githubDelegationProblem: 'empty-diff' }
          )
        return result
      }
      if (remoteChanged) {
        const { applyDelegatedPullUnderLease } =
          await import('./GitHubDelegatedPull.mjs')
        await applyDelegatedPullUnderLease(scope, leases, baseline, read)
      }
      return {
        mergeStatus: 'clean',
        repoFullName: scope.repoFullName,
        unmergedBranchName: null,
      }
    }
  )
}

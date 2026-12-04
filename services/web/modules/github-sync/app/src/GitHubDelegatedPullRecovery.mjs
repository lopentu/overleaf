// @ts-check
import { performance } from 'node:perf_hooks'
import OError from '@overleaf/o-error'
import { z } from 'zod'

import DocumentUpdaterHandler from '../../../../app/src/Features/DocumentUpdater/DocumentUpdaterHandler.mjs'
import { branchObservationTimeoutMs } from './GitHubAppSnapshotReader.mjs'
import GitHubProjectDelegation from './GitHubProjectDelegation.mjs'
import {
  capturePullVersions,
  livePullSnapshotDigest,
  pullRecoveryEvidence,
  verifiedPullEvidence,
} from './GitHubPullEvidence.mjs'
import HistoryManager from './HistoryManager.mjs'
import SyncStateManager from './SyncStateManager.mjs'

const objectId = z.string().regex(/^[0-9a-f]{24}$/)
const gitHash = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
const requestSchema = z.strictObject({
  projectId: objectId,
  ownerId: objectId,
  expectedRevision: z.uuid().nullable(),
  attemptId: z.uuid(),
})
const proofBudgetMs = 30_250
const checkpointBudgetMs = 5_250

/** @typedef {'attempt-changed' | 'verification-missing' | 'checkpoint-changed' | 'proof-mismatch' | 'checkpoint-unconfirmed'} RecoveryReason */

/** @param {RecoveryReason} reason */
function unresolved(reason) {
  return /** @type {const} */ ({ outcome: 'unresolved', reason })
}

/**
 * Recover only a previously sealed pull. Read the approved GitHub branch
 * without writing a document or changing any GitHub ref. An authenticated
 * caller must supply the current project owner's session identity.
 * @param {unknown} input
 * @param {import('./GitHubAppSnapshotReader.mjs').ReadBranchHead} readHead
 */
export async function recoverDelegatedPull(input, readHead) {
  const parsed = requestSchema.safeParse(input)
  if (!parsed.success)
    throw new OError('Invalid delegated GitHub pull recovery request', {
      status: 400,
    })
  const { attemptId, ...authority } = parsed.data
  const { projectId } = authority
  return GitHubProjectDelegation.runAuthorizedOwnerRecovery(
    authority,
    async (link, leases) => {
      const record = link.pendingPull
      if (
        !record ||
        Object.hasOwn(record, 'mixed') ||
        record.attemptId !== attemptId
      )
        return unresolved('attempt-changed')
      if (Object.hasOwn(record, 'structural')) {
        const { recoverStructuralPullUnderLease } =
          await import('./GitHubDelegatedStructuralPull.mjs')
        return recoverStructuralPullUnderLease({
          projectId,
          ownerId: authority.ownerId,
          expectedRevision: authority.expectedRevision,
          attemptId,
          link,
          leases,
          readHead,
        })
      }
      const prepared = pullRecoveryEvidence.safeParse(record.recovery)
      const verified = verifiedPullEvidence.safeParse(record.verified)
      if (!prepared.success || !verified.success)
        return unresolved('verification-missing')
      const evidence = prepared.data
      const activeRevision = z.uuid().safeParse(link.delegationRevision)
      const approvedInstallation = z
        .number()
        .int()
        .positive()
        .safeParse(evidence.installationId ?? link.delegation?.installationId)
      const { version, documentVersionsDigest } = verified.data
      const pull = {
        attemptId: record.attemptId,
        editorId: record.editorId,
        remoteCommit: record.remoteCommit,
        startedAt: record.startedAt,
        recovery: evidence,
        verified: verified.data,
      }
      if (
        link._id.toString() !== evidence.linkId ||
        link.repoId !== evidence.repoId ||
        link.repoFullName !== evidence.repoFullName ||
        link.defaultBranchName !== evidence.defaultBranchName ||
        link.lastSyncCommit !== evidence.baseCommit ||
        link.lastSyncVersion !== evidence.baseVersion ||
        !activeRevision.success ||
        !approvedInstallation.success ||
        link.mergeStatus !== 'clean' ||
        link.unmergedBranchName != null ||
        link.unmergedBranchHead != null ||
        link.conflictVersion != null ||
        !gitHash.safeParse(pull.remoteCommit).success ||
        pull.remoteCommit === evidence.baseCommit ||
        version < evidence.baseVersion
      )
        return unresolved('checkpoint-changed')

      const scope = {
        repoId: evidence.repoId,
        repoFullName: evidence.repoFullName,
        defaultBranchName: evidence.defaultBranchName,
        installationId: approvedInstallation.data,
        revision: activeRevision.data,
      }

      /** @param {typeof link} current */
      function matchesInstallationBinding(current) {
        const grant = current.delegation
        return grant
          ? grant.repoId === scope.repoId &&
              grant.repoFullName === scope.repoFullName &&
              grant.defaultBranchName === scope.defaultBranchName &&
              grant.installationId === scope.installationId
          : evidence.installationId !== undefined
      }

      /** @param {number} budget */
      async function stillAuthorized(budget) {
        const current = await leases.reauthorize()
        if (
          current._id.toString() !== evidence.linkId ||
          current.delegationRevision !== scope.revision ||
          current.repoId !== scope.repoId ||
          current.repoFullName !== scope.repoFullName ||
          current.defaultBranchName !== scope.defaultBranchName ||
          !matchesInstallationBinding(current)
        )
          return false
        const existingRef = await SyncStateManager.getRefUpdateLedger(
          evidence.repoId,
          `refs/heads/${evidence.defaultBranchName}`
        )
        if (
          existingRef?.pending ||
          !(await SyncStateManager.matchesDelegatedPullState(
            projectId,
            link,
            pull
          ))
        )
          return false
        const deadlines = await Promise.all([
          leases.project.assertHeldFor(budget),
          leases.owner.assertHeldFor(budget),
        ])
        return Math.min(...deadlines) - performance.now() >= budget
      }

      if (!(await stillAuthorized(proofBudgetMs)))
        return unresolved('checkpoint-changed')
      await DocumentUpdaterHandler.promises.flushProjectToMongo(projectId)
      if (!(await stillAuthorized(proofBudgetMs)))
        return unresolved('checkpoint-changed')
      if ((await HistoryManager.latestVersion(projectId)) !== version)
        return unresolved('proof-mismatch')
      const files = await HistoryManager.getProjectSnapshot(projectId, version)
      const actualVersions = await capturePullVersions(
        projectId,
        evidence.documents
      )
      if (
        livePullSnapshotDigest(files) !== evidence.snapshotDigest ||
        actualVersions !== documentVersionsDigest ||
        (await HistoryManager.latestVersion(projectId)) !== version
      )
        return unresolved('proof-mismatch')
      if (!(await stillAuthorized(branchObservationTimeoutMs + 250)))
        return unresolved('checkpoint-changed')
      try {
        if ((await readHead(scope)) !== pull.remoteCommit)
          return unresolved('proof-mismatch')
      } catch {
        return unresolved('proof-mismatch')
      }
      const freshUntil = performance.now() + 10_000
      if (
        !(await stillAuthorized(checkpointBudgetMs)) ||
        !(performance.now() < freshUntil)
      )
        return unresolved('checkpoint-changed')
      // Advance to the exact sealed version. Any edits after that version
      // stay ahead of the checkpoint and remain available to sync separately.
      if (
        !(await SyncStateManager.finishDelegatedPull(
          projectId,
          link,
          pull,
          version
        ).catch(() => false))
      )
        return unresolved('checkpoint-unconfirmed')
      return /** @type {const} */ ({
        outcome: 'settled',
        lastSyncCommit: pull.remoteCommit,
        lastSyncVersion: version,
      })
    }
  )
}

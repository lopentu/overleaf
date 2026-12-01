// @ts-check
import { performance } from 'node:perf_hooks'
import api from './GitHubApiClient.mjs'
import { personalGraphqlRequestTimeoutMs } from './GitHubPersonalAppend.mjs'
import { personalAppendHistoryDigest } from './GitHubPersonalAppendPlan.mjs'
import GitHubProjectDelegation from './GitHubProjectDelegation.mjs'
import HistoryManager from './HistoryManager.mjs'
import SyncStateManager from './SyncStateManager.mjs'
import { InvalidTokenError } from './GitSyncErrors.mjs'

const databaseBudgetMs = 5_000

/** @param {'attempt-changed' | 'checkpoint-changed' | 'ref-pending'} reason */
function unresolved(reason) {
  return /** @type {const} */ ({ outcome: 'unresolved', reason })
}

/**
 * Settle only the current owner's exact attempt. An observed commit proves
 * the current Git result, without attributing that commit to the original request.
 * @param {{projectId: string, ownerId: string, linkId: string, attemptId: string}} request
 */
export function recoverPersonalAppendAsOwner(request) {
  return GitHubProjectDelegation.runAuthorizedPersonalAppendRecovery(
    request,
    async (link, authority) => {
      const { projectId, ownerId, attemptId } = request
      const journal = await SyncStateManager.readPersonalAppendRecovery(
        projectId,
        link
      )
      if (
        !journal ||
        journal.intent.attemptId !== attemptId ||
        journal.intent.ownerId !== ownerId ||
        journal.intent.ownershipRevision !== authority.ownershipRevision
      )
        return unresolved('attempt-changed')

      const { intent, phase } = journal
      if (phase === 'prepared') {
        const retired = await SyncStateManager.retirePreparedPersonalAppend(
          intent,
          async () => {
            await authority.reauthorize(databaseBudgetMs)
            return true
          }
        )
        return retired
          ? /** @type {const} */ ({
              outcome: 'settled',
              effect: 'not-dispatched',
            })
          : unresolved('attempt-changed')
      }

      const snapshot = await HistoryManager.getCheckpointSnapshot(
        projectId,
        intent.intendedVersion
      ).catch(() => null)
      if (personalAppendHistoryDigest(snapshot) !== intent.snapshotDigest)
        return unresolved('checkpoint-changed')

      return authority
        .withOwnerCredential(async (token, reauthorize) => {
          await reauthorize(personalGraphqlRequestTimeoutMs + 1_000)
          const observed = await api.observePersonalAppendCommit(token, {
            repoId: intent.repoId,
            repositoryNodeId: intent.repositoryNodeId,
            repoFullName: intent.repoFullName,
            defaultBranchName: intent.defaultBranchName,
            refId: intent.refNodeId,
            expectedHeadOid: intent.expectedHead,
            expectedTreeOid: intent.expectedTreeOid,
            ...(journal.commitOid && { confirmedCommitOid: journal.commitOid }),
          })
          if (!observed) return unresolved('ref-pending')
          const observedAt = performance.now()
          const settled = await SyncStateManager.settleObservedPersonalAppend(
            intent,
            phase,
            observed,
            async () => {
              await reauthorize(databaseBudgetMs)
              return (
                performance.now() - observedAt < personalGraphqlRequestTimeoutMs
              )
            }
          )
          return settled
            ? /** @type {const} */ ({ outcome: 'settled', effect: 'observed' })
            : unresolved('attempt-changed')
        })
        .catch(error => {
          if (error instanceof InvalidTokenError)
            return unresolved('ref-pending')
          throw error
        })
    }
  )
}

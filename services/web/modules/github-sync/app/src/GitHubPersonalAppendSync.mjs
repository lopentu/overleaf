// @ts-check
import {
  GitConflictError,
  GitHubPersonalMergePendingError,
} from './GitSyncErrors.mjs'
import api from './GitHubApiClient.mjs'
import {
  personalAppendLimits,
  personalGraphqlRequestTimeoutMs,
} from './GitHubPersonalAppend.mjs'
import {
  expectedPersonalAppendTree,
  planPersonalAppendFiles,
} from './GitHubPersonalAppendPlan.mjs'
import HistoryManager from './HistoryManager.mjs'
import SyncStateManager from './SyncStateManager.mjs'

const databaseBudgetMs = 5_000
// Leave a margin for the handoff from the lease check to the HTTP transport.
const dispatchBudgetMs = personalGraphqlRequestTimeoutMs + 1_000
const dispatchBudgetWithCommitMs = dispatchBudgetMs + 3_000

/** @typedef {import('./SyncStateManager.mjs').PersonalAppendIntent} AppendIntent */
/** @typedef {Omit<AppendIntent, 'refNodeId' | 'expectedTreeOid' | 'snapshotDigest'>} AppendBaseline */

/**
 * Publish one verified fast-forward while the caller holds the exact project
 * and acting credential leases. The ledger owns settlement of both claims.
 * @param {{baseline: AppendBaseline, token: string,
 *   message: {headline: string, body?: string},
 *   assertOwned: (minimumMs: number, attemptId?: string) => Promise<number>}} input
 * @returns {Promise<boolean>} Whether the append settled both claims.
 */
export async function runPersonalAppend({
  baseline,
  token,
  message,
  assertOwned,
}) {
  const {
    projectId,
    attemptId,
    expectedHead,
    expectedVersion,
    intendedVersion,
  } = baseline
  const authorize = async () => {
    await assertOwned(databaseBudgetMs, attemptId)
    return true
  }
  const authorizeDispatch = async () => {
    await assertOwned(dispatchBudgetWithCommitMs, attemptId)
    return true
  }
  await authorize()
  const [previous, current] = await Promise.all([
    HistoryManager.getCheckpointSnapshot(projectId, expectedVersion),
    HistoryManager.getCheckpointSnapshot(projectId, intendedVersion),
  ])
  const plan = await planPersonalAppendFiles(
    previous,
    current,
    (path, limit) =>
      HistoryManager.getCheckpointFileBytes(
        projectId,
        intendedVersion,
        path,
        limit
      ),
    personalAppendLimits
  )
  if (!plan.additions.length && !plan.deletions.length) return false

  const { repoId, repositoryNodeId, repoFullName, defaultBranchName } = baseline
  const target = await api.getPersonalAppendTarget(token, {
    repoId,
    repositoryNodeId,
    repoFullName,
    defaultBranchName,
  })
  if (target.headOid !== expectedHead)
    throw new GitConflictError(
      'GitHub branch changed before sync. Retry sync.',
      {
        status: 409,
      }
    )
  const reply = await api.readPersonalAppendTree(token, target)
  const expectedTreeOid = expectedPersonalAppendTree(
    reply,
    target.headTreeOid,
    plan
  )
  const intent = Object.freeze({
    ...baseline,
    refNodeId: target.refId,
    expectedTreeOid,
    snapshotDigest: plan.resultDigest,
  })
  if (!(await SyncStateManager.preparePersonalAppend(intent, authorize)))
    throw new GitHubPersonalMergePendingError()

  let dispatchAdmitted = false
  let commitOid
  try {
    const result = await api.appendPersonalCommit(
      token,
      target,
      {
        expectedHeadOid: expectedHead,
        expectedTreeOid,
        clientMutationId: attemptId,
        message,
        additions: plan.additions,
        deletions: plan.deletions,
      },
      async () => {
        if (
          dispatchAdmitted ||
          !(await SyncStateManager.beginPersonalAppend(
            intent,
            authorizeDispatch
          ))
        )
          throw new GitHubPersonalMergePendingError()
        dispatchAdmitted = true
        return assertOwned(dispatchBudgetMs, attemptId)
      }
    )
    commitOid = result.commitOid
  } catch (error) {
    if (!dispatchAdmitted)
      await SyncStateManager.retirePreparedPersonalAppend(
        intent,
        authorize
      ).catch(() => false)
    throw error
  }

  if (
    !dispatchAdmitted ||
    !(await SyncStateManager.verifyPersonalAppend(
      intent,
      commitOid,
      authorize
    )) ||
    !(await SyncStateManager.finishPersonalAppend(intent, commitOid, authorize))
  )
    throw new GitHubPersonalMergePendingError()
  return true
}

// @ts-check
import OError from '@overleaf/o-error'

import { performance } from 'node:perf_hooks'
import {
  updateDelegatedRef,
  updateDelegatedRefUnderLease,
} from './GitHubDelegatedRefUpdate.mjs'
import SyncStateManager from './SyncStateManager.mjs'

/** @typedef {import('./GitHubDelegatedRefUpdate.mjs').PendingRefUpdate} PendingRefUpdate */
/** @typedef {import('./GitHubOutgoingRefAuthority.mjs').OutgoingRefAuthority} OutgoingRefAuthority */
/** @typedef {PendingRefUpdate & {recoveryAuthority?: OutgoingRefAuthority}} JournaledRefUpdate */
/** @typedef {(recordPending: (intent: PendingRefUpdate) => Promise<void>) => ReturnType<typeof updateDelegatedRef>} RefDispatcher */

/**
 * Internal caller for one guarded update. A missing claim acknowledgement,
 * an uncertain result, or interruption leaves any recorded intent in place.
 * @param {Parameters<typeof updateDelegatedRef>[0]} client
 * @param {Parameters<typeof updateDelegatedRef>[1]} request
 * @returns {ReturnType<typeof updateDelegatedRef>}
 */
export async function updateDelegatedRefWithLedger(client, request) {
  return withRefLedger(record => updateDelegatedRef(client, request, record))
}

/**
 * Keep the pending intent through both provider dispatch and exact local
 * checkpoint. An interruption or failed acknowledgement at either boundary
 * leaves the repository/ref fenced for separate reconciliation.
 * @param {Parameters<typeof updateDelegatedRefUnderLease>[0]} client
 * @param {Parameters<typeof updateDelegatedRefUnderLease>[1]} scope
 * @param {Parameters<typeof updateDelegatedRefUnderLease>[2]} leases
 * @param {Parameters<typeof updateDelegatedRefUnderLease>[3]} request
 * @param {OutgoingRefAuthority} recoveryAuthority
 */
export async function updateDelegatedRefWithCheckpoint(
  client,
  scope,
  leases,
  request,
  recoveryAuthority
) {
  return withRefLedger(
    record =>
      updateDelegatedRefUnderLease(client, scope, leases, request, record),
    async intent => {
      const current = await leases.reauthorize()
      if (
        current.revision !== scope.revision ||
        current.installationId !== scope.installationId ||
        current.repoId !== scope.repoId ||
        current.repoFullName !== scope.repoFullName ||
        current.defaultBranchName !== scope.defaultBranchName
      )
        throw new OError('GitHub ref requires local settlement', {
          status: 409,
          githubDelegationProblem: 'ref-pending',
        })
      const databaseBudgetMs = 5_000
      const deadlines = await Promise.all([
        leases.project.assertHeldFor(databaseBudgetMs),
        leases.owner.assertHeldFor(databaseBudgetMs),
      ])
      if (
        !(Math.min(...deadlines) - performance.now() >= databaseBudgetMs) ||
        !(await SyncStateManager.commitOutgoingCheckpoint(intent).catch(
          // A lost acknowledgement can mean the compare-and-set committed.
          // Keep the pending intent and avoid returning raw database errors.
          () => false
        ))
      )
        throw new OError('GitHub ref requires local settlement', {
          status: 409,
          githubDelegationProblem: 'ref-pending',
        })
    },
    recoveryAuthority
  )
}

/**
 * @param {RefDispatcher} dispatch
 * @param {(intent: JournaledRefUpdate) => Promise<void>} [settleConfirmed]
 * @param {OutgoingRefAuthority} [recoveryAuthority]
 */
async function withRefLedger(dispatch, settleConfirmed, recoveryAuthority) {
  /** @type {{intent?: JournaledRefUpdate}} */
  const claim = {}
  let attemptedClaim = false
  const result = await dispatch(async intent => {
    if (attemptedClaim)
      throw new OError('Unexpected second GitHub ref update claim', {
        status: 409,
      })
    attemptedClaim = true
    const journaled = recoveryAuthority
      ? { ...intent, recoveryAuthority }
      : intent
    await SyncStateManager.claimRefUpdate(journaled)
    claim.intent = journaled
  })

  const { intent } = claim
  if (!intent && result.outcome === 'not-dispatched') return result
  if (!intent || result.attemptId !== intent.attemptId)
    throw new OError('GitHub ref update intent does not match the operation', {
      status: 409,
    })
  if (result.outcome === 'confirmed' && settleConfirmed)
    await settleConfirmed(intent)
  if (result.outcome !== 'uncertain')
    await SyncStateManager.finishRefUpdate(intent, result.outcome)
  return result
}

// @ts-check
import { performance } from 'node:perf_hooks'

import { createGitHubAppSnapshotReader } from './GitHubAppSnapshotReader.mjs'
import {
  loadOwnerMixedPublication,
  matchesOwnerMixedPublication,
  settleMixedOperation,
} from './GitHubDelegatedMixedJournal.mjs'
import { observeMixedRecoveryCheckpoint } from './GitHubDelegatedMixedLocal.mjs'
import GitHubProjectDelegation from './GitHubProjectDelegation.mjs'
import TokenManager from './TokenManager.mjs'

/** @typedef {Parameters<typeof createGitHubAppSnapshotReader>[0]} InstallationClient */
/** @typedef {Parameters<typeof loadOwnerMixedPublication>[1]} OwnerAuthority */
/** @typedef {OwnerAuthority['binding'] & {attemptId: string}} Request */
/** @param {'attempt-changed' | 'proof-mismatch' | 'checkpoint-unconfirmed'} reason */
const unresolved = reason =>
  /** @type {const} */ ({ outcome: 'unresolved', reason })

/**
 * Reconcile a published mixed attempt using the original owner's identity
 * and the durable installation binding. The current grant can be revoked or
 * replaced. Two scoped Git reads bracket the complete local proof.
 * Recovery cannot create an object, edit a document, or update a Git ref.
 * @param {InstallationClient} client @param {Request} request
 */
export async function recoverMixedOperationAsOwner(client, request) {
  const { attemptId, linkId, ...authority } = request
  return GitHubProjectDelegation.runAuthorizedOwnerRecovery(
    authority,
    async (link, ownerRecovery) => {
      if (link._id.toString() !== linkId) return unresolved('attempt-changed')
      /** @type {OwnerAuthority} */
      const leases = {
        project: ownerRecovery.project,
        owner: ownerRecovery.owner,
        binding: Object.freeze({ ...authority, linkId }),
        reauthorize: async () => ({
          link: await ownerRecovery.reauthorize(),
          ownershipRevision: ownerRecovery.ownershipRevision,
          connectionGeneration: await TokenManager.getConnectionGeneration(
            authority.ownerId
          ),
        }),
      }
      const pending = await loadOwnerMixedPublication(attemptId, leases)
      if (!pending) return unresolved('attempt-changed')
      const { intent, gitProof, publicationId } = pending
      const scope = { ...intent.scope, revision: authority.expectedRevision }
      const read = createGitHubAppSnapshotReader(client)
      const observe = async () => {
        const current = await read(scope, gitProof.parentCommit)
        return (
          current.snapshot.remoteCommit === gitProof.commit &&
          current.treeHeads.remote === gitProof.treeSha
        )
      }
      let local
      let freshUntil
      try {
        if (
          !(await matchesOwnerMixedPublication(
            intent,
            gitProof,
            publicationId,
            leases,
            10_250
          )) ||
          !(await observe())
        )
          return unresolved('proof-mismatch')
        local = await observeMixedRecoveryCheckpoint(intent.plan, () =>
          matchesOwnerMixedPublication(
            intent,
            gitProof,
            publicationId,
            leases,
            30_250
          )
        )
        if (!local) return unresolved('proof-mismatch')
        freshUntil = performance.now() + 10_000
        if (
          !(await matchesOwnerMixedPublication(
            intent,
            gitProof,
            publicationId,
            leases,
            10_250
          )) ||
          !(await observe())
        )
          return unresolved('proof-mismatch')
      } catch {
        return unresolved('proof-mismatch')
      }
      try {
        if (
          await settleMixedOperation(
            intent,
            gitProof,
            {
              ...local,
              remoteHead: gitProof.commit,
              remoteTreeSha: gitProof.treeSha,
            },
            leases,
            publicationId,
            freshUntil
          )
        )
          return /** @type {const} */ ({ outcome: 'settled' })
        return unresolved('proof-mismatch')
      } catch {
        // A lost commit acknowledgement can leave the exact atomic receipt
        // committed. The owner can refresh without replaying either write.
        return unresolved('checkpoint-unconfirmed')
      }
    }
  )
}

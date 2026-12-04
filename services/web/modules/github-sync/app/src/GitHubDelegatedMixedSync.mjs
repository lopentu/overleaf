// @ts-check
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import OError from '@overleaf/o-error'
import Settings from '@overleaf/settings'

import {
  createGitHubAppSnapshotReader,
  gitBlobSha,
} from './GitHubAppSnapshotReader.mjs'
import { readDelegatedFileCheckpoints } from './GitHubDelegatedChangePlan.mjs'
import { writeDelegatedFastForwardCommit } from './GitHubDelegatedCommit.mjs'
import {
  admitMixedOperation,
  claimMixedRefDispatch,
  finishMixedOperationUnderLease,
  matchesMixedJournal,
  matchesMixedPublication,
  sealMixedCommit,
  verifyMixedOutcome,
} from './GitHubDelegatedMixedJournal.mjs'
import {
  applyMixedLocalDocuments,
  observeMixedLocalCheckpoint,
} from './GitHubDelegatedMixedLocal.mjs'
import { planDelegatedMixedDocuments } from './GitHubDelegatedMixedPlan.mjs'
import { updateDelegatedRefUnderLease } from './GitHubDelegatedRefUpdate.mjs'
import { captureImportTargets } from './GitMerge.mjs'
import HistoryManager from './HistoryManager.mjs'

/** @typedef {Parameters<typeof createGitHubAppSnapshotReader>[0]} InstallationClient */
/** @typedef {Parameters<ReturnType<typeof createGitHubAppSnapshotReader>>[0]} Scope */
/** @typedef {Parameters<typeof admitMixedOperation>[2]} EditorAuthority */
/** @typedef {NonNullable<Awaited<ReturnType<typeof import('./SyncStateManager.mjs').default.getProjectState>>>} Link */
/** @typedef {Awaited<ReturnType<ReturnType<typeof createGitHubAppSnapshotReader>>>} Snapshot */

function enabled() {
  const config = Settings.githubSync
  return (
    config?.projectDelegationEnabled === true &&
    config.projectDelegationWritesEnabled === true &&
    config.projectDelegationMixedWritesEnabled === true
  )
}

function unresolved() {
  return new OError('Mixed GitHub sync needs review before retrying', {
    status: 409,
    githubDelegationProblem: 'mixed-changes',
  })
}

/**
 * Run the verified disjoint path under the existing original editor and owner
 * credential leases. Plans that cannot be proved are rejected before journal
 * admission. After admission, every uncertain boundary preserves the journal.
 * @param {InstallationClient} client @param {Scope} scope @param {EditorAuthority} leases
 * @param {{link: Link, read: Snapshot, previous: unknown, current: unknown, baseVersion: number, currentVersion: number, message: string, authorizeCheckpoint: (minimumMs: number) => Promise<void>}} input
 */
export async function runDelegatedMixedUnderLease(
  client,
  scope,
  leases,
  input
) {
  if (!enabled()) return null
  const { projectId } = leases.binding
  const {
    read,
    previous,
    current,
    baseVersion,
    currentVersion,
    authorizeCheckpoint,
    message,
  } = input
  const grant = input.link.delegation
  if (!grant) return null
  const files = readDelegatedFileCheckpoints(read.snapshot, previous, current)
  if (files.kind !== 'verified') return null
  const paths = [...files.base]
    .filter(
      ([path, base]) =>
        files.current.get(path)?.sha !== base.sha ||
        files.remote.get(path)?.sha !== base.sha
    )
    .map(([path]) => path)
  if (paths.length > 8) return null
  /** @type {Map<string, Buffer>} */
  const outgoing = new Map()
  /** @type {Map<string, Buffer>} */
  const incoming = new Map()
  let plan
  try {
    await authorizeCheckpoint(30_250)
    const diff = await HistoryManager.getCheckpointFileTreeDiff(
      projectId,
      baseVersion,
      currentVersion
    )
    const targets = await captureImportTargets(projectId, paths)
    plan = await planDelegatedMixedDocuments({
      checkpoint: {
        projectId,
        baseCommit: read.snapshot.baseCommit,
        baseVersion,
        currentVersion,
      },
      git: read.snapshot,
      treeHeads: read.treeHeads,
      previousHistory: previous,
      currentHistory: current,
      historyDiff: diff,
      targets,
      readLocalBlob: async (version, path, maxBytes) => {
        const bytes = await HistoryManager.getCheckpointFileBytes(
          projectId,
          version,
          path,
          maxBytes
        )
        outgoing.set(path, bytes)
        return bytes
      },
      readRemoteBlob: async (entry, maxBytes) => {
        const bytes = await read.readBlob(entry, maxBytes)
        incoming.set(entry.path, bytes)
        return bytes
      },
    })
  } catch {
    return null
  }
  if (!plan || !enabled()) return null
  const { checkpoint, remoteTreeSha, resultTreeSha } = plan
  const readHead = createGitHubAppSnapshotReader(client)
  const observe = async () => {
    if (!enabled()) throw unresolved()
    const observed = await readHead(scope, checkpoint.remoteCommit)
    return {
      head: observed.snapshot.remoteCommit,
      treeSha: observed.treeHeads.remote,
    }
  }

  try {
    await authorizeCheckpoint(10_250)
    const stored = await admitMixedOperation(
      {
        attemptId: randomUUID(),
        message,
        plan,
        grant: {
          ownerId: grant.ownerId,
          ownershipRevision: grant.ownershipRevision ?? null,
          connectionGeneration: grant.connectionGeneration,
        },
      },
      scope,
      leases
    )
    if (!stored) throw unresolved()
    const changed = new Map(
      plan.outgoing.map(change => [change.path, change.resultSha])
    )
    const commit = await writeDelegatedFastForwardCommit(
      client,
      scope,
      {
        ...leases,
        reauthorize: async () => {
          if (
            !enabled() ||
            !(await matchesMixedJournal(stored, undefined, leases, 10_250))
          )
            throw unresolved()
          return leases.reauthorize()
        },
      },
      {
        parentCommit: checkpoint.remoteCommit,
        expectedParentTree: remoteTreeSha,
        expectedResultTree: resultTreeSha,
        message,
        upsertPaths: [...changed.keys()],
        deletePaths: [],
        readBlob: async path => {
          const bytes = outgoing.get(path)
          if (
            !Buffer.isBuffer(bytes) ||
            gitBlobSha(bytes) !== changed.get(path)
          )
            throw unresolved()
          return bytes.toString('base64')
        },
      }
    )
    if (!commit) throw unresolved()
    const gitProof = {
      commit,
      parentCommit: checkpoint.remoteCommit,
      treeSha: resultTreeSha,
    }
    if (!(await sealMixedCommit(stored, gitProof, leases))) throw unresolved()
    const applied = await applyMixedLocalDocuments(
      stored,
      gitProof,
      {
        observe,
        readBlob: async (path, sha, maxBytes) => {
          const bytes = incoming.get(path)
          if (
            !Buffer.isBuffer(bytes) ||
            bytes.length > maxBytes ||
            gitBlobSha(bytes) !== sha
          )
            throw unresolved()
          return bytes
        },
      },
      leases
    )
    if (applied.outcome !== 'local-verified') throw unresolved()
    /** @type {string | undefined} */
    let publicationId
    const dispatch = await updateDelegatedRefUnderLease(
      client,
      scope,
      {
        ...leases,
        reauthorize: async () => {
          if (
            !enabled() ||
            !publicationId ||
            !(await matchesMixedPublication(
              stored,
              gitProof,
              publicationId,
              leases,
              10_250
            ))
          )
            throw unresolved()
          return leases.reauthorize()
        },
      },
      {
        ...leases.binding,
        repoFullName: scope.repoFullName,
        expectedHead: checkpoint.remoteCommit,
        intendedHead: commit,
        expectedVersion: checkpoint.baseVersion,
        intendedVersion: applied.historyVersion,
      },
      async request => {
        if (!enabled()) throw unresolved()
        const local = await observeMixedLocalCheckpoint(
          stored,
          gitProof,
          plan,
          leases
        )
        if (
          !local ||
          !(await claimMixedRefDispatch(
            stored,
            gitProof,
            local,
            leases,
            request
          ))
        )
          throw unresolved()
        publicationId = request.attemptId
      }
    )
    if (
      !publicationId ||
      dispatch.attemptId !== publicationId ||
      dispatch.outcome === 'not-dispatched'
    )
      throw unresolved()
    const visible = await observe()
    if (visible.head !== commit || visible.treeSha !== resultTreeSha)
      throw unresolved()
    const local = await observeMixedLocalCheckpoint(
      stored,
      gitProof,
      plan,
      leases,
      publicationId
    )
    if (!local) throw unresolved()
    const freshUntil = performance.now() + 10_000
    const final = await observe()
    if (final.head !== commit || final.treeSha !== resultTreeSha)
      throw unresolved()
    const observed = {
      ...local,
      remoteHead: final.head,
      remoteTreeSha: final.treeSha,
    }
    if (
      !(await verifyMixedOutcome(
        stored,
        gitProof,
        observed,
        leases,
        publicationId
      )) ||
      !(await finishMixedOperationUnderLease(
        stored,
        gitProof,
        observed,
        leases,
        publicationId,
        freshUntil
      ))
    )
      throw unresolved()
    return /** @type {const} */ ({
      mergeStatus: 'clean',
      repoFullName: scope.repoFullName,
      unmergedBranchName: null,
    })
  } catch {
    throw unresolved()
  }
}

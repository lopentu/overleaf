// @ts-check
import { createHash, randomUUID } from 'node:crypto'
import fsPromises from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { Readable } from 'node:stream'
import OError from '@overleaf/o-error'
import Settings from '@overleaf/settings'
import logger from '@overleaf/logger'
import { z } from 'zod'

import DocumentUpdaterHandler from '../../../../app/src/Features/DocumentUpdater/DocumentUpdaterHandler.mjs'
import UpdateMerger from '../../../../app/src/Features/ThirdPartyDataStore/UpdateMerger.mjs'
import FileTypeManager from '../../../../app/src/Features/Uploads/FileTypeManager.mjs'
import {
  captureImportTargets,
  getEntryHash,
  validateFileName,
} from './GitMerge.mjs'
import {
  branchObservationTimeoutMs,
  maxSnapshotBlobBytes,
  pullSnapshotSchema,
  snapshotGitHash,
} from './GitHubAppSnapshotReader.mjs'
import { requireDelegatedPaths } from './GitHubExportPlan.mjs'
import GitHubProjectDelegation from './GitHubProjectDelegation.mjs'
import {
  capturePullVersions,
  livePullSnapshotDigest,
  maxPullDocuments,
  pullSnapshotDigest,
} from './GitHubPullEvidence.mjs'
import {
  GitHubPullPendingError,
  requireNoPendingPull,
} from './GitSyncErrors.mjs'
import HistoryManager from './HistoryManager.mjs'
import SyncStateManager from './SyncStateManager.mjs'

const maxBatchBytes = 2 * 1024 * 1024
const objectId = z.string().regex(/^[0-9a-f]{24}$/)
const inputSchema = z.strictObject({
  projectId: objectId,
  editorId: objectId,
  linkId: objectId,
  expectedRevision: z.uuid(),
})
/** @typedef {import('./GitHubProjectDelegation.mjs').AuthorizedInstallation} Scope */
/** @typedef {import('./GitHubProjectDelegation.mjs').BoundMutationAuthority} BoundMutationAuthority */
/** @typedef {import('./GitHubProjectDelegation.mjs').MutationAuthority} MutationAuthority */
/** @typedef {import('./SyncStateManager.mjs').PendingPull} PendingPull */
/** @typedef {import('./GitHubAppSnapshotReader.mjs').ReadSnapshotBlob} ReadSnapshotBlob */
/** @typedef {(scope: Scope, baseCommit: string) => Promise<{snapshot: unknown, treeHeads?: unknown, readBlob: ReadSnapshotBlob, readHead: () => Promise<string>}>} ReadVerifiedSnapshot */
/** @typedef {Awaited<ReturnType<typeof SyncStateManager.getProjectState>>} Link */
/** @typedef {{lastSyncCommit: string, lastSyncVersion: number}} PullCheckpoint */
/** @typedef {z.infer<typeof inputSchema>} PullRequest */
/** @typedef {(request: PullRequest, operation: (scope: Scope, leases: MutationAuthority) => Promise<PullCheckpoint>) => Promise<PullCheckpoint>} UseMutationScope */

function requireFeature() {
  if (Settings.githubSync?.projectDelegationEnabled !== true) {
    throw new OError('Delegated GitHub pull is unavailable', { status: 404 })
  }
}

function unsupported() {
  return new OError(
    'Delegated GitHub pull requires a clean fast-forward of existing editable documents',
    { status: 409 }
  )
}

function branchChanged() {
  return new OError('The approved GitHub branch could not be verified', {
    status: 409,
    githubDelegationProblem: 'checkpoint-changed',
  })
}

/** @param {Scope} a @param {Scope} b */
function sameScope(a, b) {
  return (
    a.repoId === b.repoId &&
    a.repoFullName === b.repoFullName &&
    a.defaultBranchName === b.defaultBranchName &&
    a.installationId === b.installationId &&
    a.revision === b.revision
  )
}

/** @param {Scope} scope */
async function requireNoPendingPush(scope) {
  const ledger = await SyncStateManager.getRefUpdateLedger(
    scope.repoId,
    `refs/heads/${scope.defaultBranchName}`
  )
  if (ledger?.pending) throw new GitHubPullPendingError()
}

/** @param {import('./GitHubAppSnapshotReader.mjs').VerifiedSnapshot} snapshot */
function changedDocuments(snapshot) {
  const base = new Map(snapshot.base.map(entry => [entry.path, entry]))
  const remote = new Map(snapshot.remote.map(entry => [entry.path, entry]))
  if (
    base.size !== snapshot.base.length ||
    remote.size !== snapshot.remote.length ||
    base.size !== remote.size
  )
    throw unsupported()
  const updates = []
  for (const [path, previous] of base) {
    const next = remote.get(path)
    if (
      validateFileName(path) ||
      !next ||
      next.type !== previous.type ||
      next.mode !== previous.mode
    )
      throw unsupported()
    if (next.type === 'tree' || next.sha === previous.sha) continue
    if (next.type !== 'blob' || !['100644', '100755'].includes(next.mode))
      throw unsupported()
    updates.push(next)
  }
  if (
    updates.length > maxPullDocuments ||
    (snapshot.baseCommit === snapshot.remoteCommit && updates.length !== 0)
  )
    throw unsupported()
  requireDelegatedPaths(updates.map(update => update.path))
  return updates
}

/**
 * Apply a trusted, App-credential verified and pinned fast-forward snapshot.
 * No caller from the public router until the provider reader and recovery
 * path can meet this contract.
 * @param {unknown} input
 * @param {ReadVerifiedSnapshot} readVerifiedSnapshot
 */
export async function applyDelegatedPull(input, readVerifiedSnapshot) {
  requireFeature()
  const parsed = inputSchema.safeParse(input)
  if (!parsed.success)
    throw new OError('Invalid delegated GitHub pull', { status: 400 })
  const request = parsed.data
  const { linkId, ...authority } = request

  const initialScope = await GitHubProjectDelegation.runAuthorized(
    authority,
    async scope => scope
  )
  const baseline = await SyncStateManager.getProjectState(authority.projectId)
  return applyBoundPull(
    request,
    initialScope,
    baseline,
    readVerifiedSnapshot,
    GitHubProjectDelegation.runAuthorizedMutation
  )
}

/**
 * Continue through the exact project and owner leases held by the dispatcher.
 * @param {Scope} scope
 * @param {BoundMutationAuthority} leases
 * @param {Link} baseline
 * @param {Awaited<ReturnType<ReadVerifiedSnapshot>>} read
 */
export function applyDelegatedPullUnderLease(scope, leases, baseline, read) {
  return applyBoundPull(
    leases.binding,
    scope,
    baseline,
    async () => read,
    (_request, operation) => operation(scope, leases)
  )
}

/**
 * @param {PullRequest} request
 * @param {Scope} initialScope
 * @param {Link} baseline
 * @param {ReadVerifiedSnapshot} readVerifiedSnapshot
 * @param {UseMutationScope} withProjectAndOwnerMutationScope
 */
async function applyBoundPull(
  request,
  initialScope,
  baseline,
  readVerifiedSnapshot,
  withProjectAndOwnerMutationScope
) {
  requireFeature()
  const { projectId, editorId, linkId } = request
  requireNoPendingPull(baseline)
  if (
    !baseline ||
    baseline._id.toString() !== linkId ||
    baseline.repoId !== initialScope.repoId ||
    baseline.repoFullName !== initialScope.repoFullName ||
    baseline.defaultBranchName !== initialScope.defaultBranchName ||
    baseline.delegationRevision !== initialScope.revision ||
    baseline.mergeStatus !== 'clean' ||
    baseline.unmergedBranchName != null ||
    baseline.unmergedBranchHead != null ||
    baseline.conflictVersion != null ||
    !snapshotGitHash.safeParse(baseline.lastSyncCommit).success ||
    typeof baseline.lastSyncCommit !== 'string' ||
    typeof baseline.lastSyncVersion !== 'number' ||
    !Number.isSafeInteger(baseline.lastSyncVersion) ||
    baseline.lastSyncVersion < 0
  )
    throw unsupported()
  const { lastSyncCommit, lastSyncVersion } = baseline
  await requireNoPendingPush(initialScope)

  const read = await readVerifiedSnapshot(initialScope, lastSyncCommit)
  const proof = pullSnapshotSchema.safeParse(read.snapshot)
  if (!proof.success || proof.data.baseCommit !== lastSyncCommit)
    throw unsupported()
  if (Settings.githubSync?.projectDelegationStructuralPullEnabled === true) {
    const baseLeaves = new Map(
      proof.data.base
        .filter(entry => entry.type !== 'tree')
        .map(entry => [entry.path, entry])
    )
    const remoteLeaves = new Map(
      proof.data.remote
        .filter(entry => entry.type !== 'tree')
        .map(entry => [entry.path, entry])
    )
    const pathChange =
      baseLeaves.size !== remoteLeaves.size ||
      [...baseLeaves.keys()].some(path => !remoteLeaves.has(path))
    let binaryChange = false
    if (!pathChange) {
      const changed = [...remoteLeaves.values()]
        .filter(
          entry =>
            entry.type === 'blob' &&
            baseLeaves.get(entry.path)?.sha !== entry.sha
        )
        .map(entry => entry.path)
      if (changed.length) {
        // This is a read-only routing observation, never authority. The
        // structural worker independently proves the exact current target.
        const targets = await captureImportTargets(projectId, changed)
        binaryChange = changed.some(path => {
          const target = targets.get('/' + path)
          return target && 'fileId' in target
        })
      }
    }
    if (pathChange || binaryChange) {
      const { applyStructuralPullUnderLease } =
        await import('./GitHubDelegatedStructuralPull.mjs')
      return withProjectAndOwnerMutationScope(
        request,
        async (scope, leases) => {
          if (!sameScope(scope, initialScope)) throw unsupported()
          return applyStructuralPullUnderLease({
            projectId,
            editorId,
            scope,
            leases,
            baseline,
            snapshot: proof.data,
            treeHeads: read.treeHeads,
            readBlob: read.readBlob,
            readHead: read.readHead,
          })
        }
      )
    }
  }
  const updates = changedDocuments(proof.data)
  const { remoteCommit } = proof.data
  const local = await HistoryManager.getProjectSnapshot(
    projectId,
    lastSyncVersion
  )
  const expectedHashes = new Map(
    Object.entries(local).map(([path, entry]) => [path, getEntryHash(entry)])
  )
  if ([...expectedHashes.values()].some(hash => !hash)) throw unsupported()
  /** @type {{path: string, fsPath: string}[]} */
  const staged = []
  let bytes = 0
  let pendingMayExist = false
  try {
    for (const update of updates) {
      if (!expectedHashes.get(update.path)) throw unsupported()
      const limit = Math.min(maxSnapshotBlobBytes, maxBatchBytes - bytes)
      if (limit <= 0) throw unsupported()
      const blob = await read.readBlob(update, limit)
      if (!Buffer.isBuffer(blob) || blob.length > limit) throw unsupported()
      bytes += blob.length
      const hash = createHash(update.sha.length === 40 ? 'sha1' : 'sha256')
        .update(`blob ${blob.length}\0`)
        .update(blob)
        .digest('hex')
      if (hash !== update.sha || blob.includes(0)) throw unsupported()
      let text
      try {
        text = new TextDecoder('utf-8', {
          fatal: true,
          ignoreBOM: true,
        }).decode(blob)
      } catch {
        throw unsupported()
      }
      const fsPath = await UpdateMerger.promises.writeUpdateToDisk(
        projectId,
        Readable.from([blob])
      )
      staged.push({ path: update.path, fsPath })
      const fileType = await FileTypeManager.promises.getType(
        '/' + update.path,
        fsPath,
        'doc'
      )
      if (fileType.binary || fileType.encoding !== 'utf-8') throw unsupported()
      expectedHashes.set(
        update.path,
        getEntryHash({ data: { content: text.split(/\r\n|\n|\r/).join('\n') } })
      )
    }

    const snapshotDigest = pullSnapshotDigest(expectedHashes)
    if (!snapshotDigest) throw unsupported()
    return await withProjectAndOwnerMutationScope(
      request,
      async (scope, leases) => {
        if (!sameScope(scope, initialScope)) throw unsupported()
        /** @type {PendingPull} */
        const pull = {
          attemptId: randomUUID(),
          editorId,
          remoteCommit,
          startedAt: new Date(),
        }
        const authorize = async (/** @type {number} */ timeoutMs) => {
          requireFeature()
          if (!sameScope(await leases.reauthorize(), initialScope))
            throw unsupported()
          await requireNoPendingPush(initialScope)
          if (
            !(await SyncStateManager.matchesDelegatedPullState(
              projectId,
              baseline,
              pendingMayExist ? pull : undefined
            ))
          )
            throw new GitHubPullPendingError()
          const budget = timeoutMs + 250
          const deadlines = await Promise.all([
            leases.project.assertHeldFor(budget),
            leases.owner.assertHeldFor(budget),
          ])
          if (!(Math.min(...deadlines) - performance.now() >= budget))
            throw unsupported()
        }

        /** @param {number} nextTimeoutMs */
        async function requireCurrentBranch(nextTimeoutMs) {
          await authorize(branchObservationTimeoutMs)
          let current
          try {
            current = await read.readHead()
          } catch {
            throw branchChanged()
          }
          if (current !== remoteCommit) throw branchChanged()
          const freshUntil = performance.now() + 10_000
          await authorize(nextTimeoutMs)
          if (!(performance.now() < freshUntil)) throw branchChanged()
          return freshUntil
        }

        const targets = await captureImportTargets(
          projectId,
          staged.map(({ path }) => path)
        )
        const documents = staged.map(({ path }) => {
          const target = targets.get('/' + path)
          if (!target || !('docId' in target)) throw unsupported()
          return { path, docId: target.docId }
        })

        await authorize(30_000)
        await DocumentUpdaterHandler.promises.flushProjectToMongo(projectId)
        await authorize(30_000)
        if ((await HistoryManager.latestVersion(projectId)) !== lastSyncVersion)
          throw unsupported()
        if (remoteCommit === lastSyncCommit)
          return { lastSyncCommit, lastSyncVersion }

        pull.recovery = {
          linkId,
          repoId: scope.repoId,
          repoFullName: scope.repoFullName,
          defaultBranchName: scope.defaultBranchName,
          installationId: scope.installationId,
          baseCommit: lastSyncCommit,
          baseVersion: lastSyncVersion,
          snapshotDigest,
          documents,
        }
        const startProofDeadline = await requireCurrentBranch(10_000)
        pendingMayExist = true
        if (
          !(await SyncStateManager.claimDelegatedPull(
            projectId,
            baseline,
            pull
          ))
        ) {
          pendingMayExist = false
          throw new GitHubPullPendingError()
        }
        for (const { path, fsPath } of staged) {
          const target = targets.get('/' + path)
          if (!target || !('docId' in target)) throw unsupported()
          await UpdateMerger.promises._mergeUpdate(
            editorId,
            projectId,
            '/' + path,
            fsPath,
            'github',
            {
              ...target,
              authorizeWrite: async (/** @type {number} */ timeoutMs) => {
                await authorize(timeoutMs)
                if (
                  path === staged[0]?.path &&
                  !(performance.now() < startProofDeadline)
                )
                  throw branchChanged()
              },
            }
          )
        }

        await authorize(30_000)
        await DocumentUpdaterHandler.promises.flushProjectToMongo(projectId)
        await authorize(30_000)
        const version = await HistoryManager.latestVersion(projectId)
        if (!Number.isSafeInteger(version) || version < lastSyncVersion)
          throw new GitHubPullPendingError()
        const result = await HistoryManager.getProjectSnapshot(
          projectId,
          version
        )
        const documentVersionsDigest = await capturePullVersions(
          projectId,
          documents
        )
        if (
          livePullSnapshotDigest(result) !== snapshotDigest ||
          !documentVersionsDigest ||
          (await HistoryManager.latestVersion(projectId)) !== version
        )
          throw new GitHubPullPendingError()
        const verified = { version, documentVersionsDigest }
        await authorize(10_000)
        if (
          !(await SyncStateManager.verifyDelegatedPull(
            projectId,
            baseline,
            pull,
            verified
          ))
        )
          throw new GitHubPullPendingError()
        pull.verified = verified
        await requireCurrentBranch(10_000)
        if (
          !(await SyncStateManager.finishDelegatedPull(
            projectId,
            baseline,
            pull,
            version
          ))
        )
          throw new GitHubPullPendingError()
        pendingMayExist = false
        return { lastSyncCommit: remoteCommit, lastSyncVersion: version }
      }
    )
  } catch (error) {
    if (pendingMayExist) throw new GitHubPullPendingError()
    throw error
  } finally {
    const cleanup = await Promise.allSettled(
      staged.map(({ fsPath }) => fsPromises.unlink(fsPath))
    )
    if (cleanup.some(result => result.status === 'rejected'))
      logger.warn({ projectId }, 'Delegated GitHub staging cleanup failed')
  }
}

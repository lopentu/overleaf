// @ts-check
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path/posix'
import { performance } from 'node:perf_hooks'
import { Readable } from 'node:stream'
import { isDeepStrictEqual } from 'node:util'
import fsPromises from 'node:fs/promises'
import OError from '@overleaf/o-error'
import Settings from '@overleaf/settings'
import logger from '@overleaf/logger'
import { z } from 'zod'

import DocumentUpdaterHandler from '../../../../app/src/Features/DocumentUpdater/DocumentUpdaterHandler.mjs'
import ProjectEntityHandler from '../../../../app/src/Features/Project/ProjectEntityHandler.mjs'
import UpdateMerger from '../../../../app/src/Features/ThirdPartyDataStore/UpdateMerger.mjs'
import FileTypeManager from '../../../../app/src/Features/Uploads/FileTypeManager.mjs'
import {
  branchObservationTimeoutMs,
  snapshotContentDigest,
} from './GitHubAppSnapshotReader.mjs'
import { historyFiles } from './GitHubDelegatedChangePlan.mjs'
import {
  planDelegatedStructuralPull,
  verifyStructuralPullBlobs,
} from './GitHubDelegatedStructuralPullPlan.mjs'
import { captureImportTargets } from './GitMerge.mjs'
import {
  createStructuralPullJournal,
  readStructuralPullJournal,
  dispatchStructuralPullStep,
  confirmStructuralPullStep,
  sealStructuralPullJournal,
} from './GitHubStructuralPullEvidence.mjs'
import { GitHubPullPendingError } from './GitSyncErrors.mjs'
import HistoryManager from './HistoryManager.mjs'
import SyncStateManager from './SyncStateManager.mjs'

const id = z.string().regex(/^[0-9a-f]{24}$/)
const version = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const sha = z.string().regex(/^[0-9a-f]{40}$/)
const proofBudget = 30_000
/** @typedef {import('./GitHubProjectDelegation.mjs').AuthorizedInstallation} Scope */
/** @typedef {import('./GitHubProjectDelegation.mjs').MutationAuthority} Authority */
/** @typedef {NonNullable<Awaited<ReturnType<typeof SyncStateManager.getProjectState>>>} Link */
/** @typedef {import('./GitHubAppSnapshotReader.mjs').VerifiedSnapshot} Snapshot */
/** @typedef {import('./GitHubAppSnapshotReader.mjs').ReadSnapshotBlob} ReadBlob */
/** @typedef {import('./GitHubAppSnapshotReader.mjs').ReadBranchHead} ReadBranchHead */
/** @typedef {import('./GitHubStructuralPullEvidence.mjs').StructuralPullJournal} Journal */
/** @typedef {import('./GitHubStructuralPullEvidence.mjs').StructuralPullEffect} Effect */
/** @typedef {import('./GitHubStructuralPullEvidence.mjs').StructuralPullCandidate} Candidate */
/** @typedef {{kind:'document',id:string} | {kind:'file',id:string,rev:unknown,hash:unknown,linked:boolean}} LiveLeaf */
/** @typedef {{leaves:Map<string,LiveLeaf>,folders:Map<string,string>,ids:Set<string>}} Tree */
/** @typedef {(minimumMs:number)=>Promise<void>} Authorize */

function unsupported() {
  return new OError(
    'Delegated structural GitHub pull cannot prove an exact supported checkpoint',
    { status: 409 }
  )
}
function pending() {
  return new GitHubPullPendingError()
}
function requireEnabled() {
  if (
    Settings.githubSync?.projectDelegationEnabled !== true ||
    Settings.githubSync?.projectDelegationStructuralPullEnabled !== true
  )
    throw unsupported()
}

/** @param {Scope} first @param {Scope} second */
function sameScope(first, second) {
  return (
    first.repoId === second.repoId &&
    first.repoFullName === second.repoFullName &&
    first.defaultBranchName === second.defaultBranchName &&
    first.installationId === second.installationId &&
    first.revision === second.revision
  )
}
/** @param {Scope} scope */
async function requireNoRefUpdate(scope) {
  const ledger = await SyncStateManager.getRefUpdateLedger(
    scope.repoId,
    `refs/heads/${scope.defaultBranchName}`
  )
  if (ledger?.pending || ledger?.personal) throw pending()
}
/** @param {Pick<Authority,'project'|'owner'>} leases @param {number} minimumMs */
async function requireLease(leases, minimumMs) {
  const budget = minimumMs + 250
  const deadlines = await Promise.all([
    leases.project.assertHeldFor(budget),
    leases.owner.assertHeldFor(budget),
  ])
  if (Math.min(...deadlines) - performance.now() < budget) throw pending()
}
/** @param {Authorize} authorize @param {()=>Promise<string>} readHead @param {string} commit @param {number} minimumMs */
async function freshRef(authorize, readHead, commit, minimumMs) {
  await authorize(branchObservationTimeoutMs)
  try {
    if ((await readHead()) !== commit) throw unsupported()
  } catch {
    throw unsupported()
  }
  const expires = performance.now() + 10_000
  await authorize(minimumMs)
  if (performance.now() >= expires) throw unsupported()
  return expires
}

/** @param {string} projectId @returns {Promise<Tree>} */
async function liveTree(projectId) {
  const { docs, files, folders } =
    await ProjectEntityHandler.promises.getAllEntities(projectId)
  /** @type {Map<string,LiveLeaf>} */
  const leaves = new Map()
  /** @type {Map<string,string>} */
  const directoryIds = new Map()
  const ids = new Set()
  const spellings = new Set()
  /** @param {string} path @param {unknown} entityId */
  function unique(path, entityId) {
    const value = String(entityId)
    const key = path.normalize('NFC').toLowerCase()
    if (
      !path.startsWith('/') ||
      spellings.has(key) ||
      !id.safeParse(value).success ||
      ids.has(value)
    )
      throw unsupported()
    ids.add(value)
    spellings.add(key)
    return value
  }
  for (const { path, folder } of folders)
    directoryIds.set(path, unique(path, folder._id))
  for (const { path, doc } of docs)
    leaves.set(path, { kind: 'document', id: unique(path, doc._id) })
  for (const { path, file } of files)
    leaves.set(path, {
      kind: 'file',
      id: unique(path, file._id),
      rev: file.rev,
      hash: file.hash,
      linked: file.linkedFileData != null,
    })
  if (!directoryIds.has('/')) throw unsupported()
  for (const path of leaves.keys())
    if (!directoryIds.has(dirname(path))) throw unsupported()
  return { leaves, folders: directoryIds, ids }
}

/** @param {Tree} tree @param {string} path */
function vacant(tree, path) {
  const folded = path.normalize('NFC').toLowerCase()
  return ![...tree.folders.keys(), ...tree.leaves.keys()].some(
    candidate => candidate.normalize('NFC').toLowerCase() === folded
  )
}

/** @param {Tree} tree @param {import('./GitHubDelegatedStructuralPullPlan.mjs').StructuralStep} step @param {string} parentId */
function matchesPlannedTarget(tree, step, parentId) {
  const path = '/' + step.path
  if (tree.folders.get(dirname(path)) !== parentId) return false
  if (step.kind === 'add') return vacant(tree, path)
  const old = tree.leaves.get(path)
  return (
    step.kind === 'delete' &&
    step.target.kind === 'file' &&
    old?.kind === 'file' &&
    old.id === step.target.fileId &&
    old.rev === step.target.rev &&
    old.hash === step.before.sha &&
    !old.linked
  )
}

/** @param {Tree} tree @param {Map<string,{sha:string}>} history */
function matchesHistory(tree, history) {
  return (
    tree.leaves.size === history.size &&
    [...history].every(([path, { sha }]) => {
      const leaf = tree.leaves.get('/' + path)
      return leaf && (leaf.kind === 'document' || leaf.hash === sha)
    })
  )
}

/** @param {string} projectId @param {Authorize} authorize @param {string} digest */
async function checkpoint(projectId, authorize, digest) {
  await authorize(proofBudget)
  await DocumentUpdaterHandler.promises.flushProjectToMongo(projectId)
  await authorize(proofBudget)
  const current = await HistoryManager.latestVersion(projectId)
  if (!version.safeParse(current).success) throw unsupported()
  const raw = await HistoryManager.getCheckpointSnapshot(projectId, current)
  const hashes = historyFiles(raw)
  if (
    !hashes ||
    snapshotContentDigest(
      new Map([...hashes].map(([path, entry]) => [path, entry.sha]))
    ) !== digest
  )
    throw unsupported()
  const tree = await liveTree(projectId)
  if (
    !matchesHistory(tree, hashes) ||
    (await HistoryManager.latestVersion(projectId)) !== current
  )
    throw unsupported()
  await authorize(10_000)
  return { historyVersion: current, historyDigest: digest, tree }
}

/** @param {string} projectId @param {Journal} journal @param {Authorize} authorize */
async function observeEffect(projectId, journal, authorize) {
  const dispatch = journal.dispatches[0]
  if (!dispatch || journal.dispatches.length !== 1) throw pending()
  const candidate = dispatch.candidate
  const { historyVersion, historyDigest, tree } = await checkpoint(
    projectId,
    authorize,
    journal.intent.plan.remoteContentDigest
  )
  if (
    historyVersion <= journal.intent.plan.checkpoint.baseVersion ||
    tree.folders.get(dirname('/' + candidate.path)) !== candidate.parentId
  )
    throw pending()
  const path = '/' + candidate.path
  const actual = tree.leaves.get(path)
  /** @type {Effect} */
  let effect
  if (candidate.action === 'delete') {
    if (actual || tree.folders.has(path) || tree.ids.has(candidate.entityId))
      throw pending()
    effect = {
      kind: 'absent',
      path: candidate.path,
      retiredId: candidate.entityId,
      parentId: candidate.parentId,
    }
  } else {
    if (
      candidate.action !== 'add' ||
      actual?.id !== candidate.entityId ||
      actual.kind !== candidate.entityKind
    )
      throw pending()
    if (actual.kind === 'file') {
      const rev = version.safeParse(actual.rev)
      if (
        !rev.success ||
        actual.linked ||
        actual.hash !== candidate.contentHash
      )
        throw pending()
      effect = {
        kind: 'file',
        path: candidate.path,
        fileId: actual.id,
        rev: rev.data,
        parentId: candidate.parentId,
        contentHash: candidate.contentHash,
      }
    } else {
      const target = (
        await captureImportTargets(projectId, [candidate.path], {
          includeContentHash: true,
        })
      ).get(path)
      if (
        !target ||
        !('docId' in target) ||
        target.docId !== actual.id ||
        target.contentHash !== candidate.contentHash ||
        !version.safeParse(target.version).success
      )
        throw pending()
      effect = {
        kind: 'document',
        path: candidate.path,
        docId: actual.id,
        version: target.version,
        parentId: candidate.parentId,
        contentHash: candidate.contentHash,
      }
    }
  }
  if ((await HistoryManager.latestVersion(projectId)) !== historyVersion)
    throw pending()
  await authorize(10_000)
  return { ticketId: dispatch.ticketId, historyVersion, historyDigest, effect }
}

/** @param {Journal} journal @param {Awaited<ReturnType<typeof observeEffect>>} observation */
function terminalObservation(journal, observation) {
  return {
    remoteCommit: journal.intent.plan.checkpoint.remoteCommit,
    remoteTreeSha: journal.intent.plan.remoteTreeSha,
    historyVersion: observation.historyVersion,
    historyDigest: observation.historyDigest,
    effects: [observation.effect],
  }
}

/**
 * First structural slice: one add or nonlinked binary delete, no mkdir or
 * retirement. The planner remains inert; the guard is the actual write seam.
 * @param {{projectId:string,editorId:string,scope:Scope,leases:Authority,baseline:Link,snapshot:Snapshot,treeHeads:unknown,readBlob:ReadBlob,readHead:()=>Promise<string>}} input
 */
export async function applyStructuralPullUnderLease(input) {
  requireEnabled()
  const {
    projectId,
    editorId,
    scope,
    leases,
    baseline,
    snapshot,
    treeHeads,
    readBlob,
    readHead,
  } = input
  const savedVersion = version.safeParse(baseline.lastSyncVersion)
  if (!savedVersion.success || !baseline.delegation) throw unsupported()
  const baseVersion = savedVersion.data
  const startedAt = new Date()
  /** @type {Journal|null} */
  let journal = null
  let claimed = false
  /** @type {string|undefined} */
  let fsPath
  /** @type {Authorize} */
  async function authorize(minimumMs) {
    requireEnabled()
    if (!sameScope(await leases.reauthorize(), scope)) throw pending()
    await requireNoRefUpdate(scope)
    if (
      !(claimed && journal
        ? await SyncStateManager.matchesStructuralPullState(
            projectId,
            baseline,
            journal,
            startedAt
          )
        : await SyncStateManager.matchesDelegatedPullState(projectId, baseline))
    )
      throw pending()
    await requireLease(leases, minimumMs)
  }
  /** @param {Journal|null} next */
  async function advance(next) {
    if (
      !journal ||
      !next ||
      !(await SyncStateManager.advanceStructuralPull(
        projectId,
        baseline,
        journal,
        next,
        startedAt
      ))
    )
      throw pending()
    journal = next
  }

  try {
    await authorize(proofBudget)
    await DocumentUpdaterHandler.promises.flushProjectToMongo(projectId)
    await authorize(proofBudget)
    if ((await HistoryManager.latestVersion(projectId)) !== baseVersion)
      throw unsupported()
    const history = await HistoryManager.getCheckpointSnapshot(
      projectId,
      baseVersion
    )
    const hashes = historyFiles(history)
    const tree = await liveTree(projectId)
    if (!hashes || !matchesHistory(tree, hashes)) throw unsupported()
    const before = new Set(
      snapshot.base.filter(e => e.type !== 'tree').map(e => e.path)
    )
    const after = new Set(
      snapshot.remote.filter(e => e.type !== 'tree').map(e => e.path)
    )
    const paths = [...new Set([...before, ...after])].filter(
      path => before.has(path) !== after.has(path)
    )
    if (paths.length !== 1) throw unsupported()
    const path = paths[0],
      absolute = '/' + path
    const parentId = tree.folders.get(dirname(absolute))
    if (!parentId) throw unsupported()
    const old = tree.leaves.get(absolute)
    /** @type {Map<string,unknown>} */
    const targets = new Map()
    if (before.has(path)) {
      if (
        old?.kind !== 'file' ||
        old.linked ||
        !version.safeParse(old.rev).success ||
        !sha.safeParse(old.hash).success
      )
        throw unsupported()
      targets.set(absolute, { fileId: old.id, rev: old.rev })
    } else {
      if (!vacant(tree, absolute)) throw unsupported()
      targets.set(absolute, null)
    }
    const result = planDelegatedStructuralPull({
      checkpoint: {
        baseCommit: baseline.lastSyncCommit,
        baseVersion,
        currentVersion: baseVersion,
      },
      git: snapshot,
      treeHeads,
      previousHistory: history,
      currentHistory: history,
      targets,
    })
    if (result.kind !== 'planned' || result.plan.steps.length !== 1)
      throw unsupported()
    const plan = result.plan
    const step = plan.steps[0]
    if (!matchesPlannedTarget(tree, step, parentId)) throw unsupported()

    /** @type {'absent'|'document'|'file'} */
    let resultKind = 'absent'
    if (step.kind === 'add') {
      /** @type {Buffer|undefined} */
      let stagedBlob
      const verified = await verifyStructuralPullBlobs(
        plan,
        async (entry, limit) => {
          const blob = await readBlob(entry, limit)
          // Only retain the bounded verified candidate; no provider data in journal.
          if (Buffer.isBuffer(blob) && blob.length <= limit) stagedBlob = blob
          return blob
        }
      )
      if (verified.kind !== 'verified' || !stagedBlob) throw unsupported()
      fsPath = await UpdateMerger.promises.writeUpdateToDisk(
        projectId,
        Readable.from([stagedBlob])
      )
      const fileType = await FileTypeManager.promises.getType(
        absolute,
        fsPath,
        null
      )
      resultKind =
        fileType.binary || fileType.encoding !== 'utf-8' ? 'file' : 'document'
      if (resultKind === 'document') {
        let text
        try {
          text = new TextDecoder('utf-8', {
            fatal: true,
            ignoreBOM: true,
          }).decode(stagedBlob)
        } catch {
          throw unsupported()
        }
        if (
          text.startsWith('\uFEFF') ||
          text.includes('\r') ||
          text.includes('\0') ||
          !Buffer.from(text).equals(stagedBlob)
        )
          throw unsupported()
      }
    }
    // Provider staging can span local editing; no durable claim without
    // a newly flushed exact baseline and the same affected target.
    const verifiedBase = await checkpoint(
      projectId,
      authorize,
      plan.baseContentDigest
    )
    if (
      verifiedBase.historyVersion !== baseVersion ||
      !matchesPlannedTarget(verifiedBase.tree, step, parentId)
    )
      throw unsupported()
    const grant = baseline.delegation
    journal = createStructuralPullJournal({
      attemptId: randomUUID(),
      projectId,
      editorId,
      linkId: baseline._id.toString(),
      grant: {
        ownerId: grant.ownerId,
        connectionGeneration: grant.connectionGeneration,
        ownershipRevision: grant.ownershipRevision ?? null,
      },
      scope,
      plan,
      resultKinds: [resultKind],
      parentBindings: [{ parentId }],
    })
    if (!journal) throw unsupported()
    await freshRef(authorize, readHead, snapshot.remoteCommit, 10_000)
    claimed = true
    if (
      !(await SyncStateManager.claimStructuralPull(
        projectId,
        baseline,
        journal,
        startedAt
      ))
    )
      throw pending()
    const expires = await freshRef(
      authorize,
      readHead,
      snapshot.remoteCommit,
      10_000
    )
    /** @type {import('../../../../app/src/Features/Project/GuardedStructureWrite.mjs').AuthorizeStructureWrite} */
    const authorizeStructureWrite = async (minimumMs, dispatch) => {
      await authorize(minimumMs + 3_250)
      if (
        !journal ||
        journal.dispatches.length ||
        performance.now() >= expires ||
        dispatch.path !== absolute ||
        dispatch.parentFolderId !== parentId
      )
        throw pending()
      /** @type {Candidate} */
      let candidate
      if (step.kind === 'add') {
        if (
          dispatch.action !== 'add' ||
          dispatch.entityType !==
            (resultKind === 'document' ? 'doc' : 'file') ||
          dispatch.contentHash !== step.after.sha ||
          !id.safeParse(dispatch.entityId).success ||
          verifiedBase.tree.ids.has(dispatch.entityId)
        )
          throw pending()
        candidate = {
          action: 'add',
          path,
          entityId: dispatch.entityId,
          entityKind: resultKind === 'document' ? 'document' : 'file',
          parentId,
          contentHash: step.after.sha,
        }
      } else {
        if (
          step.target.kind !== 'file' ||
          dispatch.action !== 'delete-file' ||
          dispatch.entityId !== step.target.fileId ||
          dispatch.rev !== step.target.rev ||
          dispatch.contentHash !== step.before.sha
        )
          throw pending()
        candidate = {
          action: 'delete',
          path,
          entityId: dispatch.entityId,
          entityKind: 'file',
          parentId,
          contentHash: step.before.sha,
          priorVersionOrRev: step.target.rev,
        }
      }
      await advance(
        dispatchStructuralPullStep(journal, randomUUID(), new Date(), candidate)
      )
      await authorize(minimumMs)
      if (performance.now() >= expires) throw pending()
    }
    if (step.kind === 'add' && fsPath) {
      const added = await UpdateMerger.promises._mergeUpdate(
        editorId,
        projectId,
        absolute,
        fsPath,
        'github',
        {
          vacant: true,
          path: absolute,
          folderId: parentId,
          authorizeStructureWrite,
        }
      )
      const candidate = journal.dispatches[0]?.candidate
      if (
        !candidate ||
        String(added.entityId) !== candidate.entityId ||
        added.contentHash !== candidate.contentHash ||
        added.entityType !==
          (candidate.entityKind === 'document' ? 'doc' : 'file') ||
        String(added.folderId) !== parentId
      )
        throw pending()
    } else if (step.kind === 'delete' && step.target.kind === 'file') {
      const deleted = await UpdateMerger.promises.deleteUpdate(
        editorId,
        projectId,
        absolute,
        'github',
        {
          path: absolute,
          fileId: step.target.fileId,
          rev: step.target.rev,
          contentHash: step.before.sha,
          authorizeStructureWrite,
        }
      )
      if (String(deleted) !== step.target.fileId || !journal.dispatches[0])
        throw pending()
    } else throw pending()
    const observation = await observeEffect(projectId, journal, authorize)
    await advance(confirmStructuralPullStep(journal, observation))
    await freshRef(authorize, readHead, snapshot.remoteCommit, 10_000)
    await advance(
      sealStructuralPullJournal(
        journal,
        terminalObservation(journal, observation)
      )
    )
    const deadline = await freshRef(
      authorize,
      readHead,
      snapshot.remoteCommit,
      10_000
    )
    if (
      (await HistoryManager.latestVersion(projectId)) !==
      observation.historyVersion
    )
      throw pending()
    await authorize(5_000)
    if (
      performance.now() >= deadline ||
      !(await SyncStateManager.finishStructuralPull(
        projectId,
        baseline,
        journal,
        startedAt
      ))
    )
      throw pending()
    return {
      lastSyncCommit: snapshot.remoteCommit,
      lastSyncVersion: observation.historyVersion,
    }
  } catch (error) {
    if (claimed) throw pending()
    throw error
  } finally {
    if (fsPath)
      await fsPromises
        .unlink(fsPath)
        .catch(() =>
          logger.warn(
            { projectId },
            'Delegated structural GitHub staging cleanup failed'
          )
        )
  }
}

/** @typedef {{project:Authority['project'],owner:Authority['owner'],ownershipRevision:string|null,reauthorize:()=>Promise<Link>}} OwnerAuthority */
/**
 * Owner-only observation, never replays a dispatched mutation. A prepared
 * ticket can be retired only with an untouched exact baseline.
 * @param {{projectId:string,ownerId:string,expectedRevision:string|null,attemptId:string,link:Link,leases:OwnerAuthority,readHead:ReadBranchHead}} input
 */
export async function recoverStructuralPullUnderLease(input) {
  const {
    projectId,
    ownerId,
    expectedRevision,
    attemptId,
    link,
    leases,
    readHead,
  } = input
  const unresolved = /** @type {const} */ ({
    outcome: 'unresolved',
    reason: 'proof-mismatch',
  })
  try {
    const record = link.pendingPull
    let journal = readStructuralPullJournal(record?.structural)
    if (
      !record ||
      !journal ||
      Object.hasOwn(record, 'mixed') ||
      Object.hasOwn(record, 'recovery') ||
      Object.hasOwn(record, 'verified')
    )
      return unresolved
    const { intent } = journal,
      { plan } = intent
    const step = plan.steps[0]
    const currentRevision = z.uuid().safeParse(expectedRevision)
    const startedAt = record.startedAt
    if (
      !currentRevision.success ||
      !(startedAt instanceof Date) ||
      !Number.isFinite(startedAt.getTime()) ||
      record.attemptId !== attemptId ||
      record.attemptId !== intent.attemptId ||
      record.editorId !== intent.editorId ||
      record.remoteCommit !== plan.checkpoint.remoteCommit ||
      intent.projectId !== projectId ||
      intent.linkId !== link._id.toString() ||
      intent.grant.ownerId !== ownerId ||
      intent.grant.ownershipRevision !== leases.ownershipRevision ||
      link.delegationRevision !== currentRevision.data ||
      link.repoId !== intent.scope.repoId ||
      link.repoFullName !== intent.scope.repoFullName ||
      link.defaultBranchName !== intent.scope.defaultBranchName ||
      link.lastSyncCommit !== plan.checkpoint.baseCommit ||
      link.lastSyncVersion !== plan.checkpoint.baseVersion ||
      link.mergeStatus !== 'clean' ||
      link.unmergedBranchName != null ||
      link.unmergedBranchHead != null ||
      link.conflictVersion != null ||
      plan.steps.length !== 1 ||
      (step.kind !== 'add' &&
        (step.kind !== 'delete' || step.target.kind !== 'file'))
    )
      return unresolved
    const scope = { ...intent.scope, revision: currentRevision.data }
    /** @param {Link} current */
    function installationMatches(current) {
      const grant = current.delegation
      return (
        !grant ||
        (grant.repoId === scope.repoId &&
          grant.repoFullName === scope.repoFullName &&
          grant.defaultBranchName === scope.defaultBranchName &&
          grant.installationId === scope.installationId)
      )
    }
    /** @type {Authorize} */
    async function authorize(minimumMs) {
      const current = await leases.reauthorize()
      if (
        !journal ||
        current._id.toString() !== intent.linkId ||
        current.delegationRevision !== scope.revision ||
        current.repoId !== scope.repoId ||
        current.repoFullName !== scope.repoFullName ||
        current.defaultBranchName !== scope.defaultBranchName ||
        !installationMatches(current)
      )
        throw pending()
      await requireNoRefUpdate(scope)
      if (
        !(await SyncStateManager.matchesStructuralPullRecoveryState(
          projectId,
          link,
          journal,
          startedAt
        ))
      )
        throw pending()
      await requireLease(leases, minimumMs)
    }
    /** @param {Journal|null} next */
    async function advance(next) {
      if (
        !journal ||
        !next ||
        !(await SyncStateManager.advanceStructuralPullRecovery(
          projectId,
          link,
          journal,
          next,
          startedAt
        ))
      )
        throw pending()
      journal = next
    }
    if (!installationMatches(link)) return unresolved
    if (!journal.dispatches.length) {
      const observed = await checkpoint(
        projectId,
        authorize,
        plan.baseContentDigest
      )
      const parentId = intent.parentBindings[0].parentId
      if (
        observed.historyVersion !== plan.checkpoint.baseVersion ||
        !matchesPlannedTarget(observed.tree, step, parentId)
      )
        return unresolved
      await authorize(10_000)
      if (
        !(await SyncStateManager.abortPreparedStructuralPull(
          projectId,
          link,
          journal,
          startedAt
        ))
      )
        return unresolved
      return /** @type {const} */ ({
        outcome: 'settled',
        lastSyncCommit: plan.checkpoint.baseCommit,
        lastSyncVersion: plan.checkpoint.baseVersion,
      })
    }
    const observation = await observeEffect(projectId, journal, authorize)
    const saved = journal.dispatches[0].verified
    await freshRef(
      authorize,
      () => readHead(scope),
      plan.checkpoint.remoteCommit,
      10_000
    )
    if (saved) {
      if (!isDeepStrictEqual(saved, observation)) return unresolved
    } else await advance(confirmStructuralPullStep(journal, observation))
    if (!journal.verified)
      await advance(
        sealStructuralPullJournal(
          journal,
          terminalObservation(journal, observation)
        )
      )
    const deadline = await freshRef(
      authorize,
      () => readHead(scope),
      plan.checkpoint.remoteCommit,
      10_000
    )
    if (
      (await HistoryManager.latestVersion(projectId)) !==
      observation.historyVersion
    )
      return unresolved
    await authorize(5_000)
    if (
      performance.now() >= deadline ||
      !(await SyncStateManager.finishStructuralPullRecovery(
        projectId,
        link,
        journal,
        startedAt
      ))
    )
      return unresolved
    return /** @type {const} */ ({
      outcome: 'settled',
      lastSyncCommit: plan.checkpoint.remoteCommit,
      lastSyncVersion: observation.historyVersion,
    })
  } catch {
    return unresolved
  }
}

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
import { readDocumentRetirement } from '../../../../app/src/Features/Project/ProjectDocumentRetirement.mjs'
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
import { gitHubDocumentOperationId } from './GitHubDocumentOperationId.mjs'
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

/** @typedef {{parentId:string,sourceParentId?:string}} ParentBinding */
/** @typedef {import('./GitHubDelegatedStructuralPullPlan.mjs').StructuralStep} Step */

/** @param {string} projectId @param {string} path @param {string} docId */
async function liveDocument(projectId, path, docId) {
  const target = (
    await captureImportTargets(projectId, [path], { includeContentHash: true })
  ).get('/' + path)
  if (
    !target ||
    !('docId' in target) ||
    target.docId !== docId ||
    !version.safeParse(target.version).success ||
    typeof target.contentHash !== 'string'
  )
    return null
  return {
    docId: target.docId,
    version: target.version,
    contentHash: target.contentHash,
  }
}

/** @param {string} projectId @param {Tree} tree @param {Step} step @param {ParentBinding} parent */
async function matchesPlannedTarget(projectId, tree, step, parent) {
  const source = '/' + step.path
  const destination = step.kind === 'move' ? '/' + step.after.path : source
  if (tree.folders.get(dirname(destination)) !== parent.parentId) return false
  if (step.kind === 'add') return vacant(tree, destination)
  if (step.kind === 'replace' && step.target.kind !== 'file') return false
  if (
    step.kind === 'move' &&
    (tree.folders.get(dirname(source)) !== parent.sourceParentId ||
      !vacant(tree, destination))
  )
    return false
  const old = tree.leaves.get(source)
  if (step.target.kind === 'file')
    return (
      old?.kind === 'file' &&
      old.id === step.target.fileId &&
      old.rev === step.target.rev &&
      old.hash === step.before.sha &&
      !old.linked
    )
  if (old?.kind !== 'document' || old.id !== step.target.docId) return false
  const doc = await liveDocument(projectId, step.path, old.id)
  return (
    !!doc &&
    doc.version === step.target.version &&
    doc.contentHash === step.before.sha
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
    if (!vacant(tree, path) || tree.ids.has(candidate.entityId)) throw pending()
    effect = {
      kind: 'absent',
      path: candidate.path,
      retiredId: candidate.entityId,
      parentId: candidate.parentId,
    }
    if (candidate.entityKind === 'document') {
      const step = journal.intent.plan.steps[0]
      if (step.kind !== 'delete' || step.target.kind !== 'document')
        throw pending()
      const retirement = await readDocumentRetirement({
        projectId,
        docId: candidate.entityId,
        operationId: dispatch.ticketId,
        version: step.target.version,
      })
      if (
        retirement.status !== 'committed' ||
        !retirement.retirement.completedAt ||
        retirement.retirement.path !== path ||
        retirement.retirement.folderId !== candidate.parentId ||
        retirement.retirement.userId !== journal.intent.editorId ||
        retirement.retirement.requiresDelegatedAuthority !== true ||
        retirement.retirement.replacement
      )
        throw pending()
      effect.retirementId = dispatch.ticketId
    }
  } else {
    if (
      !['add', 'move', 'replace'].includes(candidate.action) ||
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
      const target = await liveDocument(projectId, candidate.path, actual.id)
      if (!target || target.contentHash !== candidate.contentHash)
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
    if (candidate.action === 'replace') {
      if (
        effect.kind !== 'file' ||
        !candidate.replacedId ||
        tree.ids.has(candidate.replacedId) ||
        effect.rev !== (candidate.priorVersionOrRev ?? -2) + 1
      )
        throw pending()
      effect.replacedId = candidate.replacedId
    }
    if (candidate.action === 'move') {
      if (
        !candidate.sourcePath ||
        !candidate.sourceParentId ||
        !vacant(tree, '/' + candidate.sourcePath) ||
        tree.folders.get(dirname('/' + candidate.sourcePath)) !==
          candidate.sourceParentId ||
        (effect.kind === 'document' ? effect.version : effect.rev) !==
          candidate.priorVersionOrRev
      )
        throw pending()
      effect.sourceAbsent = candidate.sourcePath
      effect.sourceParentId = candidate.sourceParentId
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
 * Single-step structural slice: add, guarded delete, existing-parent move
 * or ordinary binary replacement; no implicit folder creation. The planner remains inert; the guard is the actual write seam.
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
    const before = new Map(
      snapshot.base.filter(e => e.type !== 'tree').map(e => [e.path, e])
    )
    const after = new Map(
      snapshot.remote.filter(e => e.type !== 'tree').map(e => [e.path, e])
    )
    const paths = [...new Set([...before.keys(), ...after.keys()])].filter(
      path => {
        const old = before.get(path),
          next = after.get(path)
        return (
          old?.sha !== next?.sha ||
          old?.mode !== next?.mode ||
          old?.type !== next?.type
        )
      }
    )
    if (paths.length < 1 || paths.length > 2) throw unsupported()
    /** @type {Map<string,unknown>} */
    const targets = new Map()
    for (const changed of paths) {
      const absolute = '/' + changed
      if (!tree.folders.has(dirname(absolute))) throw unsupported()
      const old = tree.leaves.get(absolute)
      if (before.has(changed)) {
        if (
          old?.kind === 'file' &&
          !old.linked &&
          version.safeParse(old.rev).success &&
          sha.safeParse(old.hash).success
        )
          targets.set(absolute, { fileId: old.id, rev: old.rev })
        else if (old?.kind === 'document') {
          const doc = await liveDocument(projectId, changed, old.id)
          if (!doc) throw unsupported()
          targets.set(absolute, doc)
        } else throw unsupported()
      } else {
        if (!vacant(tree, absolute)) throw unsupported()
        targets.set(absolute, null)
      }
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
    if (
      step.kind === 'replace' &&
      (step.target.kind !== 'file' ||
        step.target.rev >= Number.MAX_SAFE_INTEGER)
    )
      throw unsupported()
    const path = step.kind === 'move' ? step.after.path : step.path
    const absolute = '/' + path
    const parentId = tree.folders.get(dirname(absolute))
    const sourceParentId =
      step.kind === 'move'
        ? tree.folders.get(dirname('/' + step.path))
        : undefined
    if (!parentId || (step.kind === 'move' && !sourceParentId))
      throw unsupported()
    const parent = { parentId, ...(sourceParentId ? { sourceParentId } : {}) }
    if (!(await matchesPlannedTarget(projectId, tree, step, parent)))
      throw unsupported()
    const isDocDelete =
      step.kind === 'delete' && step.target.kind === 'document'
    if (
      isDocDelete &&
      (Settings.documentupdater?.enableRetirementQueue !== true ||
        Settings.documentupdater?.enableRetirementWriterSeal !== true)
    )
      throw unsupported()
    const operationId =
      step.kind === 'delete' && step.target.kind === 'document'
        ? gitHubDocumentOperationId(
            {
              projectId,
              repoFullName: scope.repoFullName,
              commit: snapshot.remoteCommit,
            },
            'retirement',
            absolute,
            step.target
          )
        : undefined
    /** @type {'absent'|'document'|'file'} */
    let resultKind =
      step.kind === 'move'
        ? step.target.kind
        : step.kind === 'replace'
          ? 'file'
          : 'absent'
    if (step.kind === 'add' || step.kind === 'replace') {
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
        step.kind === 'replace' ? 'file' : null
      )
      resultKind =
        step.kind === 'replace' ||
        fileType.binary ||
        fileType.encoding !== 'utf-8'
          ? 'file'
          : 'document'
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
      !(await matchesPlannedTarget(
        projectId,
        verifiedBase.tree,
        step,
        parent
      )) ||
      (await HistoryManager.latestVersion(projectId)) !== baseVersion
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
      parentBindings: [parent],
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
        performance.now() >= expires ||
        dispatch.path !== absolute ||
        dispatch.parentFolderId !== parentId
      )
        throw pending()
      /** @type {Candidate} */
      let candidate
      /** @type {string} */
      let ticketId = randomUUID()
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
      } else if (step.kind === 'replace') {
        const old = step.target
        if (
          old.kind !== 'file' ||
          dispatch.action !== 'replace-file' ||
          dispatch.replacedId !== old.fileId ||
          dispatch.rev !== old.rev ||
          dispatch.oldContentHash !== step.before.sha ||
          dispatch.newContentHash !== step.after.sha ||
          !id.safeParse(dispatch.entityId).success ||
          verifiedBase.tree.ids.has(dispatch.entityId)
        )
          throw pending()
        candidate = {
          action: 'replace',
          path,
          entityId: dispatch.entityId,
          replacedId: old.fileId,
          entityKind: 'file',
          parentId,
          contentHash: step.after.sha,
          priorVersionOrRev: old.rev,
        }
      } else if (step.kind === 'move') {
        const old = step.target
        const entityId = old.kind === 'document' ? old.docId : old.fileId
        const priorVersionOrRev =
          old.kind === 'document' ? old.version : old.rev
        if (
          dispatch.action !== 'move' ||
          dispatch.sourcePath !== '/' + step.path ||
          dispatch.sourceParentFolderId !== sourceParentId ||
          dispatch.entityType !== (old.kind === 'document' ? 'doc' : 'file') ||
          dispatch.entityId !== entityId ||
          dispatch.versionOrRev !== priorVersionOrRev ||
          dispatch.contentHash !== step.before.sha ||
          !sourceParentId
        )
          throw pending()
        candidate = {
          action: 'move',
          path,
          entityId,
          entityKind: old.kind,
          parentId,
          sourceParentId,
          sourcePath: step.path,
          contentHash: step.after.sha,
          priorVersionOrRev,
        }
      } else if (step.target.kind === 'document') {
        if (
          dispatch.action !== 'delete-doc' ||
          dispatch.entityId !== step.target.docId ||
          dispatch.version !== step.target.version ||
          !operationId ||
          dispatch.operationId !== operationId
        )
          throw pending()
        candidate = {
          action: 'delete',
          path,
          entityId: step.target.docId,
          entityKind: 'document',
          parentId,
          contentHash: step.before.sha,
          priorVersionOrRev: step.target.version,
        }
        ticketId = operationId
        if (dispatch.phase === 'publication') {
          const admitted = journal.dispatches[0]
          if (
            !admitted ||
            admitted.ticketId !== operationId ||
            admitted.verified ||
            !isDeepStrictEqual(admitted.candidate, candidate)
          )
            throw pending()
          await authorize(minimumMs)
          if (performance.now() >= expires) throw pending()
          return
        }
        if (dispatch.phase !== 'admission') throw pending()
      } else {
        if (
          dispatch.action !== 'delete-file' ||
          dispatch.entityId !== step.target.fileId ||
          dispatch.rev !== step.target.rev ||
          dispatch.contentHash !== step.before.sha
        )
          throw pending()
        candidate = {
          action: 'delete',
          path,
          entityId: step.target.fileId,
          entityKind: 'file',
          parentId,
          contentHash: step.before.sha,
          priorVersionOrRev: step.target.rev,
        }
      }
      if (journal.dispatches.length) throw pending()
      await advance(
        dispatchStructuralPullStep(journal, ticketId, new Date(), candidate)
      )
      await authorize(minimumMs)
      if (performance.now() >= expires) throw pending()
    }
    if ((step.kind === 'add' || step.kind === 'replace') && fsPath) {
      const expected =
        step.kind === 'add'
          ? {
              vacant: /** @type {const} */ (true),
              path: absolute,
              folderId: parentId,
              authorizeStructureWrite,
            }
          : step.target.kind === 'file'
            ? {
                replace: /** @type {const} */ (true),
                path: absolute,
                fileId: step.target.fileId,
                parentFolderId: parentId,
                rev: step.target.rev,
                oldContentHash: step.before.sha,
                newContentHash: step.after.sha,
                authorizeStructureWrite,
              }
            : null
      if (!expected) throw pending()
      const added = await UpdateMerger.promises._mergeUpdate(
        editorId,
        projectId,
        absolute,
        fsPath,
        'github',
        expected
      )
      const candidate = journal.dispatches[0]?.candidate
      if (
        !candidate ||
        String(added.entityId) !== candidate.entityId ||
        added.contentHash !== candidate.contentHash ||
        added.entityType !==
          (candidate.entityKind === 'document' ? 'doc' : 'file') ||
        String(added.folderId) !== parentId ||
        (step.kind === 'replace' &&
          (step.target.kind !== 'file' || added.rev !== step.target.rev + 1))
      )
        throw pending()
    } else if (step.kind === 'delete') {
      const target = step.target
      const entityId = target.kind === 'document' ? target.docId : target.fileId
      if (target.kind === 'document' && !operationId) throw pending()
      const deleted = await UpdateMerger.promises.deleteUpdate(
        editorId,
        projectId,
        absolute,
        'github',
        target.kind === 'document' && operationId
          ? {
              path: absolute,
              docId: target.docId,
              version: target.version,
              operationId,
              authorizeStructureWrite,
            }
          : target.kind === 'file'
            ? {
                path: absolute,
                fileId: target.fileId,
                rev: target.rev,
                contentHash: step.before.sha,
                authorizeStructureWrite,
              }
            : undefined
      )
      if (String(deleted) !== entityId || !journal.dispatches[0])
        throw pending()
    } else if (step.kind === 'move' && sourceParentId) {
      const target = step.target
      await UpdateMerger.promises.moveUpdate(editorId, projectId, 'github', {
        path: absolute,
        sourcePath: '/' + step.path,
        entityType: target.kind === 'document' ? 'doc' : 'file',
        entityId: target.kind === 'document' ? target.docId : target.fileId,
        parentFolderId: parentId,
        sourceParentFolderId: sourceParentId,
        versionOrRev: target.kind === 'document' ? target.version : target.rev,
        contentHash: step.before.sha,
        authorizeStructureWrite,
      })
      if (!journal.dispatches[0]) throw pending()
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
      (step.kind === 'replace' && step.target.kind !== 'file')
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
      const parent = intent.parentBindings[0]
      if (
        observed.historyVersion !== plan.checkpoint.baseVersion ||
        !(await matchesPlannedTarget(projectId, observed.tree, step, parent)) ||
        (await HistoryManager.latestVersion(projectId)) !==
          plan.checkpoint.baseVersion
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

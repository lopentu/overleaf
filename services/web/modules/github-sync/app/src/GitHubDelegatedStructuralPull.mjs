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
import ProjectGetter from '../../../../app/src/Features/Project/ProjectGetter.mjs'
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
  expandStructuralPullFolders,
  verifyStructuralPullBlobs,
} from './GitHubDelegatedStructuralPullPlan.mjs'
import { captureImportTargets } from './GitMerge.mjs'
import { gitHubDocumentOperationId } from './GitHubDocumentOperationId.mjs'
import {
  readStructuralPullJournal,
  confirmStructuralPullStep,
  sealStructuralPullJournal,
} from './GitHubStructuralPullEvidence.mjs'
import {
  createScheduledStructuralPullJournal,
  readScheduledStructuralPullJournal,
  dispatchScheduledStructuralPullStep,
  confirmScheduledStructuralPullStep,
  sealScheduledStructuralPullJournal,
  scheduledStructuralPullPrefixDigest,
} from './GitHubStructuralPullScheduleEvidence.mjs'
import { maxPullDocuments } from './GitHubPullEvidence.mjs'
import { GitHubPullPendingError } from './GitSyncErrors.mjs'
import GitHubProjectDelegation from './GitHubProjectDelegation.mjs'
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
/** @typedef {{leaves:Map<string,LiveLeaf>,folders:Map<string,string>,ids:Set<string>,structureVersion?:number}} Tree */
/** @typedef {(minimumMs:number)=>Promise<void>} Authorize */
/** @typedef {import('./GitHubStructuralPullScheduleEvidence.mjs').ScheduledStructuralPullJournal} ScheduledJournal */
/** @typedef {import('./GitHubStructuralPullScheduleEvidence.mjs').ScheduledStructuralPullCandidate} ScheduledCandidate */
/** @typedef {import('./GitHubStructuralPullScheduleEvidence.mjs').ScheduledStructuralPullEffect} ScheduledEffect */
/** @typedef {import('./GitHubStructuralPullScheduleEvidence.mjs').ScheduledStructuralFinalEffect} FinalEffect */
/** @typedef {import('./GitHubStructuralPullScheduleEvidence.mjs').ScheduledStep} ScheduledStep */
/** @typedef {import('./GitHubStructuralPullScheduleEvidence.mjs').ParentBinding} ScheduledParent */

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

/** @param {string} projectId @param {boolean} [scheduled] @returns {Promise<Tree>} */
async function liveTree(projectId, scheduled = false) {
  const project = scheduled
    ? await ProjectGetter.promises.getProject(projectId, {
        rootFolder: true,
        version: true,
      })
    : null
  const structureVersion = scheduled
    ? version.safeParse(project?.version)
    : null
  if (scheduled && (!project || !structureVersion?.success)) throw unsupported()
  const { docs, files, folders } = project
    ? ProjectEntityHandler.getAllEntitiesFromProject(project)
    : await ProjectEntityHandler.promises.getAllEntities(projectId)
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
  return {
    leaves,
    folders: directoryIds,
    ids,
    ...(structureVersion?.success
      ? { structureVersion: structureVersion.data }
      : {}),
  }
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

/** @param {string} projectId @param {Authorize} authorize @param {string} digest @param {boolean} [scheduled] */
async function checkpoint(projectId, authorize, digest, scheduled = false) {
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
  const tree = await liveTree(projectId, scheduled)
  if (
    !matchesHistory(tree, hashes) ||
    (await HistoryManager.latestVersion(projectId)) !== current
  )
    throw unsupported()
  await authorize(10_000)
  return { historyVersion: current, historyDigest: digest, tree }
}

/** @param {string} projectId @param {string} editorId @param {Step} step @param {Candidate} candidate @param {string} ticketId @param {Tree} tree @returns {Promise<Effect>} */
async function observeLeafEffect(
  projectId,
  editorId,
  step,
  candidate,
  ticketId,
  tree
) {
  if (tree.folders.get(dirname('/' + candidate.path)) !== candidate.parentId)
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
      if (step.kind !== 'delete' || step.target.kind !== 'document')
        throw pending()
      const retirement = await readDocumentRetirement({
        projectId,
        docId: candidate.entityId,
        operationId: ticketId,
        version: step.target.version,
      })
      if (
        retirement.status !== 'committed' ||
        !retirement.retirement.completedAt ||
        retirement.retirement.path !== path ||
        retirement.retirement.folderId !== candidate.parentId ||
        retirement.retirement.userId !== editorId ||
        retirement.retirement.requiresDelegatedAuthority !== true ||
        retirement.retirement.replacement
      )
        throw pending()
      effect.retirementId = ticketId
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
      if (effect.kind === 'file') {
        if (
          !candidate.replacedId ||
          tree.ids.has(candidate.replacedId) ||
          effect.rev !== (candidate.priorVersionOrRev ?? -2) + 1
        )
          throw pending()
        effect.replacedId = candidate.replacedId
      } else if (
        candidate.replacedId ||
        effect.version <= (candidate.priorVersionOrRev ?? Infinity)
      )
        throw pending()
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
  return effect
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
  const effect = await observeLeafEffect(
    projectId,
    journal.intent.editorId,
    journal.intent.plan.steps[0],
    candidate,
    dispatch.ticketId,
    tree
  )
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

/** @param {string} projectId */
async function currentStructureVersion(projectId) {
  const project = await ProjectGetter.promises.getProject(projectId, {
    version: true,
  })
  const parsed = version.safeParse(project?.version)
  if (!parsed.success) throw pending()
  return parsed.data
}

/** @param {ScheduledParent} binding @param {ScheduledJournal} journal @param {Tree} tree */
function boundFolder(binding, journal, tree) {
  const previous =
    binding.kind === 'created'
      ? journal.dispatches[binding.ordinal]?.verified?.effect
      : null
  const folderId =
    binding.kind === 'existing'
      ? binding.folderId
      : previous?.kind === 'folder' && previous.path === binding.path
        ? previous.folderId
        : null
  if (!folderId || tree.folders.get('/' + binding.path) !== folderId)
    throw pending()
  return folderId
}

/** @param {ScheduledStep} step @param {ScheduledJournal} journal @param {Tree} tree */
function scheduledParents(step, journal, tree) {
  if (step.kind === 'move')
    return {
      parentId: boundFolder(step.destinationParent, journal, tree),
      sourceParentId: boundFolder(step.parent, journal, tree),
    }
  return { parentId: boundFolder(step.parent, journal, tree) }
}

/** @param {ScheduledJournal} journal @param {number} ordinal */
function prefix(journal, ordinal) {
  if (ordinal === 0)
    return {
      historyVersion: journal.intent.plan.checkpoint.baseVersion,
      historyDigest: journal.intent.plan.baseContentDigest,
      structureVersion: journal.intent.baseStructureVersion,
    }
  const prior = journal.dispatches[ordinal - 1]?.verified
  if (!prior) throw pending()
  return {
    historyVersion: prior.historyVersion,
    historyDigest: prior.historyDigest,
    structureVersion: prior.structureVersion,
  }
}

/** @param {Tree} tree @param {ScheduledCandidate} candidate @param {boolean} empty */
function observeFolder(tree, candidate, empty) {
  const path = '/' + candidate.path
  if (
    tree.folders.get(path) !== candidate.entityId ||
    tree.folders.get(dirname(path)) !== candidate.parentId
  )
    throw pending()
  if (
    empty &&
    [...tree.folders.keys(), ...tree.leaves.keys()].some(child =>
      child.startsWith(path + '/')
    )
  )
    throw pending()
  return {
    kind: /** @type {const} */ ('folder'),
    path: candidate.path,
    folderId: candidate.entityId,
    parentId: candidate.parentId,
  }
}

/** @param {string} projectId @param {ScheduledJournal} journal @param {Tree} tree @param {number} count @returns {Promise<FinalEffect[]>} */
async function verifyPrefixEffects(projectId, journal, tree, count) {
  /** @type {FinalEffect[]} */
  const effects = []
  for (let i = 0; i < count; i++) {
    const record = journal.dispatches[i],
      step = journal.intent.plan.steps[i],
      old = record?.verified?.effect
    if (!record || !old) throw pending()
    const candidate = record.candidate
    if (candidate.action === 'add-folder') {
      if (old.kind !== 'folder') throw pending()
      const actual = observeFolder(tree, candidate, false)
      const { empty: _empty, ...topology } = old
      if (!isDeepStrictEqual(actual, topology)) throw pending()
      effects.push(actual)
    } else {
      if (step.kind === 'add-folder' || old.kind === 'folder') throw pending()
      const actual = await observeLeafEffect(
        projectId,
        record.executor?.ownerId ?? journal.intent.editorId,
        step,
        candidate,
        record.ticketId,
        tree
      )
      if (!isDeepStrictEqual(actual, old)) throw pending()
      effects.push(actual)
    }
  }
  return effects
}

/** @param {string} projectId @param {ScheduledJournal} journal @param {number} ordinal @param {Authorize} authorize */
async function observeScheduledStep(projectId, journal, ordinal, authorize) {
  const record = journal.dispatches[ordinal],
    step = journal.intent.plan.steps[ordinal]
  if (!record || !step) throw pending()
  const previous = prefix(journal, ordinal)
  const digest = journal.intent.stepHistoryDigests[ordinal]
  const observed = await checkpoint(projectId, authorize, digest, true)
  const structureVersion = observed.tree.structureVersion
  const docEdit = step.kind === 'replace' && step.target.kind === 'document'
  if (
    structureVersion !== previous.structureVersion + Number(!docEdit) ||
    (step.kind === 'add-folder'
      ? observed.historyVersion !== previous.historyVersion
      : observed.historyVersion <= previous.historyVersion)
  )
    throw pending()
  await verifyPrefixEffects(projectId, journal, observed.tree, ordinal)
  /** @type {ScheduledEffect} */
  let effect
  if (step.kind === 'add-folder') {
    if (record.candidate.action !== 'add-folder') throw pending()
    effect = {
      ...observeFolder(observed.tree, record.candidate, true),
      empty: true,
    }
  } else {
    if (record.candidate.action === 'add-folder') throw pending()
    effect = await observeLeafEffect(
      projectId,
      record.executor?.ownerId ?? journal.intent.editorId,
      step,
      record.candidate,
      record.ticketId,
      observed.tree
    )
  }
  if (
    (await HistoryManager.latestVersion(projectId)) !==
      observed.historyVersion ||
    (await currentStructureVersion(projectId)) !== structureVersion
  )
    throw pending()
  await authorize(10_000)
  return {
    ticketId: record.ticketId,
    historyVersion: observed.historyVersion,
    historyDigest: digest,
    structureVersion,
    effect,
  }
}

/** @param {string} projectId @param {ScheduledJournal} journal @param {Authorize} authorize */
async function observeScheduledTerminal(projectId, journal, authorize) {
  const count = journal.intent.plan.steps.length
  const expected = prefix(journal, count)
  if (journal.dispatches.length !== count) throw pending()
  const observed = await checkpoint(
    projectId,
    authorize,
    journal.intent.plan.remoteContentDigest,
    true
  )
  if (
    observed.historyVersion !== expected.historyVersion ||
    observed.tree.structureVersion !== expected.structureVersion
  )
    throw pending()
  const effects = await verifyPrefixEffects(
    projectId,
    journal,
    observed.tree,
    count
  )
  if (
    (await HistoryManager.latestVersion(projectId)) !==
      expected.historyVersion ||
    (await currentStructureVersion(projectId)) !== expected.structureVersion
  )
    throw pending()
  await authorize(10_000)
  return {
    ...expected,
    remoteCommit: journal.intent.plan.checkpoint.remoteCommit,
    remoteTreeSha: journal.intent.plan.remoteTreeSha,
    effects,
  }
}

/** @param {import('./GitHubDelegatedStructuralPullPlan.mjs').ExpandedStructuralPlan} plan @param {Map<string,{sha:string}>} base */
function scheduledDigests(plan, base) {
  const hashes = new Map([...base].map(([path, entry]) => [path, entry.sha]))
  const digests = []
  for (const step of plan.steps) {
    if (step.kind === 'delete' || step.kind === 'move') hashes.delete(step.path)
    if (step.kind !== 'add-folder' && 'after' in step)
      hashes.set(step.after.path, step.after.sha)
    const digest = snapshotContentDigest(hashes)
    if (!digest) throw unsupported()
    digests.push(digest)
  }
  if (digests.at(-1) !== plan.remoteContentDigest) throw unsupported()
  return digests
}

/** Stage immutable bytes once using the same classification and canonical checks for initial and resumed work.
 * @param {string} projectId @param {ScheduledJournal['intent']['plan']} plan
 * @param {ReadBlob} readBlob @param {Map<string,string>} staged @param {number} [start]
 */
async function stageValidatedOperations(
  projectId,
  plan,
  readBlob,
  staged,
  start = 0
) {
  /** @type {Map<string,Buffer>} */
  const blobs = new Map()
  const verified = await verifyStructuralPullBlobs(
    { ...plan, steps: plan.steps.slice(start) },
    async (entry, limit) => {
      const blob = await readBlob(entry, limit)
      if (Buffer.isBuffer(blob) && blob.length <= limit)
        blobs.set(entry.path, blob)
      return blob
    }
  )
  if (verified.kind !== 'verified') throw unsupported()
  /** @type {Array<'folder'|'absent'|'document'|'file'>} */
  const resultKinds = []
  for (const step of plan.steps.slice(start)) {
    if (step.kind === 'add-folder') {
      resultKinds.push('folder')
      continue
    }
    if (step.kind === 'move') {
      resultKinds.push(step.target.kind)
      continue
    }
    if (step.kind === 'delete') {
      if (
        step.target.kind === 'document' &&
        (Settings.documentupdater?.enableRetirementQueue !== true ||
          Settings.documentupdater?.enableRetirementWriterSeal !== true)
      )
        throw unsupported()
      resultKinds.push('absent')
      continue
    }
    if (
      step.kind === 'replace' &&
      step.target.kind === 'file' &&
      step.target.rev >= Number.MAX_SAFE_INTEGER
    )
      throw unsupported()
    const blob = blobs.get(step.path)
    if (!blob) throw unsupported()
    const fsPath = await UpdateMerger.promises.writeUpdateToDisk(
      projectId,
      Readable.from([blob])
    )
    staged.set(step.path, fsPath)
    const type = await FileTypeManager.promises.getType(
      '/' + step.path,
      fsPath,
      step.kind === 'replace'
        ? step.target.kind === 'file'
          ? 'file'
          : 'doc'
        : null
    )
    const kind =
      (step.kind === 'replace' && step.target.kind === 'file') ||
      type.binary ||
      type.encoding !== 'utf-8'
        ? 'file'
        : 'document'
    // The initial schedule only handles canonical editable bytes, or raw
    // binary content. Never silently convert an existing doc into a file.
    if (
      step.kind === 'replace' &&
      step.target.kind === 'document' &&
      kind !== 'document'
    )
      throw unsupported()
    if (kind === 'document') {
      let text
      try {
        text = new TextDecoder('utf-8', {
          fatal: true,
          ignoreBOM: true,
        }).decode(blob)
      } catch {
        throw unsupported()
      }
      if (
        text.startsWith('\uFEFF') ||
        text.includes('\r') ||
        text.includes('\0') ||
        !Buffer.from(text).equals(blob)
      )
        throw unsupported()
    }
    resultKinds.push(kind)
  }
  blobs.clear()
  return resultKinds
}

/** Execute only the never-dispatched suffix of the exact persisted schedule.
 * @param {{projectId:string,actorId:string,scope:Scope,journal:ScheduledJournal,staged:Map<string,string>,authorize:Authorize,readHead:()=>Promise<string>,advancePersisted:(next:ScheduledJournal)=>Promise<void>,finish:(journal:ScheduledJournal)=>Promise<boolean>,resumedByOwner?:string}} input
 */
async function executeRemainingSchedule(input) {
  const {
    projectId,
    actorId,
    scope,
    staged,
    authorize,
    readHead,
    advancePersisted,
    finish,
    resumedByOwner,
  } = input
  let journal = input.journal
  const { plan, resultKinds } = journal.intent
  if (
    journal.verified ||
    journal.dispatches.some(item => !item.verified) ||
    (resumedByOwner
      ? actorId !== resumedByOwner ||
        resumedByOwner !== journal.intent.grant.ownerId ||
        journal.dispatches.length === 0
      : actorId !== journal.intent.editorId || journal.dispatches.length !== 0)
  )
    throw pending()
  /** @param {ScheduledJournal|null} next */
  async function advance(next) {
    if (!next) throw pending()
    await advancePersisted(next)
    journal = next
  }
  for (
    let ordinal = journal.dispatches.length;
    ordinal < plan.steps.length;
    ordinal++
  ) {
    const step = plan.steps[ordinal],
      kind = resultKinds[ordinal],
      previous = prefix(journal, ordinal)
    const observed = await checkpoint(
      projectId,
      authorize,
      previous.historyDigest,
      true
    )
    if (
      observed.historyVersion !== previous.historyVersion ||
      observed.tree.structureVersion !== previous.structureVersion
    )
      throw pending()
    await verifyPrefixEffects(projectId, journal, observed.tree, ordinal)
    const parent = scheduledParents(step, journal, observed.tree)
    const { parentId, sourceParentId } = parent
    const path = step.kind === 'move' ? step.after.path : step.path,
      absolute = '/' + path
    if (
      step.kind === 'add-folder'
        ? !vacant(observed.tree, absolute)
        : !(await matchesPlannedTarget(projectId, observed.tree, step, parent))
    )
      throw pending()
    if (
      (await HistoryManager.latestVersion(projectId)) !==
        previous.historyVersion ||
      (await currentStructureVersion(projectId)) !== previous.structureVersion
    )
      throw pending()
    const expires = await freshRef(
      authorize,
      readHead,
      plan.checkpoint.remoteCommit,
      10_000
    )
    const operationId =
      step.kind === 'delete' && step.target.kind === 'document'
        ? gitHubDocumentOperationId(
            {
              projectId,
              repoFullName: scope.repoFullName,
              commit: plan.checkpoint.remoteCommit,
            },
            'retirement',
            absolute,
            step.target
          )
        : undefined
    /** @param {ScheduledCandidate} candidate @param {number} minimumMs @param {string} [ticketId] */
    async function dispatchCandidate(
      candidate,
      minimumMs,
      ticketId = randomUUID()
    ) {
      if (
        !journal ||
        journal.dispatches.length !== ordinal ||
        performance.now() >= expires
      )
        throw pending()
      await advance(
        dispatchScheduledStructuralPullStep(
          journal,
          ticketId,
          new Date(),
          candidate,
          resumedByOwner
            ? { kind: 'owner-resume', ownerId: resumedByOwner }
            : undefined
        )
      )
      await authorize(minimumMs)
      if (performance.now() >= expires) throw pending()
    }
    /** @type {import('../../../../app/src/Features/Project/GuardedStructureWrite.mjs').AuthorizeStructureWrite} */
    const authorizeStructureWrite = async (minimumMs, dispatch) => {
      await authorize(minimumMs + 3_250)
      if (
        !journal ||
        performance.now() >= expires ||
        dispatch.path !== absolute ||
        dispatch.parentFolderId !== parentId ||
        dispatch.structureVersionBefore !== previous.structureVersion
      )
        throw pending()
      const common = {
        path,
        entityId: dispatch.entityId,
        parentId,
        structureVersionBefore: previous.structureVersion,
      }
      const freshId = () =>
        id.safeParse(dispatch.entityId).success &&
        !observed.tree.ids.has(dispatch.entityId)
      /** @type {ScheduledCandidate} */
      let candidate
      /** @type {string|undefined} */
      let ticketId
      if (step.kind === 'add-folder') {
        if (dispatch.action !== 'add-folder' || !freshId()) throw pending()
        candidate = { ...common, action: 'add-folder', entityKind: 'folder' }
      } else if (step.kind === 'add') {
        if (
          dispatch.action !== 'add' ||
          dispatch.entityType !== (kind === 'document' ? 'doc' : 'file') ||
          dispatch.contentHash !== step.after.sha ||
          !freshId()
        )
          throw pending()
        candidate = {
          ...common,
          action: 'add',
          entityKind: kind === 'document' ? 'document' : 'file',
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
          !freshId()
        )
          throw pending()
        candidate = {
          ...common,
          action: 'replace',
          entityKind: 'file',
          replacedId: old.fileId,
          contentHash: step.after.sha,
          priorVersionOrRev: old.rev,
        }
      } else if (step.kind === 'move') {
        const old = step.target,
          entityId = old.kind === 'document' ? old.docId : old.fileId,
          prior = old.kind === 'document' ? old.version : old.rev
        if (
          dispatch.action !== 'move' ||
          dispatch.sourcePath !== '/' + step.path ||
          dispatch.sourceParentFolderId !== sourceParentId ||
          dispatch.entityType !== (old.kind === 'document' ? 'doc' : 'file') ||
          dispatch.entityId !== entityId ||
          dispatch.versionOrRev !== prior ||
          dispatch.contentHash !== step.before.sha ||
          !sourceParentId
        )
          throw pending()
        candidate = {
          ...common,
          action: 'move',
          entityKind: old.kind,
          sourcePath: step.path,
          sourceParentId,
          contentHash: step.after.sha,
          priorVersionOrRev: prior,
        }
      } else if (step.target.kind === 'document') {
        const old = step.target
        if (
          dispatch.action !== 'delete-doc' ||
          dispatch.entityId !== old.docId ||
          dispatch.version !== old.version ||
          !operationId ||
          dispatch.operationId !== operationId
        )
          throw pending()
        candidate = {
          ...common,
          action: 'delete',
          entityKind: 'document',
          contentHash: step.before.sha,
          priorVersionOrRev: old.version,
        }
        ticketId = operationId
        if (dispatch.phase === 'publication') {
          const admitted = journal.dispatches[ordinal]
          if (
            journal.dispatches.length !== ordinal + 1 ||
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
        const old = step.target
        if (
          dispatch.action !== 'delete-file' ||
          dispatch.entityId !== old.fileId ||
          dispatch.rev !== old.rev ||
          dispatch.contentHash !== step.before.sha
        )
          throw pending()
        candidate = {
          ...common,
          action: 'delete',
          entityKind: 'file',
          contentHash: step.before.sha,
          priorVersionOrRev: old.rev,
        }
      }
      await dispatchCandidate(candidate, minimumMs, ticketId)
    }

    if (step.kind === 'add-folder') {
      const folder = await UpdateMerger.promises.createGuardedFolder(
        actorId,
        projectId,
        'github',
        {
          vacant: true,
          path: absolute,
          folderId: parentId,
          authorizeStructureWrite,
        }
      )
      if (
        String(folder._id) !== journal.dispatches[ordinal]?.candidate.entityId
      )
        throw pending()
    } else if (step.kind === 'add' || step.kind === 'replace') {
      const fsPath = staged.get(step.path)
      if (!fsPath) throw pending()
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
            : {
                docId: step.target.docId,
                version: step.target.version,
                expectedContentHash: step.after.sha,
                authorizeWrite: async (/** @type {number} */ minimumMs) => {
                  await authorize(minimumMs + 3_250)
                  if (
                    (await currentStructureVersion(projectId)) !==
                      previous.structureVersion ||
                    performance.now() >= expires
                  )
                    throw pending()
                  if (step.target.kind !== 'document') throw pending()
                  await dispatchCandidate(
                    {
                      action: 'replace',
                      path,
                      entityKind: 'document',
                      entityId: step.target.docId,
                      parentId,
                      structureVersionBefore: previous.structureVersion,
                      contentHash: step.after.sha,
                      priorVersionOrRev: step.target.version,
                    },
                    minimumMs
                  )
                },
              }
      const added = await UpdateMerger.promises._mergeUpdate(
        actorId,
        projectId,
        absolute,
        fsPath,
        'github',
        expected
      )
      const candidate = journal.dispatches[ordinal]?.candidate
      if (
        !candidate ||
        candidate.action === 'add-folder' ||
        String(added.entityId) !== candidate.entityId ||
        added.contentHash !== candidate.contentHash ||
        added.entityType !==
          (candidate.entityKind === 'document' ? 'doc' : 'file') ||
        String(added.folderId) !== parentId ||
        (step.kind === 'replace' &&
          step.target.kind === 'file' &&
          added.rev !== step.target.rev + 1)
      )
        throw pending()
    } else if (step.kind === 'delete') {
      const target = step.target,
        entityId = target.kind === 'document' ? target.docId : target.fileId
      if (target.kind === 'document' && !operationId) throw pending()
      const deleted = await UpdateMerger.promises.deleteUpdate(
        actorId,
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
      if (String(deleted) !== entityId || !journal.dispatches[ordinal])
        throw pending()
    } else if (sourceParentId) {
      const target = step.target
      await UpdateMerger.promises.moveUpdate(actorId, projectId, 'github', {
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
      if (!journal.dispatches[ordinal]) throw pending()
    } else throw pending()
    const confirmation = await observeScheduledStep(
      projectId,
      journal,
      ordinal,
      authorize
    )
    await advance(confirmScheduledStructuralPullStep(journal, confirmation))
  }
  const terminal = await observeScheduledTerminal(projectId, journal, authorize)
  await freshRef(authorize, readHead, plan.checkpoint.remoteCommit, 10_000)
  await advance(sealScheduledStructuralPullJournal(journal, terminal))
  const deadline = await freshRef(
    authorize,
    readHead,
    plan.checkpoint.remoteCommit,
    10_000
  )
  if (
    (await HistoryManager.latestVersion(projectId)) !==
      terminal.historyVersion ||
    (await currentStructureVersion(projectId)) !== terminal.structureVersion
  )
    throw pending()
  await authorize(5_000)
  if (performance.now() >= deadline || !(await finish(journal))) throw pending()
  return {
    lastSyncCommit: plan.checkpoint.remoteCommit,
    lastSyncVersion: terminal.historyVersion,
  }
}

/**
 * Single new ordered structural scheduler. V1 receipts remain recovery-only.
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
  const baseVersion = savedVersion.data,
    startedAt = new Date()
  /** @type {ScheduledJournal|null} */
  let journal = null
  let claimed = false
  /** @type {Map<string,string>} */
  const staged = new Map()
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
  /** @param {ScheduledJournal|null} next */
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
    const hashes = historyFiles(history),
      tree = await liveTree(projectId, true)
    if (
      !hashes ||
      !matchesHistory(tree, hashes) ||
      tree.structureVersion === undefined
    )
      throw unsupported()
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
    if (!paths.length || paths.length > maxPullDocuments) throw unsupported()
    /** @type {Map<string,unknown>} */
    const targets = new Map()
    for (const path of paths) {
      const absolute = '/' + path,
        old = tree.leaves.get(absolute)
      if (before.has(path)) {
        if (
          old?.kind === 'file' &&
          !old.linked &&
          version.safeParse(old.rev).success &&
          sha.safeParse(old.hash).success
        )
          targets.set(absolute, { fileId: old.id, rev: old.rev })
        else if (old?.kind === 'document') {
          const doc = await liveDocument(projectId, path, old.id)
          if (!doc) throw unsupported()
          targets.set(absolute, doc)
        } else throw unsupported()
      } else {
        if (!vacant(tree, absolute)) throw unsupported()
        targets.set(absolute, null)
      }
    }
    const leafPlan = planDelegatedStructuralPull({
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
    if (leafPlan.kind !== 'planned') throw unsupported()
    const expanded = expandStructuralPullFolders(
      leafPlan.plan,
      [...tree.folders].map(([path, folderId]) => ({
        path: path.slice(1),
        folderId,
      })),
      [...hashes].map(([path, entry]) => ({ path, sha: entry.sha }))
    )
    if (expanded.kind !== 'planned' || !expanded.plan.steps.length)
      throw unsupported()
    const plan = expanded.plan
    const resultKinds = await stageValidatedOperations(
      projectId,
      plan,
      readBlob,
      staged
    )
    const refreshed = await checkpoint(
      projectId,
      authorize,
      plan.baseContentDigest,
      true
    )
    if (
      refreshed.historyVersion !== baseVersion ||
      !isDeepStrictEqual(refreshed.tree, tree)
    )
      throw unsupported()
    for (const step of plan.steps) {
      if (
        step.kind !== 'add-folder' &&
        step.kind !== 'add' &&
        step.target.kind === 'document'
      ) {
        const doc = await liveDocument(projectId, step.path, step.target.docId)
        if (
          !doc ||
          doc.version !== step.target.version ||
          doc.contentHash !== step.before.sha
        )
          throw unsupported()
      }
    }
    if (
      (await HistoryManager.latestVersion(projectId)) !== baseVersion ||
      (await currentStructureVersion(projectId)) !== tree.structureVersion
    )
      throw unsupported()
    const grant = baseline.delegation
    journal = createScheduledStructuralPullJournal({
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
      resultKinds,
      baseStructureVersion: tree.structureVersion,
      stepHistoryDigests: scheduledDigests(plan, hashes),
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

    return await executeRemainingSchedule({
      projectId,
      actorId: editorId,
      scope,
      journal,
      staged,
      authorize,
      readHead,
      advancePersisted: advance,
      finish: current =>
        SyncStateManager.finishStructuralPull(
          projectId,
          baseline,
          current,
          startedAt
        ),
    })
  } catch (error) {
    if (claimed) throw pending()
    throw error
  } finally {
    const cleanup = await Promise.allSettled(
      [...staged.values()].map(path => fsPromises.unlink(path))
    )
    if (cleanup.some(result => result.status === 'rejected'))
      logger.warn(
        { projectId },
        'Delegated structural GitHub staging cleanup failed'
      )
  }
}

const resumeRequest = z.strictObject({
  projectId: id,
  ownerId: id,
  linkId: id,
  expectedRevision: z.uuid(),
  attemptId: z.uuid(),
  prefixDigest: z.string().regex(/^[a-f0-9]{64}$/),
})

/** Reprove the original plan against the saved immutable base, never a fresh
 * plan of the partially changed live project.
 * @param {ScheduledJournal} journal @param {unknown} baseHistory
 * @param {Tree} current @param {Snapshot} snapshot @param {unknown} treeHeads
 */
function verifyResumedPlan(journal, baseHistory, current, snapshot, treeHeads) {
  const { intent } = journal,
    { plan } = intent
  const hashes = historyFiles(baseHistory)
  if (!hashes) throw pending()
  /** @type {Map<string,unknown>} */
  const targets = new Map()
  for (const step of plan.steps) {
    if (step.kind === 'add-folder') continue
    if (step.kind === 'add') {
      targets.set('/' + step.path, null)
      continue
    }
    const { kind: _kind, ...original } = step.target
    targets.set('/' + step.path, original)
    if (step.kind === 'move') targets.set('/' + step.after.path, null)
  }
  const proof = planDelegatedStructuralPull({
    checkpoint: {
      baseCommit: plan.checkpoint.baseCommit,
      baseVersion: plan.checkpoint.baseVersion,
      currentVersion: plan.checkpoint.baseVersion,
    },
    git: snapshot,
    treeHeads,
    previousHistory: baseHistory,
    currentHistory: baseHistory,
    targets,
  })
  if (proof.kind !== 'planned') throw pending()
  const addedFolders = new Set(
    journal.dispatches.flatMap(item =>
      item.verified?.effect.kind === 'folder'
        ? [item.verified.effect.folderId]
        : []
    )
  )
  const expanded = expandStructuralPullFolders(
    proof.plan,
    [...current.folders]
      .filter(([, folderId]) => !addedFolders.has(folderId))
      .map(([path, folderId]) => ({ path: path.slice(1), folderId })),
    [...hashes].map(([path, entry]) => ({ path, sha: entry.sha }))
  )
  if (
    expanded.kind !== 'planned' ||
    !isDeepStrictEqual(expanded.plan, plan) ||
    !isDeepStrictEqual(
      scheduledDigests(plan, hashes),
      intent.stepHistoryDigests
    )
  )
    throw pending()
}

/** Explicit owner-only continuation of a fully confirmed prefix. No ticket is
 * ever replayed, and this never enters observation-only recovery authority.
 * @param {unknown} input
 * @param {ReturnType<import('./GitHubAppSnapshotReader.mjs').createGitHubAppSnapshotReader>} readSnapshot
 */
export async function resumeScheduledStructuralPull(input, readSnapshot) {
  const parsed = resumeRequest.safeParse(input)
  const unresolved = /** @type {const} */ ({
    outcome: 'unresolved',
    reason: 'proof-mismatch',
  })
  if (!parsed.success) return unresolved
  const { attemptId, prefixDigest, ...action } = parsed.data
  const { projectId, ownerId, linkId, expectedRevision } = action
  return GitHubProjectDelegation.runAuthorizedOwnerStructuralResume(
    action,
    async (scope, leases) => {
      /** @type {Map<string,string>} */
      const staged = new Map()
      try {
        requireEnabled()
        const baseline = await SyncStateManager.getProjectState(projectId)
        const record = baseline?.pendingPull
        const stored = readScheduledStructuralPullJournal(record?.structural)
        const startedAt = record?.startedAt
        if (
          !baseline ||
          !record ||
          !stored ||
          !baseline.delegation ||
          !(startedAt instanceof Date) ||
          !Number.isFinite(startedAt.getTime())
        )
          return unresolved
        let journal = stored
        const { intent } = journal,
          { plan } = intent,
          grant = baseline.delegation,
          count = journal.dispatches.length
        if (
          journal.verified ||
          count === 0 ||
          count >= plan.steps.length ||
          journal.dispatches.some(item => !item.verified) ||
          scheduledStructuralPullPrefixDigest(journal) !== prefixDigest ||
          Object.hasOwn(record, 'mixed') ||
          Object.hasOwn(record, 'recovery') ||
          Object.hasOwn(record, 'verified') ||
          record.attemptId !== attemptId ||
          record.attemptId !== intent.attemptId ||
          record.editorId !== intent.editorId ||
          record.remoteCommit !== plan.checkpoint.remoteCommit ||
          intent.projectId !== projectId ||
          intent.linkId !== linkId ||
          baseline._id.toString() !== linkId ||
          intent.grant.ownerId !== ownerId ||
          grant.ownerId !== ownerId ||
          intent.grant.connectionGeneration !== grant.connectionGeneration ||
          intent.grant.ownershipRevision !==
            (grant.ownershipRevision ?? null) ||
          !sameScope(intent.scope, scope) ||
          baseline.delegationRevision !== expectedRevision ||
          grant.installationId !== scope.installationId ||
          baseline.repoId !== scope.repoId ||
          baseline.repoFullName !== scope.repoFullName ||
          baseline.defaultBranchName !== scope.defaultBranchName ||
          baseline.lastSyncCommit !== plan.checkpoint.baseCommit ||
          baseline.lastSyncVersion !== plan.checkpoint.baseVersion ||
          baseline.mergeStatus !== 'clean' ||
          baseline.unmergedBranchName != null ||
          baseline.unmergedBranchHead != null ||
          baseline.conflictVersion != null
        )
          return unresolved
        const resumeBaseline = baseline
        const claimTime = startedAt
        /** @type {Authorize} */
        async function authorize(minimumMs) {
          requireEnabled()
          if (
            Settings.githubSync?.projectDelegationWritesEnabled !== true ||
            !sameScope(await leases.reauthorize(), scope)
          )
            throw pending()
          await requireNoRefUpdate(scope)
          if (
            !(await SyncStateManager.matchesStructuralPullOwnerResumeState(
              projectId,
              resumeBaseline,
              journal,
              claimTime,
              ownerId
            ))
          )
            throw pending()
          await requireLease(leases, minimumMs)
        }
        /** @param {ScheduledJournal} next */
        async function advance(next) {
          const accepted =
            next.dispatches.length > journal.dispatches.length
              ? await SyncStateManager.appendStructuralPullOwnerResume(
                  projectId,
                  resumeBaseline,
                  journal,
                  next,
                  claimTime,
                  ownerId
                )
              : await SyncStateManager.advanceStructuralPullOwnerResume(
                  projectId,
                  resumeBaseline,
                  journal,
                  next,
                  claimTime,
                  ownerId
                )
          if (!accepted) throw pending()
          journal = next
        }
        const expected = prefix(journal, count)
        const observed = await checkpoint(
          projectId,
          authorize,
          expected.historyDigest,
          true
        )
        if (
          observed.historyVersion !== expected.historyVersion ||
          observed.tree.structureVersion !== expected.structureVersion
        )
          throw pending()
        await verifyPrefixEffects(projectId, journal, observed.tree, count)
        await authorize(branchObservationTimeoutMs)
        const { snapshot, treeHeads, readBlob, readHead } = await readSnapshot(
          scope,
          plan.checkpoint.baseCommit
        )
        if (
          snapshot.baseCommit !== plan.checkpoint.baseCommit ||
          snapshot.remoteCommit !== plan.checkpoint.remoteCommit
        )
          throw pending()
        await authorize(proofBudget)
        const baseHistory = await HistoryManager.getCheckpointSnapshot(
          projectId,
          plan.checkpoint.baseVersion
        )
        verifyResumedPlan(
          journal,
          baseHistory,
          observed.tree,
          snapshot,
          treeHeads
        )
        const kinds = await stageValidatedOperations(
          projectId,
          plan,
          readBlob,
          staged,
          count
        )
        if (!isDeepStrictEqual(kinds, intent.resultKinds.slice(count)))
          throw pending()
        const result = await executeRemainingSchedule({
          projectId,
          actorId: ownerId,
          scope,
          journal,
          staged,
          authorize,
          readHead,
          advancePersisted: advance,
          resumedByOwner: ownerId,
          finish: current =>
            SyncStateManager.finishStructuralPullOwnerResume(
              projectId,
              resumeBaseline,
              current,
              claimTime,
              ownerId
            ),
        })
        return { outcome: /** @type {const} */ ('settled'), ...result }
      } catch {
        return unresolved
      } finally {
        const cleanup = await Promise.allSettled(
          [...staged.values()].map(path => fsPromises.unlink(path))
        )
        if (cleanup.some(result => result.status === 'rejected'))
          logger.warn(
            { projectId },
            'Delegated structural GitHub staging cleanup failed'
          )
      }
    }
  )
}

/** @typedef {{project:Authority['project'],owner:Authority['owner'],ownershipRevision:string|null,reauthorize:()=>Promise<Link>}} OwnerAuthority */
/** @param {Tree} tree @param {ScheduledParent} binding */
function originalParentMatches(tree, binding) {
  return binding.kind === 'existing'
    ? tree.folders.get('/' + binding.path) === binding.folderId
    : vacant(tree, '/' + binding.path)
}
/** @param {string} projectId @param {ScheduledJournal} journal @param {Tree} tree */
async function originalScheduleMatches(projectId, journal, tree) {
  for (const step of journal.intent.plan.steps) {
    if (!originalParentMatches(tree, step.parent)) return false
    if (
      step.kind === 'move' &&
      !originalParentMatches(tree, step.destinationParent)
    )
      return false
    if (step.kind === 'add-folder' || step.kind === 'add') {
      if (!vacant(tree, '/' + step.path)) return false
      continue
    }
    if (step.kind === 'move' && !vacant(tree, '/' + step.after.path))
      return false
    const old = tree.leaves.get('/' + step.path)
    if (step.target.kind === 'file') {
      if (
        old?.kind !== 'file' ||
        old.id !== step.target.fileId ||
        old.rev !== step.target.rev ||
        old.hash !== step.before.sha ||
        old.linked
      )
        return false
    } else {
      const doc =
        old?.kind === 'document' && old.id === step.target.docId
          ? await liveDocument(projectId, step.path, old.id)
          : null
      if (
        !doc ||
        doc.version !== step.target.version ||
        doc.contentHash !== step.before.sha
      )
        return false
    }
  }
  return true
}

/**
 * Owner recovery never creates a new dispatch or repeats a project mutation.
 * If only a prefix completed, acknowledge exact evidence and leave suffix
 * unresolved. The separate explicit owner-resume path may admit new tickets.
 * @param {{projectId:string,ownerId:string,expectedRevision:string|null,attemptId:string,link:Link,leases:OwnerAuthority,readHead:ReadBranchHead}} input
 * @param {ScheduledJournal} prepared
 */
async function recoverScheduledPull(input, prepared) {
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
    let journal = prepared
    const { intent } = journal,
      { plan } = intent
    const revision = z.uuid().safeParse(expectedRevision)
    const startedAt = record?.startedAt
    if (
      !record ||
      !revision.success ||
      !(startedAt instanceof Date) ||
      !Number.isFinite(startedAt.getTime()) ||
      Object.hasOwn(record, 'mixed') ||
      Object.hasOwn(record, 'recovery') ||
      Object.hasOwn(record, 'verified') ||
      record.attemptId !== attemptId ||
      record.attemptId !== intent.attemptId ||
      record.editorId !== intent.editorId ||
      record.remoteCommit !== plan.checkpoint.remoteCommit ||
      intent.projectId !== projectId ||
      intent.linkId !== link._id.toString() ||
      intent.grant.ownerId !== ownerId ||
      intent.grant.ownershipRevision !== leases.ownershipRevision ||
      link.delegationRevision !== revision.data ||
      link.repoId !== intent.scope.repoId ||
      link.repoFullName !== intent.scope.repoFullName ||
      link.defaultBranchName !== intent.scope.defaultBranchName ||
      link.lastSyncCommit !== plan.checkpoint.baseCommit ||
      link.lastSyncVersion !== plan.checkpoint.baseVersion ||
      link.mergeStatus !== 'clean' ||
      link.unmergedBranchName != null ||
      link.unmergedBranchHead != null ||
      link.conflictVersion != null
    )
      return unresolved
    const claimTime = startedAt
    const scope = { ...intent.scope, revision: revision.data }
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
          claimTime
        ))
      )
        throw pending()
      await requireLease(leases, minimumMs)
    }
    /** @param {ScheduledJournal|null} next */
    async function advance(next) {
      if (
        !next ||
        !(await SyncStateManager.advanceStructuralPullRecovery(
          projectId,
          link,
          journal,
          next,
          claimTime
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
        plan.baseContentDigest,
        true
      )
      if (
        observed.historyVersion !== plan.checkpoint.baseVersion ||
        observed.tree.structureVersion !== intent.baseStructureVersion ||
        !(await originalScheduleMatches(projectId, journal, observed.tree)) ||
        (await HistoryManager.latestVersion(projectId)) !==
          plan.checkpoint.baseVersion ||
        (await currentStructureVersion(projectId)) !==
          intent.baseStructureVersion
      )
        return unresolved
      await authorize(10_000)
      if (
        !(await SyncStateManager.abortPreparedStructuralPull(
          projectId,
          link,
          journal,
          claimTime
        ))
      )
        return unresolved
      return /** @type {const} */ ({
        outcome: 'settled',
        lastSyncCommit: plan.checkpoint.baseCommit,
        lastSyncVersion: plan.checkpoint.baseVersion,
      })
    }
    const ordinal = journal.dispatches.length - 1
    if (!journal.dispatches[ordinal].verified) {
      const observed = await observeScheduledStep(
        projectId,
        journal,
        ordinal,
        authorize
      )
      await freshRef(
        authorize,
        () => readHead(scope),
        plan.checkpoint.remoteCommit,
        10_000
      )
      await advance(confirmScheduledStructuralPullStep(journal, observed))
    }
    if (journal.dispatches.length !== plan.steps.length) return unresolved
    const terminal = await observeScheduledTerminal(
      projectId,
      journal,
      authorize
    )
    await freshRef(
      authorize,
      () => readHead(scope),
      plan.checkpoint.remoteCommit,
      10_000
    )
    if (!journal.verified)
      await advance(sealScheduledStructuralPullJournal(journal, terminal))
    const deadline = await freshRef(
      authorize,
      () => readHead(scope),
      plan.checkpoint.remoteCommit,
      10_000
    )
    if (
      (await HistoryManager.latestVersion(projectId)) !==
        terminal.historyVersion ||
      (await currentStructureVersion(projectId)) !== terminal.structureVersion
    )
      return unresolved
    await authorize(5_000)
    if (
      performance.now() >= deadline ||
      !(await SyncStateManager.finishStructuralPullRecovery(
        projectId,
        link,
        journal,
        claimTime
      ))
    )
      return unresolved
    return /** @type {const} */ ({
      outcome: 'settled',
      lastSyncCommit: plan.checkpoint.remoteCommit,
      lastSyncVersion: terminal.historyVersion,
    })
  } catch {
    return unresolved
  }
}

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
    const scheduled = readScheduledStructuralPullJournal(record?.structural)
    if (scheduled) return recoverScheduledPull(input, scheduled)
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

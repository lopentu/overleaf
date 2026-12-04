// @ts-check
import { z } from 'zod'

import SafePath from '../../../../app/src/Features/Project/SafePath.mjs'
import {
  gitBlobSha,
  gitPathOrder,
  gitTreeSha,
  maxSnapshotBlobBytes,
  snapshotContentDigest,
  validTreePath,
} from './GitHubAppSnapshotReader.mjs'
import { readDelegatedFileCheckpoints } from './GitHubDelegatedChangePlan.mjs'
import { requireDelegatedPaths } from './GitHubExportPlan.mjs'
import { maxPullDocuments } from './GitHubPullEvidence.mjs'
import { PermissionDeniedError } from './GitSyncErrors.mjs'

const maxBatchBytes = 2 * 1024 * 1024
export const maxStructuralScheduleSteps = 64
const maxLiveFolderEntries = 10_000
const sha = z.string().regex(/^[0-9a-f]{40}$/)
const objectId = z.string().regex(/^[0-9a-f]{24}$/)
const version = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const checkpointSchema = z.strictObject({
  baseCommit: sha,
  baseVersion: version,
  currentVersion: version,
})
const treeHeadsSchema = z.strictObject({ base: sha, remote: sha })
const documentSchema = z.strictObject({
  docId: objectId,
  version,
  contentHash: sha,
})
const fileSchema = z.strictObject({ fileId: objectId, rev: version })
const folderTreeSchema = z
  .array(z.strictObject({ path: z.string().max(1024), folderId: objectId }))
  .max(maxLiveFolderEntries)
const baseLeavesSchema = z
  .array(z.strictObject({ path: z.string().min(1).max(1024), sha }))
  .max(maxLiveFolderEntries)

/** @typedef {import('./GitHubAppSnapshotReader.mjs').SnapshotTreeEntry} TreeEntry */
/** @typedef {TreeEntry & {type: 'blob', mode: '100644'}} Leaf */
/** @typedef {{kind: 'document'} & z.infer<typeof documentSchema> | {kind: 'file'} & z.infer<typeof fileSchema>} ExistingTarget */
/** @typedef {{kind: 'vacant'}} VacantTarget */
/** @typedef {{kind: 'delete', path: string, before: Leaf, target: ExistingTarget} | {kind: 'replace', path: string, before: Leaf, after: Leaf, target: ExistingTarget} | {kind: 'add', path: string, after: Leaf, target: VacantTarget} | {kind: 'move', path: string, before: Leaf, after: Leaf, target: ExistingTarget, destination: VacantTarget}} StructuralStep */
/** @typedef {{format: 1, checkpoint: {baseCommit: string, remoteCommit: string, baseVersion: number}, baseTreeSha: string, remoteTreeSha: string, baseContentDigest: string, remoteContentDigest: string, steps: StructuralStep[]}} StructuralPlan */
/** @typedef {{kind: 'existing', path: string, folderId: string}} ExistingParentBinding */
/** @typedef {{kind: 'created', path: string, ordinal: number}} CreatedParentBinding */
/** @typedef {ExistingParentBinding | CreatedParentBinding} ParentBinding */
/** @typedef {{kind: 'add-folder', path: string, parent: ParentBinding} | (Extract<StructuralStep,{kind:'add'}> & {parent: ParentBinding}) | (Extract<StructuralStep,{kind:'delete'|'replace'}> & {parent: ExistingParentBinding}) | (Extract<StructuralStep,{kind:'move'}> & {parent: ExistingParentBinding, destinationParent: ParentBinding})} ExpandedStructuralStep */
/** @typedef {Omit<StructuralPlan, 'format' | 'steps'> & {format: 2, steps: ExpandedStructuralStep[]}} ExpandedStructuralPlan */
/** @typedef {'invalid-checkpoint' | 'unsupported-snapshot' | 'base-unproven' | 'local-changed' | 'tree-unproven' | 'unsafe-path' | 'case-collision' | 'ancestor-transition' | 'unsupported-mode' | 'protected-path' | 'target-unproven' | 'path-limit' | 'blob-unproven' | 'folder-unproven'} RefusalReason */

/** @param {RefusalReason} reason */
function refused(reason) {
  return { kind: /** @type {const} */ ('refused'), reason }
}

/** @param {string} path */
function prefixes(path) {
  const parts = path.split('/')
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'))
}

/**
 * Both full snapshots must be representable by normal project entity paths.
 * Reject case-only transitions and collisions in any shared directory, not
 * just two leaf names. Folder/path identity proof belongs to the dispatcher.
 * @param {Set<string>} paths
 * @returns {'unsafe-path' | 'case-collision' | null}
 */
function checkPaths(paths) {
  const spellings = new Map()
  for (const path of paths) {
    if (
      !validTreePath(path) ||
      !SafePath.isCleanPath(path) ||
      path.split('/').some(part => SafePath.isBlockedFilename(part))
    )
      return 'unsafe-path'
    for (const prefix of prefixes(path)) {
      const folded = prefix.normalize('NFC').toLowerCase()
      const previous = spellings.get(folded)
      if (previous != null && previous !== prefix) return 'case-collision'
      spellings.set(folded, prefix)
    }
  }
  return null
}

/** @param {TreeEntry | undefined} entry @returns {Leaf | null} */
function ordinaryLeaf(entry) {
  if (!entry || entry.type !== 'blob' || entry.mode !== '100644') return null
  return { path: entry.path, type: 'blob', mode: '100644', sha: entry.sha }
}

/** @param {unknown} observation @param {Leaf} before @returns {ExistingTarget | null} */
function expectedTarget(observation, before) {
  const doc = documentSchema.safeParse(observation)
  if (doc.success && doc.data.contentHash === before.sha)
    return { kind: 'document', ...doc.data }
  const file = fileSchema.safeParse(observation)
  if (file.success) return { kind: 'file', ...file.data }
  return null
}

/** @param {Map<string, {sha: string}>} files */
function contentHashes(files) {
  return new Map([...files].map(([path, entry]) => [path, entry.sha]))
}

/** @param {Map<string, {sha: string}>} files */
function hashCounts(files) {
  const counts = new Map()
  for (const { sha } of files.values())
    counts.set(sha, (counts.get(sha) ?? 0) + 1)
  return counts
}

/**
 * An inert structural-delta plan. Inputs must come from the exact saved
 * HistoryManager.getCheckpointSnapshot and a clean current checkpoint,
 * pinned provider reader, and affected-path observations captured under
 * ordinary server authority. A null target denotes explicitly observed
 * vacancy, never an omitted or failed observation.
 *
 * The plan carries raw Git blob identities, not yet classified Overleaf
 * entity types. Before any effect the worker must stage immutable blobs,
 * apply FileTypeManager/normal text normalization, revalidate live targets
 * and missing destination/parent paths, and durably journal authorized
 * steps. This module neither dispatches a mutation nor grants authority.
 *
 * @param {{checkpoint: unknown, git: unknown, treeHeads: unknown,
 * previousHistory: unknown, currentHistory: unknown, targets: Map<string, unknown>}} input
 * @returns {{kind: 'planned', plan: StructuralPlan} | ReturnType<typeof refused>}
 */
export function planDelegatedStructuralPull(input) {
  const checkpoint = checkpointSchema.safeParse(input.checkpoint)
  const treeHeads = treeHeadsSchema.safeParse(input.treeHeads)
  if (!checkpoint.success) return refused('invalid-checkpoint')
  if (checkpoint.data.currentVersion !== checkpoint.data.baseVersion)
    return refused('local-changed')
  if (!treeHeads.success) return refused('tree-unproven')
  const proof = readDelegatedFileCheckpoints(
    input.git,
    input.previousHistory,
    input.currentHistory
  )
  if (proof.kind === 'base-unproven') return refused('base-unproven')
  if (proof.kind !== 'verified') return refused('unsupported-snapshot')
  const { git, base, remote, current } = proof
  if (
    git.baseCommit !== checkpoint.data.baseCommit ||
    !sha.safeParse(git.remoteCommit).success
  )
    return refused('invalid-checkpoint')
  if (
    base.size !== current.size ||
    [...base].some(([path, leaf]) => current.get(path)?.sha !== leaf.sha)
  )
    return refused('local-changed')

  const baseTreeSha = gitTreeSha(git.base, true)
  const remoteTreeSha = gitTreeSha(git.remote, true)
  if (
    baseTreeSha == null ||
    remoteTreeSha == null ||
    baseTreeSha !== treeHeads.data.base ||
    remoteTreeSha !== treeHeads.data.remote ||
    (git.baseCommit === git.remoteCommit && baseTreeSha !== remoteTreeSha)
  )
    return refused('tree-unproven')

  const pathFailure = checkPaths(new Set([...base.keys(), ...remote.keys()]))
  if (pathFailure) return refused(pathFailure)
  // Leaves alone cannot prove that the project's existing folder is exactly
  // empty or safe to retire. Prefix exchanges require a later, independently
  // verified delete/create transaction with explicit folder identity proof.
  for (const [source, other] of [
    [base, remote],
    [remote, base],
  ]) {
    for (const path of source.keys()) {
      if (
        prefixes(path)
          .slice(0, -1)
          .some(parent => other.has(parent))
      )
        return refused('ancestor-transition')
    }
  }

  const beforeEntries = new Map(git.base.map(entry => [entry.path, entry]))
  const afterEntries = new Map(git.remote.map(entry => [entry.path, entry]))
  const paths = [...new Set([...base.keys(), ...remote.keys()])]
    .filter(path => {
      const before = base.get(path)
      const after = remote.get(path)
      return before?.sha !== after?.sha || before?.mode !== after?.mode
    })
    .sort(gitPathOrder)
  if (paths.length > maxPullDocuments) return refused('path-limit')
  try {
    requireDelegatedPaths(paths)
  } catch (error) {
    if (!(error instanceof PermissionDeniedError)) throw error
    return refused('protected-path')
  }

  /** @type {Map<string, Extract<StructuralStep, {kind: 'delete'}>>} */
  const deletes = new Map()
  /** @type {Map<string, Extract<StructuralStep, {kind: 'add'}>>} */
  const adds = new Map()
  /** @type {Array<Extract<StructuralStep, {kind: 'replace'}>>} */
  const replacements = []
  const seenIds = new Set()
  for (const path of paths) {
    const before = ordinaryLeaf(beforeEntries.get(path))
    const after = ordinaryLeaf(afterEntries.get(path))
    // Unchanged executable files may remain untouched; no structural or
    // content mutation of mode 100755 or a mode transition is represented.
    if ((base.has(path) && !before) || (remote.has(path) && !after))
      return refused('unsupported-mode')

    const observation = input.targets.get('/' + path)
    if (!before) {
      if (!after || observation !== null) return refused('target-unproven')
      adds.set(path, { kind: 'add', path, after, target: { kind: 'vacant' } })
      continue
    }
    const target = expectedTarget(observation, before)
    if (!target) return refused('target-unproven')
    const id = target.kind === 'document' ? target.docId : target.fileId
    if (seenIds.has(id)) return refused('target-unproven')
    seenIds.add(id)
    if (!after) deletes.set(path, { kind: 'delete', path, before, target })
    else replacements.push({ kind: 'replace', path, before, after, target })
  }

  // An unchanged-content move preserves entity identity only when that
  // content is unique across both complete snapshots. Git cannot prove
  // rename provenance for duplicates or changed bytes: retire/add instead.
  const beforeCounts = hashCounts(base)
  const afterCounts = hashCounts(remote)
  const additionsByHash = new Map(
    [...adds.values()].map(add => [add.after.sha, add])
  )
  /** @type {Array<Extract<StructuralStep, {kind: 'move'}>>} */
  const moves = []
  for (const [path, removal] of deletes) {
    const hash = removal.before.sha
    const addition = additionsByHash.get(hash)
    if (
      beforeCounts.get(hash) !== 1 ||
      afterCounts.get(hash) !== 1 ||
      !addition
    )
      continue
    moves.push({
      kind: 'move',
      path,
      before: removal.before,
      after: addition.after,
      target: removal.target,
      destination: addition.target,
    })
    deletes.delete(path)
    adds.delete(addition.path)
  }

  const baseContentDigest = snapshotContentDigest(contentHashes(base))
  const remoteContentDigest = snapshotContentDigest(contentHashes(remote))
  if (!baseContentDigest || !remoteContentDigest)
    return refused('unsupported-snapshot')
  return {
    kind: 'planned',
    plan: {
      format: 1,
      checkpoint: {
        baseCommit: git.baseCommit,
        remoteCommit: git.remoteCommit,
        baseVersion: checkpoint.data.baseVersion,
      },
      baseTreeSha,
      remoteTreeSha,
      baseContentDigest,
      remoteContentDigest,
      steps: [...deletes.values(), ...moves, ...replacements, ...adds.values()],
    },
  }
}

/** @param {string} path */
function parentPath(path) {
  const slash = path.lastIndexOf('/')
  return slash < 0 ? '' : path.slice(0, slash)
}

/**
 * Expand a verified format-1 leaf plan using the COMPLETE authoritative
 * live folder tree (including empty folders and explicit root ID) and the
 * COMPLETE live base leaf paths/content hashes from the same observation.
 * All paths are repository-relative; only the root folder has path ''.
 * Existing parents have exact IDs; a new parent can only reference the
 * zero-based ordinal of a previously scheduled explicit folder addition.
 *
 * This remains inert: it cannot establish that the caller captured a complete
 * live tree, reserve a folder ID, grant authority, or dispatch any mutation.
 * The executor must reobserve and authorize each bound step; the journal
 * confirms a newly created parent before a dependent step can use its ID.
 * @param {StructuralPlan} plan
 * @param {unknown} liveFolders
 * @param {unknown} baseLeaves
 * @returns {{kind:'planned', plan: ExpandedStructuralPlan} | ReturnType<typeof refused>}
 */
export function expandStructuralPullFolders(plan, liveFolders, baseLeaves) {
  const folders = folderTreeSchema.safeParse(liveFolders)
  const leaves = baseLeavesSchema.safeParse(baseLeaves)
  if (!folders.success) return refused('folder-unproven')
  if (!leaves.success) return refused('base-unproven')
  if (plan.format !== 1) return refused('tree-unproven')
  if (plan.steps.length > maxPullDocuments) return refused('path-limit')

  /** @type {Map<string, ParentBinding>} */
  const bindings = new Map()
  const ids = new Set()
  for (const { path, folderId } of folders.data) {
    if (bindings.has(path) || ids.has(folderId))
      return refused('folder-unproven')
    bindings.set(path, { kind: 'existing', path, folderId })
    ids.add(folderId)
  }
  if (!bindings.has('')) return refused('folder-unproven')
  const base = new Map(leaves.data.map(({ path, sha }) => [path, sha]))
  if (
    base.size !== leaves.data.length ||
    snapshotContentDigest(base) !== plan.baseContentDigest
  )
    return refused('base-unproven')

  const paths = new Set([...base.keys(), ...bindings.keys()].filter(Boolean))
  /** @type {Set<string>} */
  const touched = new Set()
  for (const step of plan.steps) {
    if (touched.has(step.path)) return refused('tree-unproven')
    touched.add(step.path)
    paths.add(step.path)
    if (step.kind === 'move') {
      if (touched.has(step.after.path)) return refused('tree-unproven')
      touched.add(step.after.path)
      paths.add(step.after.path)
    }
  }
  if (touched.size > maxPullDocuments) return refused('path-limit')
  const pathFailure = checkPaths(paths)
  if (pathFailure) return refused(pathFailure)
  for (const path of bindings.keys()) {
    if (path && !bindings.has(parentPath(path)))
      return refused('folder-unproven')
    if (base.has(path)) return refused('ancestor-transition')
  }
  for (const path of base.keys()) {
    if (!bindings.has(parentPath(path))) return refused('folder-unproven')
  }
  try {
    requireDelegatedPaths([...touched])
  } catch (error) {
    if (!(error instanceof PermissionDeniedError)) throw error
    return refused('protected-path')
  }

  const current = new Map(base)
  /** @type {ExpandedStructuralStep[]} */
  const steps = []

  /** @param {string} target @returns {{kind:'bound',parent:ParentBinding}|ReturnType<typeof refused>} */
  function ensureDestinationParent(target) {
    if (bindings.has(target) || base.has(target) || current.has(target))
      return refused('ancestor-transition')
    const root = bindings.get('')
    if (!root) return refused('folder-unproven')
    let parent = root
    for (const path of prefixes(target).slice(0, -1)) {
      if (base.has(path) || current.has(path))
        return refused('ancestor-transition')
      const existing = bindings.get(path)
      if (existing) {
        parent = existing
        continue
      }
      try {
        requireDelegatedPaths([path])
      } catch (error) {
        if (!(error instanceof PermissionDeniedError)) throw error
        return refused('protected-path')
      }
      if (steps.length >= maxStructuralScheduleSteps)
        return refused('path-limit')
      const ordinal = steps.length
      steps.push({ kind: 'add-folder', path, parent })
      parent = { kind: 'created', path, ordinal }
      bindings.set(path, parent)
    }
    return { kind: 'bound', parent }
  }

  for (const step of plan.steps) {
    if (step.kind === 'add') {
      if (
        !ordinaryLeaf(step.after) ||
        step.after.path !== step.path ||
        step.target.kind !== 'vacant'
      )
        return refused('tree-unproven')
      const destination = ensureDestinationParent(step.path)
      if (destination.kind === 'refused') return destination
      steps.push({ ...step, parent: destination.parent })
      current.set(step.path, step.after.sha)
    } else {
      const parent = bindings.get(parentPath(step.path))
      if (
        !ordinaryLeaf(step.before) ||
        step.before.path !== step.path ||
        base.get(step.path) !== step.before.sha ||
        current.get(step.path) !== step.before.sha
      )
        return refused('tree-unproven')
      if (parent?.kind !== 'existing') return refused('folder-unproven')
      const { kind, ...observation } = step.target
      const provenTarget = expectedTarget(observation, step.before)
      if (!provenTarget || provenTarget.kind !== kind)
        return refused('target-unproven')
      const id =
        provenTarget.kind === 'document'
          ? provenTarget.docId
          : provenTarget.fileId
      if (ids.has(id)) return refused('target-unproven')
      ids.add(id)
      if (step.kind === 'move') {
        if (
          !ordinaryLeaf(step.after) ||
          step.after.sha !== step.before.sha ||
          step.destination.kind !== 'vacant'
        )
          return refused('tree-unproven')
        const destination = ensureDestinationParent(step.after.path)
        if (destination.kind === 'refused') return destination
        steps.push({ ...step, parent, destinationParent: destination.parent })
        current.delete(step.path)
        current.set(step.after.path, step.after.sha)
      } else if (step.kind === 'replace') {
        if (!ordinaryLeaf(step.after) || step.after.path !== step.path)
          return refused('tree-unproven')
        steps.push({ ...step, parent })
        current.set(step.path, step.after.sha)
      } else if (step.kind === 'delete') {
        steps.push({ ...step, parent })
        current.delete(step.path)
      } else {
        return refused('tree-unproven')
      }
    }
    if (steps.length > maxStructuralScheduleSteps) return refused('path-limit')
  }
  if (snapshotContentDigest(current) !== plan.remoteContentDigest)
    return refused('tree-unproven')
  return { kind: 'planned', plan: { ...plan, format: 2, steps } }
}

/**
 * Bounded immutable blob observation for additions/replacements only. The
 * worker can implement this reader by retaining staged, verified bytes for
 * classification; this result stores no content and is not a mutation proof.
 * @param {StructuralPlan | ExpandedStructuralPlan} plan
 * @param {import('./GitHubAppSnapshotReader.mjs').ReadSnapshotBlob} read
 */
export async function verifyStructuralPullBlobs(plan, read) {
  let totalBytes = 0
  /** @type {Array<{path: string, sha: string, bytes: number}>} */
  const blobs = []
  for (const step of plan.steps) {
    if (step.kind !== 'add' && step.kind !== 'replace') continue
    const limit = Math.min(maxSnapshotBlobBytes, maxBatchBytes - totalBytes)
    if (limit <= 0) return refused('blob-unproven')
    try {
      const bytes = await read(step.after, limit)
      if (
        !Buffer.isBuffer(bytes) ||
        bytes.length > limit ||
        gitBlobSha(bytes) !== step.after.sha
      )
        return refused('blob-unproven')
      blobs.push({ path: step.path, sha: step.after.sha, bytes: bytes.length })
      totalBytes += bytes.length
    } catch {
      return refused('blob-unproven')
    }
  }
  return { kind: /** @type {const} */ ('verified'), totalBytes, blobs }
}

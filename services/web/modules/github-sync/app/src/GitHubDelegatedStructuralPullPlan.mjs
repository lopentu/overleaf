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

/** @typedef {import('./GitHubAppSnapshotReader.mjs').SnapshotTreeEntry} TreeEntry */
/** @typedef {TreeEntry & {type: 'blob', mode: '100644'}} Leaf */
/** @typedef {{kind: 'document'} & z.infer<typeof documentSchema> | {kind: 'file'} & z.infer<typeof fileSchema>} ExistingTarget */
/** @typedef {{kind: 'vacant'}} VacantTarget */
/** @typedef {{kind: 'delete', path: string, before: Leaf, target: ExistingTarget} | {kind: 'replace', path: string, before: Leaf, after: Leaf, target: ExistingTarget} | {kind: 'add', path: string, after: Leaf, target: VacantTarget} | {kind: 'move', path: string, before: Leaf, after: Leaf, target: ExistingTarget, destination: VacantTarget}} StructuralStep */
/** @typedef {{format: 1, checkpoint: {baseCommit: string, remoteCommit: string, baseVersion: number}, baseTreeSha: string, remoteTreeSha: string, baseContentDigest: string, remoteContentDigest: string, steps: StructuralStep[]}} StructuralPlan */
/** @typedef {'invalid-checkpoint' | 'unsupported-snapshot' | 'base-unproven' | 'local-changed' | 'tree-unproven' | 'unsafe-path' | 'case-collision' | 'ancestor-transition' | 'unsupported-mode' | 'protected-path' | 'target-unproven' | 'path-limit' | 'blob-unproven'} RefusalReason */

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

/**
 * Bounded immutable blob observation for additions/replacements only. The
 * worker can implement this reader by retaining staged, verified bytes for
 * classification; this result stores no content and is not a mutation proof.
 * @param {StructuralPlan} plan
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

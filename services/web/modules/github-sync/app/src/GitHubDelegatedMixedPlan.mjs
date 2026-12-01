// @ts-check
import { z } from 'zod'

import FileTypeManager from '../../../../app/src/Features/Uploads/FileTypeManager.mjs'
import {
  gitBlobSha,
  gitPathOrder,
  gitTreeSha,
  maxSnapshotBlobBytes,
  snapshotContentDigest,
} from './GitHubAppSnapshotReader.mjs'
import { readDelegatedFileCheckpoints } from './GitHubDelegatedChangePlan.mjs'
import { requireDelegatedPaths } from './GitHubExportPlan.mjs'
import { PermissionDeniedError } from './GitSyncErrors.mjs'

const maxDocuments = 8
const maxBatchBytes = 2 * 1024 * 1024
const objectId = z.string().regex(/^[0-9a-f]{24}$/)
const gitSha = z.string().regex(/^[0-9a-f]{40}$/)
const version = z.number().int().nonnegative()
const checkpointSchema = z.strictObject({
  projectId: objectId,
  baseCommit: gitSha,
  baseVersion: version,
  currentVersion: version,
})
const treeHeadsSchema = z.strictObject({ base: gitSha, remote: gitSha })
const targetSchema = z.strictObject({ docId: objectId, version })
const diffSchema = z
  .array(
    z.strictObject({
      pathname: z.string().max(1024),
      operation: z.literal('edited').optional(),
      editable: z.boolean().nullish(),
    })
  )
  .max(10_000)
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** @typedef {import('./GitHubAppSnapshotReader.mjs').SnapshotTreeEntry} TreeEntry */
/** @typedef {{path: string, docId: string, version: number, baseSha: string, localSha: string, remoteSha: string, resultSha: string}} DocumentChange */

/**
 * @param {() => Promise<Buffer>} read
 * @param {string} sha
 * @param {number} limit
 */
async function checkedTextSize(read, sha, limit) {
  if (limit <= 0) return null
  try {
    const bytes = await read()
    if (
      !Buffer.isBuffer(bytes) ||
      bytes.length > limit ||
      gitBlobSha(bytes) !== sha
    )
      return null
    const text = decoder.decode(bytes)
    // UpdateMerger normalizes line endings. Only plan bytes that both sides
    // can persist unchanged. getType accepts editable text at an existing doc.
    if (
      text.includes('\r') ||
      text.startsWith('\uFEFF') ||
      !FileTypeManager.isEditable(text)
    )
      return null
    return bytes.length
  } catch {
    return null
  }
}

/**
 * Plan disjoint, two-sided edits from server-pinned observations. The History
 * diff must cover the exact saved/current versions; targets are the live
 * existing-doc IDs and versions from captureImportTargets. Readers must be
 * bounded reads of their passed immutable versions or blob identities.
 * A future worker must durably claim the plan and independently verify those
 * observations before dispatch. The plan carries no text and grants no lease.
 * @param {{checkpoint: unknown, git: unknown, treeHeads: unknown, previousHistory: unknown, currentHistory: unknown, historyDiff: unknown, targets: Map<string, unknown>, readLocalBlob: (version: number, path: string, limit: number) => Promise<Buffer>, readRemoteBlob: (entry: TreeEntry, limit: number) => Promise<Buffer>}} input
 */
export async function planDelegatedMixedDocuments(input) {
  const checkpoint = checkpointSchema.safeParse(input.checkpoint)
  const treeHeads = treeHeadsSchema.safeParse(input.treeHeads)
  const diff = diffSchema.safeParse(input.historyDiff)
  const proof = readDelegatedFileCheckpoints(
    input.git,
    input.previousHistory,
    input.currentHistory
  )
  if (
    !checkpoint.success ||
    !treeHeads.success ||
    !diff.success ||
    proof.kind !== 'verified'
  )
    return null
  const { git, base, remote, current } = proof
  if (
    git.baseCommit !== checkpoint.data.baseCommit ||
    git.baseCommit === git.remoteCommit ||
    !gitSha.safeParse(git.remoteCommit).success ||
    checkpoint.data.currentVersion <= checkpoint.data.baseVersion ||
    base.size !== current.size ||
    base.size !== remote.size
  )
    return null
  const history = new Map(diff.data.map(entry => [entry.pathname, entry]))
  if (diff.data.length !== base.size || history.size !== base.size) return null

  /** @type {DocumentChange[]} */
  const outgoing = []
  /** @type {DocumentChange[]} */
  const incoming = []
  const docIds = new Set()
  const localHashes = new Map(
    [...current].map(([path, { sha }]) => [path, sha])
  )
  const resultHashes = new Map(localHashes)
  for (const path of [...base.keys()].sort(gitPathOrder)) {
    const before = base.get(path)
    const after = remote.get(path)
    const local = current.get(path)
    const activity = history.get(path)
    if (!before || !after || !local || !activity || before.mode !== after.mode)
      return null
    const localChanged = local.sha !== before.sha
    const remoteChanged = after.sha !== before.sha
    if (!localChanged && !remoteChanged) continue
    if (
      after.mode !== '100644' ||
      (remoteChanged &&
        (localChanged || activity.operation || activity.editable !== true)) ||
      (localChanged &&
        (activity.operation !== 'edited' || activity.editable === false))
    )
      return null
    const target = targetSchema.safeParse(input.targets.get('/' + path))
    if (!target.success || docIds.has(target.data.docId)) return null
    docIds.add(target.data.docId)
    const resultSha = remoteChanged ? after.sha : local.sha
    const change = {
      path,
      ...target.data,
      baseSha: before.sha,
      localSha: local.sha,
      remoteSha: after.sha,
      resultSha,
    }
    if (remoteChanged) incoming.push(change)
    else outgoing.push(change)
    resultHashes.set(path, resultSha)
  }
  if (
    !incoming.length ||
    !outgoing.length ||
    incoming.length + outgoing.length > maxDocuments
  )
    return null
  try {
    requireDelegatedPaths([...incoming, ...outgoing].map(({ path }) => path))
  } catch (error) {
    if (!(error instanceof PermissionDeniedError)) throw error
    return null
  }

  const baseTreeSha = gitTreeSha(git.base, true)
  const remoteTreeSha = gitTreeSha(git.remote, true)
  if (
    baseTreeSha !== treeHeads.data.base ||
    remoteTreeSha !== treeHeads.data.remote
  )
    return null
  const outgoingHashes = new Map(
    outgoing.map(({ path, resultSha }) => [path, resultSha])
  )
  const resultTreeSha = gitTreeSha(
    git.remote.map(entry => ({
      ...entry,
      sha: outgoingHashes.get(entry.path) ?? entry.sha,
    })),
    false
  )
  const localContentDigest = snapshotContentDigest(localHashes)
  const resultContentDigest = snapshotContentDigest(resultHashes)
  if (!resultTreeSha || !localContentDigest || !resultContentDigest) return null

  let remaining = maxBatchBytes
  for (const { path, localSha } of outgoing) {
    const limit = Math.min(remaining, maxSnapshotBlobBytes)
    const size = await checkedTextSize(
      () => input.readLocalBlob(checkpoint.data.currentVersion, path, limit),
      localSha,
      limit
    )
    if (size == null) return null
    remaining -= size
  }
  const entries = new Map(git.remote.map(entry => [entry.path, entry]))
  for (const { path, remoteSha } of incoming) {
    const entry = entries.get(path)
    if (!entry) return null
    const limit = Math.min(remaining, maxSnapshotBlobBytes)
    const size = await checkedTextSize(
      () => input.readRemoteBlob(entry, limit),
      remoteSha,
      limit
    )
    if (size == null) return null
    remaining -= size
  }
  return {
    format: /** @type {const} */ (1),
    checkpoint: { ...checkpoint.data, remoteCommit: git.remoteCommit },
    baseTreeSha,
    remoteTreeSha,
    resultTreeSha,
    localContentDigest,
    resultContentDigest,
    outgoing,
    incoming,
  }
}

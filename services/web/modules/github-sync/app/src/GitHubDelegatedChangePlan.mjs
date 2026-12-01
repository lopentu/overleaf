// @ts-check
import { z } from 'zod'

import {
  gitBlobSha,
  pullSnapshotSchema,
  validTreePath,
} from './GitHubAppSnapshotReader.mjs'
import { requireDelegatedPaths } from './GitHubExportPlan.mjs'
import { PermissionDeniedError } from './GitSyncErrors.mjs'

const sha = z.string().regex(/^[0-9a-f]{40}$/)
const historyFile = z.object({
  data: z.union([
    z.strictObject({ hash: sha }),
    z.strictObject({ content: z.string() }),
  ]),
})

/** @typedef {{sha: string, mode?: string}} File */
/** @typedef {'added' | 'modified' | 'deleted' | 'mode'} ChangeKind */
/** @typedef {{kind: ChangeKind, after?: File}} Change */
/** @typedef {{added: number, modified: number, deleted: number, mode: number}} ChangeCounts */
/** @typedef {{kind: 'classified', local: ChangeCounts, remote: ChangeCounts, localOnly: number, remoteOnly: number, matching: number, conflicting: number, ancestorCollision: boolean, possibleRename: boolean}} Classified */

/** @param {string} path */
function ancestors(path) {
  const parts = path.split('/')
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'))
}

/** @param {unknown} input @returns {Map<string, File> | null} */
export function historyFiles(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const entries = Object.entries(input)
  if (entries.length > 10_000) return null
  const paths = new Set(entries.map(([path]) => path))
  const files = new Map()
  for (const [path, value] of entries) {
    if (
      !validTreePath(path) ||
      ancestors(path).some(parent => paths.has(parent))
    )
      return null
    const result = historyFile.safeParse(value)
    if (!result.success) return null
    const { data } = result.data
    if ('hash' in data) {
      files.set(path, { sha: data.hash })
    } else {
      const bytes = Buffer.from(data.content)
      if (bytes.toString('utf8') !== data.content) return null
      files.set(path, { sha: gitBlobSha(bytes) })
    }
  }
  return files
}

/** @param {import('./GitHubAppSnapshotReader.mjs').SnapshotTreeEntry[]} entries @returns {Map<string, File> | null} */
function gitFiles(entries) {
  const seen = new Set()
  const directories = new Set()
  /** @type {Map<string, File>} */
  const files = new Map()
  for (const { path, type, mode, sha: hash } of entries) {
    if (seen.has(path) || !validTreePath(path) || !sha.safeParse(hash).success)
      return null
    seen.add(path)
    if (type === 'tree' && mode === '040000') directories.add(path)
    else if (type === 'blob' && ['100644', '100755'].includes(mode))
      files.set(path, { sha: hash, mode })
    else return null // No symlinks, submodules or unknown objects.
  }
  const usedDirectories = new Set()
  for (const path of files.keys()) {
    for (const parent of ancestors(path)) {
      if (!directories.has(parent)) return null
      usedDirectories.add(parent)
    }
  }
  if (usedDirectories.size !== directories.size) return null
  return files
}

/**
 * @param {Map<string, File>} before
 * @param {Map<string, File>} after
 */
function changes(before, after) {
  /** @type {Map<string, Change>} */
  const paths = new Map()
  const counts = { added: 0, modified: 0, deleted: 0, mode: 0 }
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    const previous = before.get(path)
    const next = after.get(path)
    if (!previous) {
      counts.added++
      paths.set(path, { kind: 'added', after: next })
    } else if (!next) {
      counts.deleted++
      paths.set(path, { kind: 'deleted' })
    } else if (previous.mode !== next.mode) {
      counts.mode++
      paths.set(path, { kind: 'mode', after: next })
    } else if (previous.sha !== next.sha) {
      counts.modified++
      paths.set(path, { kind: 'modified', after: next })
    }
  }
  return { paths, counts }
}

/**
 * @param {unknown} git
 * @param {unknown} previousHistory
 * @param {unknown} currentHistory
 */
export function readDelegatedFileCheckpoints(
  git,
  previousHistory,
  currentHistory
) {
  const proof = pullSnapshotSchema.safeParse(git)
  if (!proof.success) return /** @type {const} */ ({ kind: 'unsupported' })
  const base = gitFiles(proof.data.base)
  const remote = gitFiles(proof.data.remote)
  const previous = historyFiles(previousHistory)
  const current = historyFiles(currentHistory)
  if (!base || !remote || !previous || !current)
    return /** @type {const} */ ({ kind: 'unsupported' })
  if (
    base.size !== previous.size ||
    [...base].some(([path, entry]) => previous.get(path)?.sha !== entry.sha)
  )
    return /** @type {const} */ ({ kind: 'base-unproven' })

  return {
    kind: /** @type {const} */ ('verified'),
    git: proof.data,
    base,
    remote,
    previous,
    current,
  }
}

/**
 * Classify immutable file checkpoints only. Matching content is not a write
 * authorization. A create/delete pair may be a rename with modified bytes.
 * @param {unknown} git
 * @param {unknown} previousHistory
 * @param {unknown} currentHistory
 * @returns {Classified | {kind: 'unsupported' | 'base-unproven'}}
 */
export function classifyDelegatedChanges(git, previousHistory, currentHistory) {
  const checkpoints = readDelegatedFileCheckpoints(
    git,
    previousHistory,
    currentHistory
  )
  if (checkpoints.kind !== 'verified') return checkpoints
  const { base, remote, previous, current } = checkpoints
  const localDelta = changes(previous, current)
  const remoteDelta = changes(base, remote)
  if (
    checkpoints.git.baseCommit === checkpoints.git.remoteCommit &&
    remoteDelta.paths.size
  )
    return { kind: 'unsupported' }
  try {
    requireDelegatedPaths([
      ...localDelta.paths.keys(),
      ...remoteDelta.paths.keys(),
    ])
  } catch (error) {
    if (!(error instanceof PermissionDeniedError)) throw error
    return { kind: 'unsupported' }
  }

  let localOnly = 0
  let remoteOnly = 0
  let matching = 0
  let conflicting = 0
  for (const [path, local] of localDelta.paths) {
    const incoming = remoteDelta.paths.get(path)
    if (!incoming) localOnly++
    else if (
      incoming.kind !== 'mode' &&
      local.after?.sha === incoming.after?.sha
    )
      matching++
    else conflicting++
  }
  for (const path of remoteDelta.paths.keys()) {
    if (!localDelta.paths.has(path)) remoteOnly++
  }
  const ancestorCollision =
    [...localDelta.paths.keys()].some(path =>
      ancestors(path).some(parent => remoteDelta.paths.has(parent))
    ) ||
    [...remoteDelta.paths.keys()].some(path =>
      ancestors(path).some(parent => localDelta.paths.has(parent))
    )
  return {
    kind: 'classified',
    local: localDelta.counts,
    remote: remoteDelta.counts,
    localOnly,
    remoteOnly,
    matching,
    conflicting,
    ancestorCollision,
    possibleRename: Boolean(
      (localDelta.counts.added && localDelta.counts.deleted) ||
      (remoteDelta.counts.added && remoteDelta.counts.deleted)
    ),
  }
}

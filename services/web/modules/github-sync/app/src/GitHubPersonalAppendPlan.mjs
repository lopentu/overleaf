// @ts-check
import OError from '@overleaf/o-error'
import {
  gitBlobSha,
  gitTreeSha,
  parseSnapshotTree,
  snapshotContentDigest,
} from './GitHubAppSnapshotReader.mjs'
import { historyFiles } from './GitHubDelegatedChangePlan.mjs'

const emptyFile = Buffer.alloc(0)
const emptyFileSha = gitBlobSha(emptyFile)

/** @param {string} message */
function invalidPlan(message) {
  return new OError(message, { status: 409 })
}

/** @param {Map<string, {sha: string}>} files */
function contentDigest(files) {
  return snapshotContentDigest(
    new Map([...files].map(([path, { sha }]) => [path, sha]))
  )
}

/** @param {unknown} snapshot */
export function personalAppendHistoryDigest(snapshot) {
  const files = historyFiles(snapshot)
  return files ? contentDigest(files) : null
}

/** @param {Iterable<string>} paths */
function parentDirectories(paths) {
  const directories = new Set()
  for (const path of paths) {
    let slash = path.lastIndexOf('/')
    while (slash > 0) {
      directories.add(path.slice(0, slash))
      slash = path.lastIndexOf('/', slash - 1)
    }
  }
  return directories
}

/**
 * Prepare and verify the exact file changes from two durable History snapshots.
 * Keep the digests in the attempt record and the file bytes only in memory.
 * @param {unknown} previous
 * @param {unknown} next
 * @param {(path: string, limit: number) => Promise<Buffer>} readFile
 * @param {{files: number, fileBytes: number, totalFileBytes: number}} limits
 */
export async function planPersonalAppendFiles(
  previous,
  next,
  readFile,
  limits
) {
  const baseFiles = historyFiles(previous)
  const resultFiles = historyFiles(next)
  if (!baseFiles || !resultFiles)
    throw invalidPlan('Personal GitHub append History snapshot is invalid')

  const baseDigest = contentDigest(baseFiles)
  const resultDigest = contentDigest(resultFiles)
  if (!baseDigest || !resultDigest)
    throw invalidPlan('Personal GitHub append History snapshot is invalid')

  const paths = [...new Set([...baseFiles.keys(), ...resultFiles.keys()])]
    .filter(path => baseFiles.get(path)?.sha !== resultFiles.get(path)?.sha)
    .sort()
  if (paths.length > limits.files)
    throw invalidPlan('Personal GitHub append exceeds the file limit')

  /** @type {{path: string, bytes: Buffer}[]} */
  const additions = []
  /** @type {{path: string}[]} */
  const deletions = []
  let remaining = limits.totalFileBytes
  for (const path of paths) {
    const expected = resultFiles.get(path)?.sha
    if (expected === undefined) {
      deletions.push({ path })
      continue
    }
    const limit = Math.min(limits.fileBytes, remaining)
    if (limit === 0 && expected !== emptyFileSha)
      throw invalidPlan('Personal GitHub append exceeds the byte limit')
    const bytes = limit === 0 ? emptyFile : await readFile(path, limit)
    if (!Buffer.isBuffer(bytes) || bytes.length > limit)
      throw invalidPlan('Personal GitHub append exceeds the byte limit')
    if (gitBlobSha(bytes) !== expected)
      throw invalidPlan('Personal GitHub append History bytes changed')
    additions.push({ path, bytes })
    remaining -= bytes.length
  }
  return { baseDigest, resultDigest, additions, deletions }
}

/** @typedef {import('./GitHubAppSnapshotReader.mjs').SnapshotTreeEntry} TreeEntry */

/**
 * Compute the result tree from the verified complete parent and the sealed
 * History plan. Existing unchanged modes contribute to the exact object ID.
 * @param {unknown} reply
 * @param {string} baseTreeOid
 * @param {Awaited<ReturnType<typeof planPersonalAppendFiles>>} plan
 */
export function expectedPersonalAppendTree(reply, baseTreeOid, plan) {
  const base = parseSnapshotTree(reply, baseTreeOid)
  /** @type {Map<string, TreeEntry>} */
  const files = new Map()
  for (const entry of base.values()) {
    if (entry.type === 'tree') continue
    if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode))
      throw invalidPlan(
        'Personal GitHub append base tree has an unsupported entry'
      )
    files.set(entry.path, entry)
  }
  if (
    gitTreeSha([...base.values()], true) !== baseTreeOid ||
    parentDirectories(files.keys()).size !== base.size - files.size ||
    contentDigest(files) !== plan.baseDigest
  )
    throw invalidPlan('Personal GitHub append base tree could not be verified')

  for (const { path } of plan.deletions) {
    if (files.get(path)?.mode !== '100644')
      throw invalidPlan(
        'Personal GitHub append changes an unsupported file mode'
      )
    files.delete(path)
  }
  for (const { path, bytes } of plan.additions) {
    const original = files.get(path)
    if (original && original.mode !== '100644')
      throw invalidPlan(
        'Personal GitHub append changes an unsupported file mode'
      )
    files.set(path, {
      path,
      type: 'blob',
      mode: '100644',
      sha: gitBlobSha(bytes),
    })
  }

  const paths = [...parentDirectories(files.keys())]
  if (
    paths.some(path => files.has(path)) ||
    contentDigest(files) !== plan.resultDigest
  )
    throw invalidPlan(
      'Personal GitHub append result tree could not be verified'
    )
  const directories = paths.map(
    /** @returns {TreeEntry} */ path => ({
      path,
      type: 'tree',
      mode: '040000',
      sha: baseTreeOid,
    })
  )
  const treeOid = gitTreeSha([...files.values(), ...directories], false)
  if (!treeOid)
    throw invalidPlan(
      'Personal GitHub append result tree could not be verified'
    )
  return treeOid
}

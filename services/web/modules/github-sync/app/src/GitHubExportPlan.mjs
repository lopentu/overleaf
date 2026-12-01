// @ts-check
import { normalize } from 'node:path/posix'
import HistoryManager from './HistoryManager.mjs'
import { PermissionDeniedError } from './GitSyncErrors.mjs'

/**
 * Resolve the complete set of outgoing file paths before reading any content.
 * @param {string} projectId
 * @param {number} lastSyncVersion
 * @param {number} currentVersion
 * @returns {Promise<{upsertPaths: string[], deletePaths: string[], readBlob: (path: string) => Promise<string>}>}
 */
export async function planGitExportChanges(
  projectId,
  lastSyncVersion,
  currentVersion
) {
  const readBlob = (/** @type {string} */ path) =>
    HistoryManager.getProjectFileBuffer(projectId, currentVersion, path)
  const diff = await HistoryManager.getProjectFileTreeDiff(
    projectId,
    lastSyncVersion,
    currentVersion
  )
  const changed = new Set()
  for (const item of diff) {
    if (['added', 'edited', 'removed', 'renamed'].includes(item.operation)) {
      changed.add(item.pathname)
      if (item.operation === 'renamed') changed.add(item.newPathname)
    }
  }
  if (changed.size === 0) return { upsertPaths: [], deletePaths: [], readBlob }

  const [base, current] = await Promise.all([
    HistoryManager.getPathsAtVersion(projectId, lastSyncVersion),
    HistoryManager.getPathsAtVersion(projectId, currentVersion),
  ])
  const basePaths = new Set(base.paths)
  const currentPaths = new Set(current.paths)
  return {
    upsertPaths: [...changed].filter(path => currentPaths.has(path)),
    deletePaths: [...changed].filter(
      path => basePaths.has(path) && !currentPaths.has(path)
    ),
    readBlob,
  }
}

/** @param {string[]} paths */
export function requireDelegatedPaths(paths) {
  if (
    paths.some(path =>
      /^\/\.github(?:\/workflows(?:\/|$)|$)/i.test(normalize('/' + path))
    )
  ) {
    throw new PermissionDeniedError(
      'Delegated GitHub sync cannot change workflows',
      { status: 403 }
    )
  }
}

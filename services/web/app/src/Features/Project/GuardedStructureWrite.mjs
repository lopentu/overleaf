// @ts-check
import OError from '@overleaf/o-error'

/** @typedef {Readonly<{structureVersionBefore: number | null}>} StructureVersionEvidence */
/** @typedef {Readonly<{action: 'add', path: string, entityType: 'doc' | 'file', entityId: string, parentFolderId: string, contentHash: string}> & StructureVersionEvidence} AdditionDispatch */
/** @typedef {Readonly<{action: 'delete-file', path: string, entityType: 'file', entityId: string, parentFolderId: string, rev: number | null, contentHash: string}> & StructureVersionEvidence} FileDeletionDispatch */
/** @typedef {Readonly<{action: 'delete-doc', phase: 'admission' | 'publication', path: string, entityType: 'doc', entityId: string, parentFolderId: string, version: number, operationId: string}> & StructureVersionEvidence} DocumentDeletionDispatch */
/** @typedef {Readonly<{action: 'move', sourcePath: string, path: string, entityType: 'doc' | 'file', entityId: string, sourceParentFolderId: string, parentFolderId: string, versionOrRev: number, contentHash: string}> & StructureVersionEvidence} MoveDispatch */
/** @typedef {Readonly<{action: 'add-folder', path: string, entityType: 'folder', entityId: string, parentFolderId: string}> & StructureVersionEvidence} FolderAdditionDispatch */
/** @typedef {Readonly<{action: 'replace-file', path: string, entityType: 'file', entityId: string, replacedId: string, parentFolderId: string, rev: number, oldContentHash: string, newContentHash: string}> & StructureVersionEvidence} FileReplacementDispatch */
/** @typedef {AdditionDispatch | FileDeletionDispatch | DocumentDeletionDispatch | MoveDispatch | FolderAdditionDispatch | FileReplacementDispatch} StructureDispatch */
/** @typedef {{replace: true, path: string, fileId: string, parentFolderId: string, rev: number, oldContentHash: string, newContentHash: string, authorizeStructureWrite: AuthorizeStructureWrite}} GuardedFileReplacement */
/** @typedef {Omit<MoveDispatch, 'action' | 'structureVersionBefore'> & {authorizeStructureWrite: AuthorizeStructureWrite}} GuardedMove */
/** @typedef {(minimumMs: number, dispatch: StructureDispatch) => Promise<void>} AuthorizeStructureWrite */
/** @typedef {{vacant: true, path: string, folderId: string, authorizeStructureWrite: AuthorizeStructureWrite}} GuardedAddition */
/** @typedef {{path: string, fileId: string, rev: number | undefined, contentHash: string, authorizeStructureWrite: AuthorizeStructureWrite}} GuardedFileDeletion */
/** @typedef {{path: string, docId: string, version: number, operationId: string, authorizeStructureWrite: AuthorizeStructureWrite}} GuardedDocumentDeletion */

export const structureWriteBudgetMs = 10_000

export function guardedStructureChanged() {
  return new OError('The guarded structural GitHub target changed', {
    status: 409,
  })
}

// Bind exact majority/locked structure reads to their conditional Mongo
// writes and durable dispatch metadata. Null denotes an absent legacy field;
// it is deliberately not the numeric revision zero.
/** @param {{version?: unknown}} project @returns {number | null} */
export function observedStructureVersion(project) {
  if (!Object.hasOwn(project, 'version')) return null
  const version = project.version
  if (
    typeof version !== 'number' ||
    !Number.isSafeInteger(version) ||
    version < 0 ||
    version >= Number.MAX_SAFE_INTEGER
  )
    throw guardedStructureChanged()
  return version
}

/** @param {unknown} expected */
function record(expected) {
  return expected !== null && typeof expected === 'object'
    ? /** @type {Record<string, unknown>} */ (expected)
    : null
}

/** @param {unknown} value */
function isId(value) {
  return typeof value === 'string' && /^[a-f0-9]{24}$/.test(value)
}

/** @param {Record<string, unknown>} candidate @param {string | undefined} path @param {string | undefined} source */
function validAuthority(candidate, path, source) {
  return (
    source === 'github' &&
    typeof candidate.path === 'string' &&
    candidate.path.startsWith('/') &&
    (path === undefined || candidate.path === path) &&
    typeof candidate.authorizeStructureWrite === 'function'
  )
}

/** @param {unknown} expected @param {string} [path] @param {string} [source] @returns {GuardedAddition | null} */
export function guardedAddition(expected, path, source) {
  const candidate = record(expected)
  if (
    !candidate ||
    !('vacant' in candidate || 'authorizeStructureWrite' in candidate)
  )
    return null
  if (
    candidate.vacant !== true ||
    'docId' in candidate ||
    'fileId' in candidate ||
    !isId(candidate.folderId) ||
    !validAuthority(candidate, path, source)
  )
    throw guardedStructureChanged()
  return /** @type {GuardedAddition} */ (candidate)
}

/** @param {unknown} expected @param {string} source @returns {GuardedAddition | null} */
export function guardedFolderAddition(expected, source) {
  if (expected === undefined) return null
  const candidate = guardedAddition(expected, undefined, source)
  if (!candidate) throw guardedStructureChanged()
  return candidate
}

/** @param {unknown} expected @param {string} [path] @param {string} [source] @returns {GuardedFileDeletion | null} */
export function guardedFileDeletion(expected, path, source) {
  const candidate = record(expected)
  if (
    !candidate ||
    !('vacant' in candidate || 'authorizeStructureWrite' in candidate)
  )
    return null
  if (
    'vacant' in candidate ||
    'docId' in candidate ||
    !isId(candidate.fileId) ||
    typeof candidate.contentHash !== 'string' ||
    !/^[a-f0-9]{40}$/.test(candidate.contentHash) ||
    !Object.hasOwn(candidate, 'rev') ||
    !(
      candidate.rev === undefined ||
      (typeof candidate.rev === 'number' &&
        Number.isSafeInteger(candidate.rev) &&
        candidate.rev >= 0)
    ) ||
    !validAuthority(candidate, path, source)
  )
    throw guardedStructureChanged()
  return /** @type {GuardedFileDeletion} */ (candidate)
}

/** @param {unknown} expected @param {string} path @param {string} source @returns {GuardedDocumentDeletion | GuardedFileDeletion | null} */
export function guardedDeletion(expected, path, source) {
  const candidate = record(expected)
  if (
    !candidate ||
    !('authorizeStructureWrite' in candidate) ||
    !('docId' in candidate)
  ) {
    return guardedFileDeletion(expected, path, source)
  }
  if (
    'vacant' in candidate ||
    'fileId' in candidate ||
    !isId(candidate.docId) ||
    typeof candidate.version !== 'number' ||
    !Number.isSafeInteger(candidate.version) ||
    candidate.version < 0 ||
    typeof candidate.operationId !== 'string' ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(
      candidate.operationId
    ) ||
    !validAuthority(candidate, path, source)
  )
    throw guardedStructureChanged()
  return /** @type {GuardedDocumentDeletion} */ (candidate)
}

/** @param {unknown} expected @param {string} source @returns {GuardedMove | null} */
export function guardedMove(expected, source) {
  if (expected === undefined) return null
  const candidate = record(expected)
  if (
    !candidate ||
    !validAuthority(candidate, undefined, source) ||
    typeof candidate.sourcePath !== 'string' ||
    !candidate.sourcePath.startsWith('/') ||
    candidate.sourcePath === candidate.path ||
    (candidate.entityType !== 'doc' && candidate.entityType !== 'file') ||
    !isId(candidate.entityId) ||
    !isId(candidate.sourceParentFolderId) ||
    !isId(candidate.parentFolderId) ||
    typeof candidate.versionOrRev !== 'number' ||
    !Number.isSafeInteger(candidate.versionOrRev) ||
    candidate.versionOrRev < 0 ||
    typeof candidate.contentHash !== 'string' ||
    !/^[a-f0-9]{40}$/.test(candidate.contentHash)
  )
    throw guardedStructureChanged()
  return /** @type {GuardedMove} */ (candidate)
}

/** @param {unknown} expected @param {string | undefined} path @param {string} source @returns {GuardedFileReplacement | null} */
export function guardedFileReplacement(expected, path, source) {
  const candidate = record(expected)
  if (
    !candidate ||
    !(
      'replace' in candidate ||
      'oldContentHash' in candidate ||
      'newContentHash' in candidate
    )
  )
    return null
  if (
    candidate.replace !== true ||
    'vacant' in candidate ||
    'docId' in candidate ||
    !isId(candidate.fileId) ||
    !isId(candidate.parentFolderId) ||
    typeof candidate.rev !== 'number' ||
    !Number.isSafeInteger(candidate.rev) ||
    candidate.rev < 0 ||
    candidate.rev >= Number.MAX_SAFE_INTEGER ||
    typeof candidate.oldContentHash !== 'string' ||
    !/^[a-f0-9]{40}$/.test(candidate.oldContentHash) ||
    typeof candidate.newContentHash !== 'string' ||
    !/^[a-f0-9]{40}$/.test(candidate.newContentHash) ||
    candidate.oldContentHash === candidate.newContentHash ||
    !validAuthority(candidate, path, source)
  )
    throw guardedStructureChanged()
  return /** @type {GuardedFileReplacement} */ (candidate)
}

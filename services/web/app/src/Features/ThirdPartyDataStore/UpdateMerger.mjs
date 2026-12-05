import { callbackify } from 'node:util'
import path from 'node:path'
import _ from 'lodash'
import fsPromises from 'node:fs/promises'
import fs from 'node:fs'
import logger from '@overleaf/logger'
import OError from '@overleaf/o-error'
import { blobHashFromString } from 'overleaf-editor-core/lib/blob_utils.js'
import EditorController from '../Editor/EditorController.mjs'
import FileTypeManager from '../Uploads/FileTypeManager.mjs'
import ProjectEntityHandler from '../Project/ProjectEntityHandler.mjs'
import {
  guardedAddition,
  guardedFolderAddition,
  guardedFileReplacement,
  guardedDeletion,
  guardedMove,
  guardedStructureChanged,
} from '../Project/GuardedStructureWrite.mjs'
import crypto from 'node:crypto'
import Settings from '@overleaf/settings'
import { pipeline } from 'node:stream/promises'

async function mergeUpdate(userId, projectId, path, updateRequest, source) {
  const fsPath = await writeUpdateToDisk(projectId, updateRequest)

  try {
    // note: important to await here so file reading finishes before cleaning up below
    return await _mergeUpdate(userId, projectId, path, fsPath, source)
  } finally {
    // note: not awaited or thrown
    fsPromises.unlink(fsPath).catch(err => {
      logger.err({ err, projectId, fsPath }, 'error deleting file')
    })
  }
}

async function writeUpdateToDisk(projectId, updateStream) {
  const fsPath = `${
    Settings.path.dumpFolder
  }/${projectId}_${crypto.randomUUID()}_update-merger`
  const writeStream = fs.createWriteStream(fsPath)
  try {
    await pipeline(updateStream, writeStream)
  } catch (err) {
    try {
      await fsPromises.unlink(fsPath)
    } catch (err) {
      logger.error({ err, projectId, fsPath }, 'error deleting file')
    }
    throw err
  }
  return fsPath
}

async function _findExistingFileType(projectId, path) {
  const { docs, files } =
    await ProjectEntityHandler.promises.getAllEntities(projectId)
  if (_.some(docs, d => d.path === path)) {
    return 'doc'
  }
  if (_.some(files, f => f.path === path)) {
    return 'file'
  }
  return null
}

async function _determineFileType(path, fsPath, existingFileType) {
  // determine whether the update should create a doc or binary file
  const { binary, encoding } = await FileTypeManager.promises.getType(
    path,
    fsPath,
    existingFileType
  )

  // If we receive a non-utf8 encoding, we won't be able to keep things in
  // sync, so we'll treat non-utf8 files as binary
  const isBinary = binary || encoding !== 'utf-8'

  // Existing | Update    | Resulting file type
  // ---------|-----------|--------------------
  // file     | isBinary  | file
  // file     | !isBinary | file
  // doc      | isBinary  | file
  // doc      | !isBinary | doc
  // null     | isBinary  | file
  // null     | !isBinary | doc

  // if a binary file already exists, always keep it as a binary file
  // even if the update looks like a text file
  if (existingFileType === 'file') {
    return 'file'
  } else {
    return isBinary ? 'file' : 'doc'
  }
}

/** @typedef {import('../DocumentUpdater/DocumentUpdaterHandler.mjs').AuthorizeDocumentWrite} AuthorizeDocumentWrite */
/** @typedef {{docId: string, version: number, authorizeWrite?: AuthorizeDocumentWrite, expectedContentHash?: string}} ExpectedDocument */
/** @typedef {ExpectedDocument & {operationId: string, sourceCommit: string, blobHash: string}} ExpectedDocumentReplacement */
/** @typedef {{fileId: string, rev: number | undefined}} ExpectedFile */
/** @typedef {import('../Project/GuardedStructureWrite.mjs').GuardedAddition} GuardedAddition */
/** @typedef {import('../Project/GuardedStructureWrite.mjs').GuardedFileDeletion} GuardedFileDeletion */
/** @typedef {import('../Project/GuardedStructureWrite.mjs').GuardedDocumentDeletion} GuardedDocumentDeletion */
/** @typedef {ExpectedDocument | ExpectedDocumentReplacement | ExpectedFile | null} ExpectedEntity */
/** @typedef {import('../Project/GuardedStructureWrite.mjs').GuardedFileReplacement} GuardedFileReplacement */
/** @typedef {ExpectedEntity | GuardedAddition | GuardedFileReplacement} ExpectedUpdate */
/** @typedef {(ExpectedDocument & {operationId?: string}) | ExpectedFile | GuardedFileDeletion | GuardedDocumentDeletion} ExpectedDeletion */

/**
 * @param {ExpectedDocument | ExpectedDocumentReplacement} target
 * @returns {target is ExpectedDocumentReplacement}
 */
function hasGuardedBinaryReplacement(target) {
  const guard = Settings.documentupdater
  return (
    guard?.enableRetirementBinaryConversion === true &&
    guard.enableRetirementQueue === true &&
    guard.enableRetirementWriterSeal === true &&
    'operationId' in target &&
    typeof target.operationId === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      target.operationId
    ) &&
    typeof target.sourceCommit === 'string' &&
    /^[0-9a-f]{40}$/.test(target.sourceCommit) &&
    typeof target.blobHash === 'string' &&
    /^[0-9a-f]{40}$/.test(target.blobHash)
  )
}

/**
 * @param {string} userId
 * @param {string} projectId
 * @param {string} path
 * @param {string} fsPath
 * @param {string} source
 * @param {ExpectedUpdate} [expectedEntity] null requires an unused path
 */
async function _mergeUpdate(
  userId,
  projectId,
  path,
  fsPath,
  source,
  expectedEntity
) {
  const binaryReplacement = guardedFileReplacement(expectedEntity, path, source)
  const vacancy = binaryReplacement
    ? null
    : guardedAddition(expectedEntity, path, source)
  const expectedDocument = expectedEntity && 'docId' in expectedEntity
  let existingFileType
  if (expectedEntity === undefined) {
    existingFileType = await _findExistingFileType(projectId, path)
  } else if (expectedEntity === null || vacancy) {
    existingFileType = null
  } else {
    existingFileType = expectedDocument ? 'doc' : 'file'
  }
  const fileType = await _determineFileType(path, fsPath, existingFileType)
  const authorizeWrite = expectedDocument
    ? expectedEntity.authorizeWrite
    : undefined
  const expectedContentHash = expectedDocument
    ? expectedEntity.expectedContentHash
    : undefined
  if (
    expectedContentHash !== undefined &&
    (source !== 'github' ||
      typeof authorizeWrite !== 'function' ||
      fileType !== 'doc')
  ) {
    throw new OError('Guarded GitHub editable canonical content changed', {
      status: 409,
    })
  }
  if (authorizeWrite !== undefined && fileType !== 'doc') {
    throw new OError(
      'Authorized GitHub updates require existing editable documents',
      {
        status: 409,
      }
    )
  }

  if (fileType === 'file') {
    const replacement =
      expectedDocument &&
      source === 'github' &&
      hasGuardedBinaryReplacement(expectedEntity)
        ? expectedEntity
        : null
    if (expectedDocument && !replacement) {
      throw new OError(
        'GitHub sync cannot replace a guarded editable document with a binary file.',
        {
          status: 409,
        }
      )
    }
    const { file, folder } = await _processFile(
      projectId,
      fsPath,
      path,
      source,
      userId,
      expectedEntity
    )
    if (
      binaryReplacement &&
      (file.hash !== binaryReplacement.newContentHash ||
        file.rev !== binaryReplacement.rev + 1 ||
        String(file._id) === binaryReplacement.fileId ||
        String(folder._id) !== binaryReplacement.parentFolderId)
    )
      throw guardedStructureChanged()
    if (replacement && file.hash !== replacement.blobHash) {
      throw new OError(
        'The binary replacement did not match the GitHub blob.',
        {
          status: 409,
        }
      )
    }
    return {
      projectId,
      entityType: 'file',
      entityId: file._id,
      rev: file.rev,
      folderId: folder._id,
      ...(replacement || vacancy || binaryReplacement
        ? { contentHash: file.hash }
        : {}),
    }
  } else if (fileType === 'doc') {
    const { doc, folder, contentHash } = await _processDoc(
      projectId,
      userId,
      fsPath,
      path,
      source,
      expectedDocument
        ? {
            docId: expectedEntity.docId,
            version: expectedEntity.version,
            ...(authorizeWrite === undefined ? {} : { authorizeWrite }),
            ...(expectedContentHash === undefined
              ? {}
              : { expectedContentHash }),
          }
        : expectedEntity
    )
    return {
      projectId,
      entityType: 'doc',
      entityId: doc._id,
      rev: doc.rev,
      folderId: folder._id,
      ...(contentHash === undefined ? {} : { contentHash }),
    }
  } else {
    throw new Error('unrecognized file')
  }
}

/**
 * @param {string} userId
 * @param {string} projectId
 * @param {string} path
 * @param {string} source
 * @param {ExpectedDeletion} [expectedEntity]
 */
async function deleteUpdate(userId, projectId, path, source, expectedEntity) {
  guardedDeletion(expectedEntity, path, source)
  try {
    return await EditorController.promises.deleteEntityWithPath(
      projectId,
      path,
      source,
      userId,
      ...(expectedEntity !== undefined ? [expectedEntity] : [])
    )
  } catch (err) {
    if (expectedEntity !== undefined) throw err
    logger.warn(
      { err, userId, projectId, path, source },
      'failed to delete entity'
    )
  }
}

async function _processDoc(
  projectId,
  userId,
  fsPath,
  path,
  source,
  expectedDocument
) {
  const docLines = await _readFileIntoTextArray(fsPath)
  const contentHash =
    expectedDocument === undefined
      ? undefined
      : blobHashFromString(docLines.join('\n'))
  let conditional = expectedDocument
  if (expectedDocument && 'expectedContentHash' in expectedDocument) {
    const { expectedContentHash, ...documentGuard } = expectedDocument
    if (
      source !== 'github' ||
      typeof documentGuard.authorizeWrite !== 'function' ||
      expectedContentHash !== contentHash
    ) {
      throw new OError('Guarded GitHub editable canonical content changed', {
        status: 409,
      })
    }
    conditional = documentGuard
  }
  logger.debug({ docLines }, 'processing doc update from tpds')
  const result = await EditorController.promises.upsertDocWithPath(
    projectId,
    path,
    docLines,
    source,
    userId,
    ...(conditional !== undefined ? [conditional] : [])
  )
  if (expectedDocument === undefined) return result
  return { ...result, contentHash }
}

async function _processFile(
  projectId,
  fsPath,
  path,
  source,
  userId,
  expectedFile
) {
  const { file, folder } = await EditorController.promises.upsertFileWithPath(
    projectId,
    path,
    fsPath,
    null,
    source,
    userId,
    ...(expectedFile !== undefined ? [expectedFile] : [])
  )
  return { file, folder }
}

async function _readFileIntoTextArray(path) {
  let content = await fsPromises.readFile(path, 'utf8')
  if (content == null) {
    content = ''
  }
  const lines = content.split(/\r\n|\n|\r/)
  return lines
}

async function createFolder(projectId, path, userId) {
  const { lastFolder: folder } = await EditorController.promises.mkdirp(
    projectId,
    path,
    userId
  )
  return folder
}

// Explicit single folder creation. Git does not track empty directories;
// the structural journal must claim each parent separately, never recurse.
/** @param {string} userId @param {string} projectId @param {string} source @param {import('../Project/GuardedStructureWrite.mjs').GuardedAddition} expected */
async function createGuardedFolder(userId, projectId, source, expected) {
  const guard = guardedFolderAddition(expected, source)
  if (!guard) throw guardedStructureChanged()
  return EditorController.promises.addFolder(
    projectId,
    guard.folderId,
    path.basename(guard.path),
    source,
    userId,
    guard
  )
}

// This entry point is server-internal and requires a guarded existing leaf.
// Keep the ordinary editor notification and project history path.
/** @param {string} userId @param {string} projectId @param {string} source @param {import('../Project/GuardedStructureWrite.mjs').GuardedMove} expected */
async function moveUpdate(userId, projectId, source, expected) {
  const guard = guardedMove(expected, source)
  if (!guard) throw guardedStructureChanged()
  if (guard.sourceParentFolderId === guard.parentFolderId) {
    return EditorController.promises.renameEntity(
      projectId,
      guard.entityId,
      guard.entityType,
      path.basename(guard.path),
      userId,
      source,
      guard
    )
  }
  return EditorController.promises.moveEntity(
    projectId,
    guard.entityId,
    guard.parentFolderId,
    guard.entityType,
    userId,
    source,
    guard
  )
}

export default {
  mergeUpdate: callbackify(mergeUpdate),
  _mergeUpdate: callbackify(_mergeUpdate),
  deleteUpdate: callbackify(deleteUpdate),
  createFolder: callbackify(createFolder),
  promises: {
    mergeUpdate,
    _mergeUpdate, // applies a previously staged update
    writeUpdateToDisk,
    deleteUpdate,
    moveUpdate,
    createFolder,
    createGuardedFolder,
  },
}

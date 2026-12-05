// @ts-check
import { v5 as uuidv5 } from 'uuid'

/**
 * @param {{projectId: string, repoFullName: string, commit: string}} source
 * @param {'retirement' | 'replacement'} action
 * @param {string} path
 * @param {{docId: string, version: number}} target
 * @param {string} [blobHash]
 */
export function gitHubDocumentOperationId(
  source,
  action,
  path,
  target,
  blobHash
) {
  return uuidv5(
    JSON.stringify([
      `overleaf/github/document-${action}/v1`,
      source.projectId,
      source.repoFullName,
      source.commit,
      path,
      target.docId,
      target.version,
      ...(blobHash === undefined ? [] : [blobHash]),
    ]),
    uuidv5.URL
  )
}

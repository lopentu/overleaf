// @ts-check
import { createHash } from 'node:crypto'
import { z } from 'zod'

import {
  captureImportTargets,
  getEntryHash,
  validateFileName,
} from './GitMerge.mjs'
import { snapshotContentDigest as pullSnapshotDigest } from './GitHubAppSnapshotReader.mjs'

export { pullSnapshotDigest }

const objectId = z.string().regex(/^[0-9a-f]{24}$/)
const gitHash = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
const digest = z.string().regex(/^[0-9a-f]{64}$/)
const version = z.number().int().nonnegative()
export const maxPullDocuments = 8
const expectedDocument = z.strictObject({
  path: z
    .string()
    .min(1)
    .max(1024)
    .refine(path => !validateFileName(path)),
  docId: objectId,
})
export const pullRecoveryEvidence = z.strictObject({
  linkId: objectId,
  repoId: z.number().int().positive(),
  repoFullName: z.string().min(1).max(140),
  defaultBranchName: z.string().min(1).max(1024),
  installationId: z.number().int().positive().optional(),
  baseCommit: gitHash,
  baseVersion: version,
  snapshotDigest: digest,
  documents: z
    .array(expectedDocument)
    .max(maxPullDocuments)
    .refine(docs => new Set(docs.map(doc => doc.path)).size === docs.length),
})
export const verifiedPullEvidence = z.strictObject({
  version,
  documentVersionsDigest: digest,
})

/** @typedef {z.infer<typeof pullRecoveryEvidence>} PullRecoveryEvidence */
/** @typedef {z.infer<typeof verifiedPullEvidence>} VerifiedPullEvidence */

/** @param {string} purpose @param {Array<[string, unknown]>} entries */
function digestEntries(purpose, entries) {
  const sorted = entries.sort(([a], [b]) => (a > b ? 1 : a < b ? -1 : 0))
  return createHash('sha256')
    .update(JSON.stringify([purpose, sorted]))
    .digest('hex')
}

/** @param {Record<string, unknown>} files */
export function livePullSnapshotDigest(files) {
  return pullSnapshotDigest(
    new Map(
      Object.entries(files).map(([path, file]) => [path, getEntryHash(file)])
    )
  )
}

/** @param {string} projectId @param {PullRecoveryEvidence['documents']} documents */
export async function capturePullVersions(projectId, documents) {
  const current = await captureImportTargets(
    projectId,
    documents.map(doc => doc.path)
  )
  /** @type {Array<[string, {docId: string, version: number}]>} */
  const versions = []
  for (const { path, docId } of documents) {
    const target = current.get('/' + path)
    if (
      !target ||
      !('docId' in target) ||
      target.docId !== docId ||
      !version.safeParse(target.version).success
    )
      return null
    versions.push([path, { docId, version: target.version }])
  }
  return digestEntries('github-pull-document-versions-v1', versions)
}

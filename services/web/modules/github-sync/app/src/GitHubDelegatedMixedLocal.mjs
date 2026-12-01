// @ts-check
import OError from '@overleaf/o-error'

import ProjectEntityUpdateHandler from '../../../../app/src/Features/Project/ProjectEntityUpdateHandler.mjs'
import DocumentUpdaterHandler from '../../../../app/src/Features/DocumentUpdater/DocumentUpdaterHandler.mjs'
import FileTypeManager from '../../../../app/src/Features/Uploads/FileTypeManager.mjs'
import { captureImportTargets } from './GitMerge.mjs'
import {
  gitBlobSha,
  maxSnapshotBlobBytes,
  snapshotContentDigest,
} from './GitHubAppSnapshotReader.mjs'
import { historyFiles } from './GitHubDelegatedChangePlan.mjs'
import {
  authorizeMixedDocumentDispatch,
  claimMixedDocumentDispatch,
  confirmMixedDocumentDispatch,
  matchesMixedJournal,
  matchesMixedPublication,
  readMixedDocumentProgress,
} from './GitHubDelegatedMixedJournal.mjs'
import HistoryManager from './HistoryManager.mjs'

/** @typedef {{observe: () => Promise<{head: string, treeSha: string}>, readBlob: (path: string, sha: string, maxBytes: number) => Promise<Buffer>}} PinnedRemoteSource */
/** @typedef {Parameters<typeof readMixedDocumentProgress>[2]} EditorAuthority */

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** @param {unknown} files */
function snapshotHashes(files) {
  const parsed = historyFiles(files)
  return parsed && new Map([...parsed].map(([path, file]) => [path, file.sha]))
}

/** @param {Buffer} bytes @param {string} expected */
function exactLines(bytes, expected) {
  if (
    !Buffer.isBuffer(bytes) ||
    bytes.length > maxSnapshotBlobBytes ||
    gitBlobSha(bytes) !== expected
  )
    return null
  const text = decoder.decode(bytes)
  if (
    text.includes('\r') ||
    text.startsWith('\uFEFF') ||
    !FileTypeManager.isEditable(text)
  )
    return null
  return text.split('\n')
}

/**
 * Private local stage for an already-admitted, sealed disjoint plan. The
 * source adapter must perform bounded read-only observations of that exact
 * installation/ref and return immutable Git blobs from its planned tree.
 * Never sends a Git write, clears a ticket, or retries an updater request.
 * @param {unknown} stored @param {unknown} gitProof @param {PinnedRemoteSource} source @param {EditorAuthority} leases
 */
export async function applyMixedLocalDocuments(
  stored,
  gitProof,
  source,
  leases
) {
  const unresolved = /** @type {const} */ ({ outcome: 'unresolved' })
  try {
    const progress = await readMixedDocumentProgress(stored, gitProof, leases)
    if (!progress) return unresolved
    const { intent, slots } = progress
    const { plan, editorId } = intent
    const { projectId, currentVersion, remoteCommit } = plan.checkpoint
    const expected = [...plan.incoming, ...plan.outgoing]
    const sourceStillPinned = async () => {
      const head = await source.observe()
      return head.head === remoteCommit && head.treeSha === plan.remoteTreeSha
    }
    if (!(await sourceStillPinned())) return unresolved
    const hashes = snapshotHashes(
      await HistoryManager.getCheckpointSnapshot(projectId, currentVersion)
    )
    if (
      !hashes ||
      snapshotContentDigest(hashes) !== plan.localContentDigest ||
      expected.some(doc => hashes.get(doc.path) !== doc.localSha)
    )
      return unresolved
    const digests = [plan.localContentDigest]
    for (const change of plan.incoming) {
      hashes.set(change.path, change.resultSha)
      const digest = snapshotContentDigest(hashes)
      if (!digest) return unresolved
      digests.push(digest)
    }
    if (digests.at(-1) !== plan.resultContentDigest) return unresolved

    /** @param {number} prefix */
    const observe = prefix =>
      observeLocalCheckpoint(plan, prefix, digests[prefix], () =>
        matchesMixedJournal(stored, gitProof, leases, 30_250)
      )

    let prefix = 0
    for (const [i, slot] of slots.entries()) {
      if (!slot?.verified) break
      if (slot.verified.historyDigest !== digests[i + 1]) return unresolved
      prefix++
    }
    const pending = !!slots[prefix]
    let checkpoint =
      pending || prefix === plan.incoming.length
        ? await observe(prefix + Number(pending))
        : null
    if ((pending || prefix === plan.incoming.length) && !checkpoint)
      return unresolved
    for (let i = prefix; i < plan.incoming.length; i++) {
      const change = plan.incoming[i]
      const { path, docId, version, localSha, resultSha } = change
      const existing = slots[i]
      let ticketId = existing?.ticketId
      if (!ticketId) {
        if (!(await sourceStillPinned())) return unresolved
        const lines = exactLines(
          await source.readBlob(path, resultSha, maxSnapshotBlobBytes),
          resultSha
        )
        if (!lines || !(await observe(i))) return unresolved
        const ticket = await claimMixedDocumentDispatch(
          stored,
          gitProof,
          { path, docId, version, blobSha: localSha },
          leases
        )
        if (!ticket) return unresolved
        ticketId = ticket.ticketId
        await ProjectEntityUpdateHandler.promises.upsertDocWithPath(
          projectId,
          '/' + path,
          lines,
          'github',
          editorId,
          {
            docId,
            version,
            authorizeWrite: async (/** @type {number} */ timeoutMs) => {
              if (!(await sourceStillPinned()))
                throw new OError('Mixed GitHub source changed', { status: 409 })
              await authorizeMixedDocumentDispatch(
                stored,
                gitProof,
                path,
                ticket.ticketId,
                leases,
                timeoutMs
              )
            },
          }
        )
        checkpoint = await observe(i + 1)
        if (!checkpoint) return unresolved
      }
      if (
        !checkpoint ||
        !(await confirmMixedDocumentDispatch(
          stored,
          gitProof,
          {
            ticketId,
            path,
            docId,
            version: version + 1,
            blobSha: resultSha,
            historyVersion: checkpoint.historyVersion,
            historyDigest: checkpoint.historyDigest,
          },
          leases
        ))
      )
        return unresolved
    }
    if (!checkpoint || !(await sourceStillPinned())) return unresolved
    return /** @type {const} */ ({ outcome: 'local-verified', ...checkpoint })
  } catch {
    // After a claim, even a lost updater reply leaves it recoverable only by
    // observing the exact next checkpoint. Preserve the rest of the journal.
    return unresolved
  }
}

/** @typedef {NonNullable<Awaited<ReturnType<typeof readMixedDocumentProgress>>>['intent']['plan']} MixedPlan */
/** @param {MixedPlan} plan @param {number} prefix @param {string} expectedDigest @param {() => Promise<boolean>} stillHeld */
async function observeLocalCheckpoint(plan, prefix, expectedDigest, stillHeld) {
  if (!(await stillHeld())) return null
  const { projectId, currentVersion } = plan.checkpoint
  await DocumentUpdaterHandler.promises.flushProjectToMongo(projectId)
  const version = currentVersion + prefix
  const expected = [...plan.incoming, ...plan.outgoing]
  const paths = expected.map(doc => doc.path)
  if ((await HistoryManager.latestVersion(projectId)) !== version) return null
  const files = snapshotHashes(
    await HistoryManager.getCheckpointSnapshot(projectId, version)
  )
  if (!files || snapshotContentDigest(files) !== expectedDigest) return null
  const targets = await captureImportTargets(projectId, paths, {
    includeContentHash: true,
  })
  const documents = expected.map((doc, i) => ({
    path: doc.path,
    docId: doc.docId,
    version: doc.version + Number(i < prefix),
  }))
  if (
    documents.some((doc, i) => {
      const live = targets.get('/' + doc.path)
      return (
        !live ||
        !('docId' in live) ||
        live.docId !== doc.docId ||
        live.version !== doc.version ||
        live.contentHash !==
          (i < prefix ? expected[i].resultSha : expected[i].localSha)
      )
    }) ||
    (await HistoryManager.latestVersion(projectId)) !== version
  )
    return null
  return {
    historyVersion: version,
    historyDigest: expectedDigest,
    documents,
  }
}

/**
 * Read the exact complete local result before and after publication. The
 * latter also proves the bound publication claim is still pending.
 * @param {unknown} stored @param {unknown} gitProof @param {MixedPlan} plan
 * @param {EditorAuthority} leases @param {string} [publicationId]
 */
export function observeMixedLocalCheckpoint(
  stored,
  gitProof,
  plan,
  leases,
  publicationId
) {
  return observeLocalCheckpoint(
    plan,
    plan.incoming.length,
    plan.resultContentDigest,
    () =>
      publicationId === undefined
        ? matchesMixedJournal(stored, gitProof, leases, 30_250)
        : matchesMixedPublication(
            stored,
            gitProof,
            publicationId,
            leases,
            30_250
          )
  )
}

/** Read the complete local outcome for the owner recovery workflow.
 * @param {MixedPlan} plan @param {() => Promise<boolean>} stillHeld
 */
export function observeMixedRecoveryCheckpoint(plan, stillHeld) {
  return observeLocalCheckpoint(
    plan,
    plan.incoming.length,
    plan.resultContentDigest,
    stillHeld
  )
}

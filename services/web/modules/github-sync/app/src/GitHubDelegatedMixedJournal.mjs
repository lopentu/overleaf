// @ts-check
import { createHash, randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import OError from '@overleaf/o-error'
import { z } from 'zod'

import Mongo from '../../../../app/src/Features/Helpers/Mongo.mjs'
import {
  GitHubSyncProjectStates,
  GitHubSyncRefUpdateLedgers,
} from '../models/githubSyncProjectStates.mjs'
import { validTreePath } from './GitHubAppSnapshotReader.mjs'
import { requireDelegatedPaths } from './GitHubExportPlan.mjs'
import { refLedgerKey } from './SyncStateManager.mjs'

const { normalizeQuery } = Mongo
const timeout = 3_000
const budget = 7_250
const documentWriteBudget = 30_250 // DocumentUpdaterHandler request timeout and dispatch margin.
const maxDocuments = 8
const version = z.number().int().nonnegative()
const objectId = z.string().regex(/^[a-f0-9]{24}$/)
const sha = z.string().regex(/^[a-f0-9]{40}$/)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const document = z.strictObject({
  path: z.string().min(1).max(1024).refine(validTreePath),
  docId: objectId,
  version,
})
const liveDocument = document.extend({ blobSha: sha })
const documentProof = liveDocument.extend({
  ticketId: z.uuid(),
  historyVersion: version,
  historyDigest: digest,
})
const documentDispatch = z.strictObject({
  ticketId: z.uuid(),
  claimedAt: z.date(),
  verified: documentProof.optional(),
})
const change = document.extend({
  baseSha: sha,
  localSha: sha,
  remoteSha: sha,
  resultSha: sha,
})
const planSchema = z.strictObject({
  format: z.literal(1),
  checkpoint: z.strictObject({
    projectId: objectId,
    baseCommit: sha,
    remoteCommit: sha,
    baseVersion: version,
    currentVersion: version,
  }),
  baseTreeSha: sha,
  remoteTreeSha: sha,
  resultTreeSha: sha,
  localContentDigest: digest,
  resultContentDigest: digest,
  incoming: z.array(change).min(1).max(maxDocuments),
  outgoing: z.array(change).min(1).max(maxDocuments),
})
const scopeSchema = z.strictObject({
  repoId: z.number().int().positive(),
  repoFullName: z.string().min(1).max(140),
  defaultBranchName: z.string().min(1).max(1000),
  installationId: z.number().int().positive(),
  revision: z.uuid(),
})
const intentSchema = z.strictObject({
  attemptId: z.uuid(),
  message: z.string().min(1).max(16_384),
  plan: planSchema,
  grant: z.strictObject({
    ownerId: objectId,
    ownershipRevision: z.uuid().nullable(),
    connectionGeneration: z.uuid(),
  }),
  scope: scopeSchema,
  linkId: objectId,
  editorId: objectId,
})
const preparedSchema = z.strictObject({
  commit: sha,
  parentCommit: sha,
  treeSha: sha,
})
const verifiedSchema = z.strictObject({
  remoteHead: sha,
  remoteTreeSha: sha,
  historyVersion: version,
  historyDigest: digest,
  documents: z.array(document).max(maxDocuments),
})
const writeOptions = /** @type {const} */ ({
  writeConcern: { w: 'majority' },
  maxTimeMS: timeout,
  runValidators: true,
})

/** @typedef {z.infer<typeof intentSchema>} Intent */
/** @typedef {import('./GitHubProjectDelegation.mjs').AuthorizedInstallation} Scope */
/** @typedef {import('./GitHubProjectDelegation.mjs').BoundMutationAuthority} EditorAuthority */
/** @typedef {NonNullable<Awaited<ReturnType<typeof import('./SyncStateManager.mjs').default.getProjectState>>>} CurrentLink */
/** @typedef {import('./GitHubProjectDelegation.mjs').OwnedLease} OwnedLease */
/** @typedef {{link: CurrentLink, ownershipRevision: string | null, connectionGeneration: string | null}} OwnerRecoveryState */
/** @typedef {Readonly<{binding: Readonly<{projectId: string, ownerId: string, linkId: string, expectedRevision: string}>, project: OwnedLease, owner: OwnedLease, reauthorize: () => Promise<OwnerRecoveryState>}>} OwnerAuthority */

/** @param {unknown} input */
function readIntent(input) {
  const parsed = intentSchema.safeParse(input)
  if (parsed.success) {
    const intent = parsed.data
    const {
      checkpoint,
      incoming,
      outgoing,
      baseTreeSha,
      remoteTreeSha,
      resultTreeSha,
      localContentDigest,
      resultContentDigest,
    } = intent.plan
    const changes = [...incoming, ...outgoing]
    const paths = new Set(changes.map(doc => doc.path))
    const docIds = new Set(changes.map(doc => doc.docId))
    if (
      paths.size === changes.length &&
      docIds.size === paths.size &&
      paths.size <= maxDocuments &&
      checkpoint.baseCommit !== checkpoint.remoteCommit &&
      checkpoint.baseVersion < checkpoint.currentVersion &&
      new Set([baseTreeSha, remoteTreeSha, resultTreeSha]).size === 3 &&
      localContentDigest !== resultContentDigest &&
      incoming.every(
        doc =>
          doc.localSha === doc.baseSha &&
          doc.remoteSha !== doc.baseSha &&
          doc.resultSha === doc.remoteSha
      ) &&
      outgoing.every(
        doc =>
          doc.remoteSha === doc.baseSha &&
          doc.localSha !== doc.baseSha &&
          doc.resultSha === doc.localSha
      ) &&
      ![...paths].some(path =>
        [...paths].some(other => other.startsWith(path + '/'))
      )
    ) {
      requireDelegatedPaths([...paths])
      return intent
    }
  }
  throw new OError('Invalid mixed GitHub operation intent', { status: 400 })
}

/** @param {Intent} intent */
function intentDigest(intent) {
  return createHash('sha256')
    .update(JSON.stringify(['github-mixed-operation-v1', intent]))
    .digest('hex')
}

/** @param {Intent} intent @param {EditorAuthority | OwnerAuthority} leases @param {'editor' | 'owner'} role */
function matchesActor(intent, leases, role) {
  const { binding } = leases
  return (
    binding.projectId === intent.plan.checkpoint.projectId &&
    binding.linkId === intent.linkId &&
    ('editorId' in binding
      ? role === 'editor' &&
        binding.editorId === intent.editorId &&
        binding.expectedRevision === intent.scope.revision
      : role === 'owner' &&
        binding.ownerId === intent.grant.ownerId &&
        z.uuid().safeParse(binding.expectedRevision).success)
  )
}

/** @param {Intent} intent @param {EditorAuthority | OwnerAuthority} leases @param {'editor' | 'owner'} role @param {number} [minimumMs] */
async function assertAuthorized(intent, leases, role, minimumMs = budget) {
  const expected = intent.scope
  const actual = await leases.reauthorize()
  const expires = await Promise.all([
    leases.project.assertHeldFor(minimumMs),
    leases.owner.assertHeldFor(minimumMs),
  ])
  const link =
    'link' in actual
      ? role === 'owner' &&
        currentOwnerLinkFilter(intent, leases.binding.expectedRevision, actual)
      : role === 'editor' &&
        actual.revision === expected.revision &&
        actual.repoId === expected.repoId &&
        actual.repoFullName === expected.repoFullName &&
        actual.defaultBranchName === expected.defaultBranchName &&
        actual.installationId === expected.installationId &&
        cleanLink(intent)
  if (
    !matchesActor(intent, leases, role) ||
    !link ||
    !(Math.min(...expires) - performance.now() >= minimumMs)
  )
    throw new OError('Mixed GitHub operation authority changed', {
      status: 409,
    })
  return link
}

/** @param {Intent} intent */
function linkAnchor(intent) {
  const { linkId, scope, plan } = intent
  return normalizeQuery({
    _id: linkId,
    projectId: plan.checkpoint.projectId,
    repoId: scope.repoId,
    repoFullName: scope.repoFullName,
    defaultBranchName: scope.defaultBranchName,
    mergeStatus: 'clean',
    unmergedBranchName: null,
    unmergedBranchHead: null,
    conflictVersion: null,
    lastSyncCommit: plan.checkpoint.baseCommit,
    lastSyncVersion: plan.checkpoint.baseVersion,
    personalMergeId: { $exists: false },
  })
}

/** @param {Intent} intent */
function grantIdentityFilter(intent) {
  const { scope, grant } = intent
  return {
    'delegation.ownerId': grant.ownerId,
    'delegation.ownershipRevision': grant.ownershipRevision,
    'delegation.connectionGeneration': grant.connectionGeneration,
    'delegation.installationId': scope.installationId,
  }
}

/** @param {Intent} intent */
function cleanLink(intent) {
  return {
    ...linkAnchor(intent),
    delegationRevision: intent.scope.revision,
    ...grantIdentityFilter(intent),
  }
}

/** @param {Intent} intent @param {string} revision @param {OwnerRecoveryState} actual */
function currentOwnerLinkFilter(intent, revision, actual) {
  const { link, ownershipRevision, connectionGeneration } = actual
  const { scope, grant } = intent
  if (
    ownershipRevision !== grant.ownershipRevision ||
    connectionGeneration !== grant.connectionGeneration ||
    link._id.toString() !== intent.linkId ||
    link.projectId.toString() !== intent.plan.checkpoint.projectId ||
    link.delegationRevision !== revision ||
    link.repoId !== scope.repoId ||
    link.repoFullName !== scope.repoFullName ||
    link.defaultBranchName !== scope.defaultBranchName
  )
    return null
  const currentGrant = link.delegation
  if (
    currentGrant &&
    (currentGrant.ownerId !== grant.ownerId ||
      currentGrant.ownershipRevision !== grant.ownershipRevision ||
      currentGrant.connectionGeneration !== grant.connectionGeneration ||
      currentGrant.installationId !== scope.installationId ||
      currentGrant.repoId !== scope.repoId ||
      currentGrant.repoFullName !== scope.repoFullName ||
      currentGrant.defaultBranchName !== scope.defaultBranchName)
  )
    return null
  return {
    ...linkAnchor(intent),
    delegationRevision: revision,
    ...(currentGrant
      ? {
          ...grantIdentityFilter(intent),
          'delegation.repoId': scope.repoId,
          'delegation.repoFullName': scope.repoFullName,
          'delegation.defaultBranchName': scope.defaultBranchName,
        }
      : { delegation: { $exists: false } }),
  }
}

/** @param {Intent} intent @param {Record<string, unknown>} [link] */
function journalFilter(intent, link = cleanLink(intent)) {
  return {
    ...link,
    'pendingPull.attemptId': intent.attemptId,
    'pendingPull.editorId': intent.editorId,
    'pendingPull.remoteCommit': intent.plan.checkpoint.remoteCommit,
    'pendingPull.mixed.intentDigest': intentDigest(intent),
  }
}

/** @param {Intent} intent */
function refReservation(intent) {
  const { scope, plan, linkId, attemptId, editorId } = intent
  const key = refLedgerKey(
    scope.repoId,
    `refs/heads/${scope.defaultBranchName}`
  )
  const pending = {
    repoId: key.repoId,
    ref: key.ref,
    projectId: plan.checkpoint.projectId,
    linkId,
    attemptId,
    editorId,
    expectedRevision: scope.revision,
    mixedIntentDigest: intentDigest(intent),
    expectedHead: plan.checkpoint.remoteCommit,
  }
  const match = Object.fromEntries(
    Object.entries(pending).map(([field, value]) => [`pending.${field}`, value])
  )
  return { key, pending, match }
}

/** @param {(session: import('mongoose').ClientSession) => Promise<boolean>} update @param {() => Promise<void>} authorize */
async function transact(update, authorize) {
  const session = await GitHubSyncProjectStates.startSession()
  try {
    session.startTransaction({
      readPreference: 'primary',
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority' },
      maxCommitTimeMS: timeout,
    })
    if (!(await update(session))) return false
    await authorize()
    await session.commitTransaction()
    return true
  } finally {
    try {
      if (session.inTransaction()) await session.abortTransaction()
    } finally {
      await session.endSession()
    }
  }
}

/**
 * Reserve link and global repository/ref before any worker dispatch. A lost
 * acknowledgement is resolved by inspecting durable state, never by retry.
 * @param {{attemptId: string, message: string, plan: unknown, grant: unknown}} input
 * @param {Scope} scope @param {EditorAuthority} leases
 */
export async function admitMixedOperation(input, scope, leases) {
  const intent = readIntent({
    ...input,
    scope,
    linkId: leases.binding.linkId,
    editorId: leases.binding.editorId,
  })
  const authorize = () => assertAuthorized(intent, leases, 'editor')
  await authorize()
  const { key, pending } = refReservation(intent)
  const startedAt = new Date()
  const admitted = await transact(async session => {
    const options = { session, runValidators: true, maxTimeMS: timeout }
    const link = await GitHubSyncProjectStates.updateOne(
      {
        ...cleanLink(intent),
        pendingPull: { $exists: false },
        lastSettledMixedAttemptId: { $ne: intent.attemptId },
      },
      {
        $set: {
          pendingPull: {
            attemptId: intent.attemptId,
            editorId: intent.editorId,
            remoteCommit: intent.plan.checkpoint.remoteCommit,
            startedAt,
            mixed: { intent, intentDigest: pending.mixedIntentDigest },
          },
        },
      },
      options
    )
    if (!link.acknowledged || link.modifiedCount !== 1) return false
    try {
      const ref = await GitHubSyncRefUpdateLedgers.updateOne(
        {
          ...key,
          pending: { $exists: false },
          personal: { $exists: false },
          'lastOutcome.intent.attemptId': { $ne: intent.attemptId },
        },
        { $setOnInsert: key, $set: { pending, pendingSince: startedAt } },
        { ...options, upsert: true }
      )
      return ref.acknowledged && ref.modifiedCount + ref.upsertedCount === 1
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 11000)
        return false
      throw error
    }
  }, authorize)
  return admitted ? intent : null
}

/** @param {Intent} intent @param {unknown} observed */
function intendedCommit(intent, observed) {
  const proof = preparedSchema.safeParse(observed)
  const { checkpoint, resultTreeSha } = intent.plan
  if (
    proof.success &&
    proof.data.parentCommit === checkpoint.remoteCommit &&
    proof.data.treeSha === resultTreeSha &&
    proof.data.commit !== checkpoint.baseCommit &&
    proof.data.commit !== checkpoint.remoteCommit
  )
    return proof.data.commit
  return null
}

/**
 * Pre-dispatch identity check for a future guarded worker. An absent Git proof
 * matches only the unsealed object-creation phase. A sealed proof matches only
 * that commit before outcome verification. Neither result authorizes a replay.
 * @param {unknown} stored @param {unknown} gitProof @param {EditorAuthority} leases @param {number} [minimumMs]
 */
export async function matchesMixedJournal(
  stored,
  gitProof,
  leases,
  minimumMs = budget
) {
  const intent = readIntent(stored)
  if (!matchesActor(intent, leases, 'editor')) return false
  const commit =
    gitProof === undefined
      ? { $exists: false }
      : intendedCommit(intent, gitProof)
  if (!commit) return false
  if (!(await hasMixedReservations(intent, commit))) return false
  await assertAuthorized(intent, leases, 'editor', minimumMs)
  return true
}

/** @param {Intent} intent @param {string | {$exists: boolean}} commit @param {Record<string, unknown>} [extra] */
async function hasMixedReservations(intent, commit, extra = {}) {
  const { key, match } = refReservation(intent)
  const [link, ref] = await Promise.all([
    GitHubSyncProjectStates.exists({
      ...journalFilter(intent),
      'pendingPull.mixed.commit': commit,
      'pendingPull.mixed.verified': { $exists: false },
      ...extra,
    })
      .read('primary')
      .readConcern('majority')
      .maxTimeMS(timeout),
    GitHubSyncRefUpdateLedgers.exists({
      ...key,
      ...match,
      'pending.intendedHead': { $exists: false },
    })
      .read('primary')
      .readConcern('majority')
      .maxTimeMS(timeout),
  ])
  return !!link && !!ref
}

/**
 * Claim one incoming document before requesting its version-conditional edit.
 * The caller supplies a fresh server observation of the exact path, ID,
 * version and bytes. The updater still has to enforce that version at write.
 * A lost acknowledgement or lost lease leaves the slot fenced. Observing
 * the old version again or reading a stored ticket never permits a replay.
 * @param {unknown} stored @param {unknown} gitProof @param {unknown} observed
 * @param {EditorAuthority} leases
 */
export async function claimMixedDocumentDispatch(
  stored,
  gitProof,
  observed,
  leases
) {
  const intent = readIntent(stored)
  const commit = intendedCommit(intent, gitProof)
  const live = liveDocument.safeParse(observed)
  if (!commit || !live.success || !matchesActor(intent, leases, 'editor'))
    return null
  const { incoming } = intent.plan
  const ordinal = incoming.findIndex(doc => doc.path === live.data.path)
  const target = incoming[ordinal]
  if (
    !target ||
    target.docId !== live.data.docId ||
    target.version !== live.data.version ||
    target.localSha !== live.data.blobSha
  )
    return null
  if (!(await hasMixedReservations(intent, commit))) return null
  const authorize = () =>
    assertAuthorized(intent, leases, 'editor', documentWriteBudget)
  await authorize()
  // Use plan ordinals rather than file names as Mongo document-map keys.
  const slot = documentSlot(ordinal)
  const ticketId = randomUUID()
  const result = await GitHubSyncProjectStates.updateOne(
    {
      ...journalFilter(intent),
      'pendingPull.mixed.commit': commit,
      'pendingPull.mixed.verified': { $exists: false },
      ...completedPrefix(intent, ordinal),
      [slot]: { $exists: false },
    },
    { $set: { [slot]: { ticketId, claimedAt: new Date() } } },
    writeOptions
  )
  if (!result.acknowledged || result.modifiedCount !== 1) return null
  await authorize()
  return Object.freeze({
    ticketId,
    path: target.path,
    docId: target.docId,
    expectedVersion: target.version,
    expectedBlobSha: target.localSha,
    intendedBlobSha: target.resultSha,
  })
}

/** @param {number} ordinal */
function documentSlot(ordinal) {
  return `pendingPull.mixed.documentDispatches.doc${ordinal}`
}

/** @param {Intent} intent @param {number} count */
function completedPrefix(intent, count) {
  return Object.fromEntries(
    intent.plan.incoming
      .slice(0, count)
      .map((_, i) => [
        `${documentSlot(i)}.verified.historyVersion`,
        intent.plan.checkpoint.currentVersion + i + 1,
      ])
  )
}

/** @param {Intent} intent @param {number} ordinal @param {z.infer<typeof documentProof>} proof */
function matchesDocumentProof(intent, ordinal, proof) {
  const target = intent.plan.incoming[ordinal]
  return (
    !!target &&
    proof.path === target.path &&
    proof.docId === target.docId &&
    proof.version === target.version + 1 &&
    proof.blobSha === target.resultSha &&
    proof.historyVersion ===
      intent.plan.checkpoint.currentVersion + ordinal + 1 &&
    (ordinal !== intent.plan.incoming.length - 1 ||
      proof.historyDigest === intent.plan.resultContentDigest)
  )
}

/** Read the exact durable prefix. A pending ticket is observable and cannot be replayed.
 * @param {unknown} stored @param {unknown} gitProof @param {EditorAuthority} leases
 */
export async function readMixedDocumentProgress(stored, gitProof, leases) {
  const intent = readIntent(stored)
  const commit = intendedCommit(intent, gitProof)
  if (
    !commit ||
    !matchesActor(intent, leases, 'editor') ||
    !(await hasMixedReservations(intent, commit))
  )
    return null
  const link = await GitHubSyncProjectStates.findOne(
    {
      ...journalFilter(intent),
      'pendingPull.mixed.commit': commit,
      'pendingPull.mixed.verified': { $exists: false },
    },
    { 'pendingPull.mixed.documentDispatches': 1 }
  )
    .read('primary')
    .readConcern('majority')
    .maxTimeMS(timeout)
    .lean()
  if (!link) return null
  const raw = link.pendingPull?.mixed?.documentDispatches
  const parsed = z
    .record(z.string().regex(/^doc[0-7]$/), documentDispatch)
    .safeParse(raw instanceof Map ? Object.fromEntries(raw) : (raw ?? {}))
  if (!parsed.success) return null
  const slots = intent.plan.incoming.map(
    (_, i) => parsed.data[`doc${i}`] ?? null
  )
  if (slots.filter(Boolean).length !== Object.keys(parsed.data).length)
    return null
  let boundary = false
  for (const [i, slot] of slots.entries()) {
    if (slot && boundary) return null
    if (
      slot?.verified &&
      (slot.verified.ticketId !== slot.ticketId ||
        !matchesDocumentProof(intent, i, slot.verified))
    )
      return null
    if (!slot?.verified) boundary = true
  }
  await assertAuthorized(intent, leases, 'editor')
  return { intent, slots }
}

/** @param {unknown} stored @param {unknown} gitProof @param {string} path @param {string} ticketId @param {EditorAuthority} leases @param {number} requiredMs */
export async function authorizeMixedDocumentDispatch(
  stored,
  gitProof,
  path,
  ticketId,
  leases,
  requiredMs
) {
  const intent = readIntent(stored)
  const commit = intendedCommit(intent, gitProof)
  const ordinal = intent.plan.incoming.findIndex(doc => doc.path === path)
  const slot = documentSlot(ordinal)
  if (
    !commit ||
    ordinal < 0 ||
    !z.uuid().safeParse(ticketId).success ||
    !matchesActor(intent, leases, 'editor') ||
    !(await hasMixedReservations(intent, commit, {
      ...completedPrefix(intent, ordinal),
      [`${slot}.ticketId`]: ticketId,
      [`${slot}.verified`]: { $exists: false },
    }))
  )
    throw new OError('Mixed GitHub document dispatch changed', { status: 409 })
  await assertAuthorized(
    intent,
    leases,
    'editor',
    Math.max(documentWriteBudget, requiredMs + 250)
  )
}

/** Seal an observed post-edit checkpoint against its exact issued ticket.
 * @param {unknown} stored @param {unknown} gitProof @param {unknown} observed @param {EditorAuthority} leases
 */
export async function confirmMixedDocumentDispatch(
  stored,
  gitProof,
  observed,
  leases
) {
  const intent = readIntent(stored)
  const commit = intendedCommit(intent, gitProof)
  const proof = documentProof.safeParse(observed)
  if (!commit || !proof.success || !matchesActor(intent, leases, 'editor'))
    return false
  const ordinal = intent.plan.incoming.findIndex(
    doc => doc.path === proof.data.path
  )
  if (
    !matchesDocumentProof(intent, ordinal, proof.data) ||
    !(await hasMixedReservations(intent, commit))
  )
    return false
  await assertAuthorized(intent, leases, 'editor')
  const slot = documentSlot(ordinal)
  const result = await GitHubSyncProjectStates.updateOne(
    {
      ...journalFilter(intent),
      'pendingPull.mixed.commit': commit,
      'pendingPull.mixed.verified': { $exists: false },
      ...completedPrefix(intent, ordinal),
      [`${slot}.ticketId`]: proof.data.ticketId,
      [`${slot}.verified`]: { $exists: false },
    },
    { $set: { [`${slot}.verified`]: proof.data } },
    writeOptions
  )
  return result.acknowledged && result.modifiedCount === 1
}

/**
 * Record the exact immutable Git commit before any ref dispatch. No method
 * clears a prepared journal on timeout or observed old/unrelated head.
 * @param {unknown} stored @param {unknown} gitProof @param {EditorAuthority} leases
 */
export async function sealMixedCommit(stored, gitProof, leases) {
  const intent = readIntent(stored)
  const commit = intendedCommit(intent, gitProof)
  if (!commit || !matchesActor(intent, leases, 'editor')) return false
  await assertAuthorized(intent, leases, 'editor')
  const result = await GitHubSyncProjectStates.updateOne(
    {
      ...journalFilter(intent),
      'pendingPull.mixed.commit': { $exists: false },
      'pendingPull.mixed.verified': { $exists: false },
    },
    { $set: { 'pendingPull.mixed.commit': commit } },
    writeOptions
  )
  return result.acknowledged && result.modifiedCount === 1
}

/** @param {Intent} intent @param {string} commit @param {unknown} observed */
function exactOutcome(intent, commit, observed) {
  const proof = verifiedSchema.safeParse(observed)
  const { plan } = intent
  if (
    !proof.success ||
    proof.data.remoteHead !== commit ||
    proof.data.remoteTreeSha !== plan.resultTreeSha ||
    proof.data.historyVersion !==
      plan.checkpoint.currentVersion + plan.incoming.length ||
    proof.data.historyDigest !== plan.resultContentDigest
  )
    return null
  const { documents } = proof.data
  const byPath = new Map(documents.map(doc => [doc.path, doc]))
  const expected = [...plan.incoming, ...plan.outgoing]
  if (byPath.size !== expected.length || byPath.size !== documents.length)
    return null
  const arrived = expected.map(doc => byPath.get(doc.path))
  if (
    !expected.every((doc, i) => {
      const actual = arrived[i]
      return (
        actual?.docId === doc.docId &&
        (i < plan.incoming.length
          ? actual.version === doc.version + 1
          : actual.version === doc.version)
      )
    })
  )
    return null
  return { ...proof.data, documents: arrived }
}

/** @typedef {import('./GitHubDelegatedRefUpdate.mjs').PendingRefUpdate} PendingRefUpdate */

/**
 * Arm the existing mixed reservation with the ref adapter's one-shot ID.
 * The link intent and global repo/ref record must advance together. No
 * caller can obtain a second arm, even after a response is lost.
 * @param {unknown} stored @param {unknown} gitProof @param {unknown} local
 * @param {EditorAuthority} leases @param {PendingRefUpdate} request
 */
export async function claimMixedRefDispatch(
  stored,
  gitProof,
  local,
  leases,
  request
) {
  const intent = readIntent(stored)
  const commit = intendedCommit(intent, gitProof)
  const parsed = verifiedSchema
    .omit({ remoteHead: true, remoteTreeSha: true })
    .safeParse(local)
  if (!commit || !parsed.success || !matchesActor(intent, leases, 'editor'))
    return false
  const proof = exactOutcome(intent, commit, {
    ...parsed.data,
    remoteHead: commit,
    remoteTreeSha: intent.plan.resultTreeSha,
  })
  const { key, pending, match } = refReservation(intent)
  if (
    !proof ||
    !('repoFullName' in request) ||
    !z.uuid().safeParse(request.attemptId).success ||
    request.projectId !== pending.projectId ||
    request.linkId !== pending.linkId ||
    request.editorId !== pending.editorId ||
    request.expectedRevision !== pending.expectedRevision ||
    request.repoId !== key.repoId ||
    request.ref !== key.ref ||
    request.repoFullName !== intent.scope.repoFullName ||
    request.expectedHead !== pending.expectedHead ||
    request.intendedHead !== commit ||
    request.expectedVersion !== intent.plan.checkpoint.baseVersion ||
    request.intendedVersion !== proof.historyVersion
  )
    return false
  const authorize = () => assertAuthorized(intent, leases, 'editor')
  await authorize()
  return transact(async session => {
    const options = { session, runValidators: true, maxTimeMS: timeout }
    const link = await GitHubSyncProjectStates.updateOne(
      {
        ...journalFilter(intent),
        'pendingPull.mixed.commit': commit,
        'pendingPull.mixed.refDispatch': { $exists: false },
        'pendingPull.mixed.verified': { $exists: false },
        ...completedPrefix(intent, intent.plan.incoming.length),
        [`${documentSlot(intent.plan.incoming.length - 1)}.verified.historyDigest`]:
          proof.historyDigest,
      },
      { $set: { 'pendingPull.mixed.refDispatch': request.attemptId } },
      options
    )
    if (!link.acknowledged || link.modifiedCount !== 1) return false
    const ref = await GitHubSyncRefUpdateLedgers.updateOne(
      {
        ...key,
        ...match,
        'pending.intendedHead': { $exists: false },
        'pending.mixedDispatchId': { $exists: false },
      },
      {
        $set: {
          'pending.intendedHead': commit,
          'pending.mixedDispatchId': request.attemptId,
        },
      },
      options
    )
    return ref.acknowledged && ref.modifiedCount === 1
  }, authorize)
}

/** @param {string} commit @param {string} publicationId */
function publicationLedgerFilter(commit, publicationId) {
  return {
    'pending.intendedHead': commit,
    'pending.mixedDispatchId': publicationId,
  }
}

/** @param {unknown} stored @param {unknown} gitProof @param {string} publicationId @param {EditorAuthority} leases @param {number} [minimumMs] */
export async function matchesMixedPublication(
  stored,
  gitProof,
  publicationId,
  leases,
  minimumMs = budget
) {
  return matchesArmedMixedPublication(
    stored,
    gitProof,
    publicationId,
    leases,
    'editor',
    minimumMs
  )
}

/** @param {unknown} stored @param {unknown} gitProof @param {string} publicationId @param {OwnerAuthority} leases @param {number} [minimumMs] */
export function matchesOwnerMixedPublication(
  stored,
  gitProof,
  publicationId,
  leases,
  minimumMs = budget
) {
  return matchesArmedMixedPublication(
    stored,
    gitProof,
    publicationId,
    leases,
    'owner',
    minimumMs
  )
}

/** @param {unknown} stored @param {unknown} gitProof @param {string} publicationId @param {EditorAuthority | OwnerAuthority} leases @param {'editor'|'owner'} role @param {number} minimumMs */
async function matchesArmedMixedPublication(
  stored,
  gitProof,
  publicationId,
  leases,
  role,
  minimumMs
) {
  const intent = readIntent(stored)
  const commit = intendedCommit(intent, gitProof)
  if (
    !commit ||
    !z.uuid().safeParse(publicationId).success ||
    !matchesActor(intent, leases, role)
  )
    return false
  const currentLink =
    role === 'owner'
      ? await assertAuthorized(intent, leases, role, minimumMs)
      : cleanLink(intent)
  const { key, match } = refReservation(intent)
  const [link, ref] = await Promise.all([
    GitHubSyncProjectStates.exists({
      ...journalFilter(intent, currentLink),
      'pendingPull.mixed.commit': commit,
      'pendingPull.mixed.refDispatch': publicationId,
      ...(role === 'editor'
        ? { 'pendingPull.mixed.verified': { $exists: false } }
        : {}),
      ...completedPrefix(intent, intent.plan.incoming.length),
      [`${documentSlot(intent.plan.incoming.length - 1)}.verified.historyDigest`]:
        intent.plan.resultContentDigest,
    })
      .read('primary')
      .readConcern('majority')
      .maxTimeMS(timeout),
    GitHubSyncRefUpdateLedgers.exists({
      ...key,
      ...match,
      ...publicationLedgerFilter(commit, publicationId),
    })
      .read('primary')
      .readConcern('majority')
      .maxTimeMS(timeout),
  ])
  if (!link || !ref) return false
  await assertAuthorized(intent, leases, role, minimumMs)
  return true
}

/** Read an armed publication without treating an offered attempt ID as authority.
 * @param {string} attemptId @param {OwnerAuthority} leases
 */
export async function loadOwnerMixedPublication(attemptId, leases) {
  const { projectId, linkId, expectedRevision } = leases.binding
  if (!z.uuid().safeParse(attemptId).success) return null
  const link = await GitHubSyncProjectStates.findOne(
    normalizeQuery({
      _id: linkId,
      projectId,
      delegationRevision: expectedRevision,
      'pendingPull.attemptId': attemptId,
    }),
    { 'pendingPull.mixed': 1 }
  )
    .read('primary')
    .readConcern('majority')
    .maxTimeMS(timeout)
    .lean()
  const mixed = link?.pendingPull?.mixed
  if (
    !mixed ||
    typeof mixed.commit !== 'string' ||
    typeof mixed.refDispatch !== 'string'
  )
    return null
  let intent
  try {
    intent = readIntent(mixed.intent)
  } catch {
    return null
  }
  const gitProof = {
    commit: mixed.commit,
    parentCommit: intent.plan.checkpoint.remoteCommit,
    treeSha: intent.plan.resultTreeSha,
  }
  if (
    intent.attemptId !== attemptId ||
    mixed.intentDigest !== intentDigest(intent) ||
    !(await matchesOwnerMixedPublication(
      intent,
      gitProof,
      mixed.refDispatch,
      leases
    ))
  )
    return null
  return { intent, gitProof, publicationId: mixed.refDispatch }
}

/** @param {unknown} stored @param {unknown} gitProof @param {unknown} observed @param {EditorAuthority} leases @param {string} [publicationId] */
export async function verifyMixedOutcome(
  stored,
  gitProof,
  observed,
  leases,
  publicationId
) {
  const intent = readIntent(stored)
  const commit = intendedCommit(intent, gitProof)
  const verified = commit && exactOutcome(intent, commit, observed)
  if (!verified || !matchesActor(intent, leases, 'editor')) return false
  if (
    publicationId !== undefined &&
    !(await matchesMixedPublication(stored, gitProof, publicationId, leases))
  )
    return false
  await assertAuthorized(intent, leases, 'editor')
  const result = await GitHubSyncProjectStates.updateOne(
    {
      ...journalFilter(intent),
      'pendingPull.mixed.commit': commit,
      'pendingPull.mixed.verified': { $exists: false },
      'pendingPull.mixed.refDispatch': publicationId ?? { $exists: false },
      ...completedPrefix(intent, intent.plan.incoming.length),
      [`${documentSlot(intent.plan.incoming.length - 1)}.verified.historyDigest`]:
        verified.historyDigest,
    },
    { $set: { 'pendingPull.mixed.verified': verified } },
    writeOptions
  )
  return result.acknowledged && result.modifiedCount === 1
}

/**
 * Confirm only the original current owner after a new observation exactly
 * matches the sealed outcome. A failed transaction leaves both reservations.
 * @param {unknown} stored @param {unknown} gitProof @param {unknown} observed @param {OwnerAuthority} leases
 * @param {string} publicationId @param {number} freshUntil
 */
export function settleMixedOperation(
  stored,
  gitProof,
  observed,
  leases,
  publicationId,
  freshUntil
) {
  if (
    !z.uuid().safeParse(publicationId).success ||
    !Number.isFinite(freshUntil)
  )
    return Promise.resolve(false)
  return finishMixedOperation(
    stored,
    gitProof,
    observed,
    leases,
    'owner',
    publicationId,
    freshUntil
  )
}

/**
 * Complete the original live editor's exact armed, independently verified
 * request. Separate owner recovery remains role-checked and cannot arm writes.
 * @param {unknown} stored @param {unknown} gitProof @param {unknown} observed
 * @param {EditorAuthority} leases @param {string} publicationId @param {number} freshUntil
 */
export function finishMixedOperationUnderLease(
  stored,
  gitProof,
  observed,
  leases,
  publicationId,
  freshUntil
) {
  if (
    !z.uuid().safeParse(publicationId).success ||
    !Number.isFinite(freshUntil)
  )
    return Promise.resolve(false)
  return finishMixedOperation(
    stored,
    gitProof,
    observed,
    leases,
    'editor',
    publicationId,
    freshUntil
  )
}

/** @param {unknown} stored @param {unknown} gitProof @param {unknown} observed @param {EditorAuthority|OwnerAuthority} leases @param {'owner'|'editor'} role @param {string} publicationId @param {number} freshUntil */
async function finishMixedOperation(
  stored,
  gitProof,
  observed,
  leases,
  role,
  publicationId,
  freshUntil
) {
  const intent = readIntent(stored)
  const commit = intendedCommit(intent, gitProof)
  const verified = commit && exactOutcome(intent, commit, observed)
  if (!commit || !verified || !matchesActor(intent, leases, role)) return false
  const authorize = async () => {
    const currentLink = await assertAuthorized(intent, leases, role)
    if (!(performance.now() < freshUntil))
      throw new OError('Mixed GitHub completion proof expired', { status: 409 })
    return currentLink
  }
  const currentLink = await authorize()
  const { key, pending, match } = refReservation(intent)
  return transact(
    async session => {
      const options = { session, runValidators: true, maxTimeMS: timeout }
      const link = await GitHubSyncProjectStates.updateOne(
        {
          ...journalFilter(intent, currentLink),
          'pendingPull.mixed.commit': commit,
          ...(role === 'owner'
            ? {
                ...completedPrefix(intent, intent.plan.incoming.length),
                [`${documentSlot(intent.plan.incoming.length - 1)}.verified.historyDigest`]:
                  verified.historyDigest,
                $or: [
                  { 'pendingPull.mixed.verified': verified },
                  { 'pendingPull.mixed.verified': { $exists: false } },
                ],
              }
            : { 'pendingPull.mixed.verified': verified }),
          'pendingPull.mixed.refDispatch': publicationId,
        },
        {
          $set: {
            lastSyncCommit: commit,
            lastSyncVersion: verified.historyVersion,
            lastSettledMixedAttemptId: intent.attemptId,
          },
          $unset: { pendingPull: '' },
        },
        options
      )
      if (!link.acknowledged || link.modifiedCount !== 1) return false
      const ref = await GitHubSyncRefUpdateLedgers.updateOne(
        { ...key, ...match, ...publicationLedgerFilter(commit, publicationId) },
        {
          $set: {
            lastOutcome: {
              intent: {
                ...pending,
                repoFullName: intent.scope.repoFullName,
                intendedHead: commit,
                mixedDispatchId: publicationId,
                expectedVersion: intent.plan.checkpoint.baseVersion,
                intendedVersion: verified.historyVersion,
              },
              outcome: 'confirmed',
              finishedAt: new Date(),
              ...('ownerId' in leases.binding
                ? { settledByOwnerId: leases.binding.ownerId }
                : {}),
            },
          },
          $unset: { pending: '', pendingSince: '' },
        },
        options
      )
      return ref.acknowledged && ref.modifiedCount === 1
    },
    async () => {
      await authorize()
    }
  )
}

// @ts-check
import { createHash, randomUUID } from 'node:crypto'
import OError from '@overleaf/o-error'
import { z } from 'zod'
import {
  GitHubSyncExportClaims,
  GitHubSyncProjectStates,
  GitHubSyncRefUpdateLedgers,
} from '../models/githubSyncProjectStates.mjs'
import Mongo from '../../../../app/src/Features/Helpers/Mongo.mjs'
import {
  requireNoPendingPull,
  requireNoPersonalMerge,
} from './GitSyncErrors.mjs'
import { outgoingRefAuthority } from './GitHubOutgoingRefAuthority.mjs'
const { normalizeQuery } = Mongo

/** @typedef {string | import('mongoose').Types.ObjectId | import('mongodb-legacy').ObjectId} ProjectId */
/** @typedef {import('mongoose').InferSchemaType<typeof import('../models/githubSyncProjectStates.mjs').GitHubSyncProjectStatesSchema>} ProjectState */

/**
 * @param {ProjectId} projectId
 * @param {Record<string, number>} [projection]
 */
function getProjectState(projectId, projection = {}) {
  return GitHubSyncProjectStates.findOne(
    normalizeQuery({ projectId }),
    projection
  )
    .read('primary')
    .lean()
}

/**
 * @param {ProjectId} projectId
 * @param {Partial<ProjectState>} data
 */
function createProjectState(projectId, data) {
  return GitHubSyncProjectStates.create({
    projectId: normalizeQuery(projectId),
    ...data,
  })
}

/**
 * @param {ProjectId} projectId
 * @param {Partial<ProjectState>} data
 */
async function updateProjectState(projectId, data) {
  const result = await GitHubSyncProjectStates.updateOne(
    normalizeQuery({ projectId, pendingPull: { $exists: false } }),
    { $set: data }
  )
  if (result.matchedCount === 0) {
    requireNoPendingPull(await getProjectState(projectId, { pendingPull: 1 }))
  }
  return result
}

/**
 * Match the exact link document and revision so a stale update cannot revive
 * authority after another grant change or a repository unlink/relink.
 * @param {ProjectId} projectId
 * @param {Pick<NonNullable<Awaited<ReturnType<typeof getProjectState>>>, '_id' | 'repoId' | 'repoFullName' | 'defaultBranchName'>} link
 * @param {string | null} expectedRevision
 * @param {string} revision
 * @param {import('mongoose').FlattenMaps<NonNullable<ProjectState['delegation']>> | null} delegation
 */
async function updateDelegation(
  projectId,
  link,
  expectedRevision,
  revision,
  delegation
) {
  const filter = normalizeQuery({
    projectId,
    _id: link._id,
    repoId: link.repoId ?? { $exists: false },
    repoFullName: link.repoFullName,
    defaultBranchName: link.defaultBranchName ?? null,
    delegationRevision: expectedRevision ?? { $exists: false },
  })
  const update = delegation
    ? { $set: { delegationRevision: revision, delegation } }
    : { $set: { delegationRevision: revision }, $unset: { delegation: '' } }
  const { modifiedCount } = await GitHubSyncProjectStates.updateOne(
    filter,
    update,
    {
      runValidators: true,
    }
  )
  return modifiedCount === 1
}

/**
 * Set the ID on the exact legacy link without rewriting its sync state or grant.
 * @param {ProjectId} projectId
 * @param {Pick<NonNullable<Awaited<ReturnType<typeof getProjectState>>>, '_id' | 'repoFullName' | 'defaultBranchName' | 'lastSyncCommit' | 'lastSyncVersion' | 'mergeStatus' | 'unmergedBranchName' | 'unmergedBranchHead' | 'conflictVersion' | 'delegationRevision'>} link
 * @param {number} repoId
 */
async function bindLegacyRepository(projectId, link, repoId) {
  const filter = normalizeQuery({
    projectId,
    _id: link._id,
    repoId: { $exists: false },
    repoFullName: link.repoFullName,
    defaultBranchName: link.defaultBranchName,
    lastSyncCommit: link.lastSyncCommit,
    lastSyncVersion: link.lastSyncVersion ?? null,
    mergeStatus: link.mergeStatus ?? null,
    unmergedBranchName: link.unmergedBranchName ?? null,
    unmergedBranchHead: link.unmergedBranchHead ?? null,
    conflictVersion: link.conflictVersion ?? null,
    delegation: { $exists: false },
    delegationRevision: link.delegationRevision ?? { $exists: false },
  })
  const result = await GitHubSyncProjectStates.updateOne(
    filter,
    { $set: { repoId } },
    { runValidators: true, maxTimeMS: 3_000 }
  )
  return result.acknowledged && result.modifiedCount === 1
}

/** @typedef {Pick<NonNullable<Awaited<ReturnType<typeof getProjectState>>>, '_id' | 'repoId' | 'repoFullName' | 'defaultBranchName' | 'delegationRevision' | 'lastSyncCommit' | 'lastSyncVersion' | 'unmergedBranchName' | 'unmergedBranchHead' | 'conflictVersion'>} CleanPullBaseline */
/** @typedef {import('./GitHubPullEvidence.mjs').PullRecoveryEvidence} PullRecoveryEvidence */
/** @typedef {import('./GitHubPullEvidence.mjs').VerifiedPullEvidence} VerifiedPullEvidence */
/** @typedef {{attemptId: string, editorId: string, remoteCommit: string, startedAt: Date, recovery?: PullRecoveryEvidence, verified?: VerifiedPullEvidence}} PendingPull */

/** @param {ProjectId} projectId @param {CleanPullBaseline} base */
function cleanPullFilter(projectId, base) {
  return normalizeQuery({
    projectId,
    _id: base._id,
    repoId: base.repoId,
    repoFullName: base.repoFullName,
    defaultBranchName: base.defaultBranchName,
    delegationRevision: base.delegationRevision,
    mergeStatus: 'clean',
    lastSyncCommit: base.lastSyncCommit,
    lastSyncVersion: base.lastSyncVersion,
    unmergedBranchName: base.unmergedBranchName ?? null,
    unmergedBranchHead: base.unmergedBranchHead ?? null,
    conflictVersion: base.conflictVersion ?? null,
    personalMergeId: { $exists: false },
  })
}

/** @param {ProjectId} projectId @param {CleanPullBaseline} base */
async function markPersonalPreviewDiverged(projectId, base) {
  const result = await GitHubSyncProjectStates.updateOne(
    { ...cleanPullFilter(projectId, base), pendingPull: { $exists: false } },
    { $set: { mergeStatus: 'diverged' } },
    { maxTimeMS: 3_000 }
  )
  return result.acknowledged && result.modifiedCount === 1
}

/** @param {PendingPull} pull */
function pendingPullFilter(pull) {
  return {
    'pendingPull.mixed': { $exists: false },
    'pendingPull.attemptId': pull.attemptId,
    'pendingPull.editorId': pull.editorId,
    'pendingPull.remoteCommit': pull.remoteCommit,
    'pendingPull.startedAt': pull.startedAt,
    'pendingPull.recovery': pull.recovery ?? { $exists: false },
    'pendingPull.verified': pull.verified ?? { $exists: false },
  }
}

/** @param {ProjectId} projectId @param {CleanPullBaseline} base @param {PendingPull} pull */
async function claimDelegatedPull(projectId, base, pull) {
  if (!pull.recovery || pull.verified) return false
  const result = await GitHubSyncProjectStates.updateOne(
    { ...cleanPullFilter(projectId, base), pendingPull: { $exists: false } },
    { $set: { pendingPull: pull } },
    { runValidators: true, maxTimeMS: 3_000 }
  )
  return result.acknowledged && result.modifiedCount === 1
}

/**
 * Preserve the original plan and seal only the matching, previously unverified journal.
 * @param {ProjectId} projectId
 * @param {CleanPullBaseline} base
 * @param {PendingPull} pull
 * @param {VerifiedPullEvidence} verified
 */
async function verifyDelegatedPull(projectId, base, pull, verified) {
  if (
    !pull.recovery ||
    pull.verified ||
    verified.version < pull.recovery.baseVersion
  )
    return false
  const result = await GitHubSyncProjectStates.updateOne(
    { ...cleanPullFilter(projectId, base), ...pendingPullFilter(pull) },
    { $set: { 'pendingPull.verified': verified } },
    { runValidators: true, maxTimeMS: 3_000 }
  )
  return result.acknowledged && result.modifiedCount === 1
}

/** @param {ProjectId} projectId @param {CleanPullBaseline} base @param {PendingPull} [pull] */
async function matchesDelegatedPullState(projectId, base, pull) {
  return !!(await GitHubSyncProjectStates.exists({
    ...cleanPullFilter(projectId, base),
    ...(pull ? pendingPullFilter(pull) : { pendingPull: { $exists: false } }),
  })
    .read('primary')
    .readConcern('majority')
    .maxTimeMS(3_000))
}

/**
 * Advance only the checkpoint owned by the exact prepared pull.
 * @param {ProjectId} projectId
 * @param {CleanPullBaseline} base
 * @param {PendingPull} pull
 * @param {number} lastSyncVersion
 */
async function finishDelegatedPull(projectId, base, pull, lastSyncVersion) {
  if (!pull.recovery || pull.verified?.version !== lastSyncVersion) return false
  const result = await GitHubSyncProjectStates.updateOne(
    { ...cleanPullFilter(projectId, base), ...pendingPullFilter(pull) },
    {
      $set: { lastSyncCommit: pull.remoteCommit, lastSyncVersion },
      $unset: { pendingPull: '' },
    },
    { runValidators: true, maxTimeMS: 3_000 }
  )
  return result.acknowledged && result.modifiedCount === 1
}

/** @param {ProjectId} projectId */
async function removeProjectState(projectId) {
  const result = await GitHubSyncProjectStates.deleteMany(
    normalizeQuery({
      projectId,
      pendingPull: { $exists: false },
      personalMergeId: { $exists: false },
    }),
    { maxTimeMS: 3_000 }
  )
  if (result.deletedCount === 0) {
    const current = await getProjectState(projectId, {
      pendingPull: 1,
      personalMergeId: 1,
    })
    requireNoPendingPull(current)
    requireNoPersonalMerge(current)
  }
  return result
}

/** @typedef {{repoId: number, repoFullName: string, defaultBranchName: string, storedRepoId?: number | null}} PersonalRefBinding */

/** @param {PersonalRefBinding} binding */
function personalLinkBinding({
  repoFullName,
  defaultBranchName,
  storedRepoId,
}) {
  return {
    repoFullName,
    defaultBranchName,
    repoId:
      storedRepoId === null
        ? { $type: 'null' }
        : (storedRepoId ?? { $exists: false }),
  }
}

/** @param {(options: {session: import('mongoose').ClientSession, maxTimeMS: number, runValidators: true}) => Promise<boolean>} operation */
async function withPersonalMergeTransaction(operation) {
  const session = await GitHubSyncProjectStates.startSession()
  try {
    session.startTransaction({
      readPreference: 'primary',
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority' },
      maxCommitTimeMS: 3_000,
    })
    if (!(await operation({ session, maxTimeMS: 3_000, runValidators: true })))
      return false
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
 * Keep the project and the exact repository ref reserved together, including
 * for a legacy link whose repository ID was just resolved with its own token.
 * @param {ProjectId} projectId
 * @param {CleanPullBaseline['_id']} linkId
 * @param {string} attemptId
 * @param {PersonalRefBinding} binding
 */
async function claimPersonalMerge(projectId, linkId, attemptId, binding) {
  const { repoId, defaultBranchName } = binding
  const key = refLedgerKey(repoId, `refs/heads/${defaultBranchName}`)
  const personal = {
    projectId: projectId.toString(),
    linkId: linkId.toString(),
    attemptId,
  }
  try {
    return await withPersonalMergeTransaction(async options => {
      const project = await GitHubSyncProjectStates.updateOne(
        normalizeQuery({
          projectId,
          _id: linkId,
          ...personalLinkBinding(binding),
          pendingPull: { $exists: false },
          personalMergeId: { $exists: false },
        }),
        { $set: { personalMergeId: attemptId } },
        options
      )
      if (!project.acknowledged || project.modifiedCount !== 1) return false
      const ledger = await GitHubSyncRefUpdateLedgers.updateOne(
        { ...key, pending: { $exists: false }, personal: { $exists: false } },
        { $setOnInsert: key, $set: { personal } },
        { ...options, upsert: true }
      )
      return (
        ledger.acknowledged && ledger.upsertedCount + ledger.modifiedCount === 1
      )
    })
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 11000)
      throw new OError('GitHub ref requires settlement', {
        status: 409,
        githubDelegationProblem: 'ref-pending',
      })
    throw error
  }
}

/**
 * @param {ProjectId} projectId
 * @param {CleanPullBaseline['_id']} linkId
 * @param {string} attemptId
 * @param {PersonalRefBinding} binding
 * @param {Partial<ProjectState>} checkpoint
 */
async function updatePersonalMergeCheckpoint(
  projectId,
  linkId,
  attemptId,
  binding,
  checkpoint
) {
  const result = await GitHubSyncProjectStates.updateOne(
    normalizeQuery({
      projectId,
      _id: linkId,
      ...personalLinkBinding(binding),
      personalMergeId: attemptId,
      pendingPull: { $exists: false },
    }),
    { $set: checkpoint },
    { maxTimeMS: 3_000, runValidators: true, writeConcern: { w: 'majority' } }
  )
  return result.acknowledged && result.matchedCount === 1
}

/** @param {ProjectId} projectId @param {CleanPullBaseline['_id']} linkId @param {string} attemptId @param {PersonalRefBinding} binding */
async function releasePersonalMerge(projectId, linkId, attemptId, binding) {
  const key = refLedgerKey(
    binding.repoId,
    `refs/heads/${binding.defaultBranchName}`
  )
  return await withPersonalMergeTransaction(async options => {
    const project = await GitHubSyncProjectStates.updateOne(
      normalizeQuery({
        projectId,
        _id: linkId,
        ...personalLinkBinding(binding),
        personalMergeId: attemptId,
      }),
      { $unset: { personalMergeId: '' } },
      options
    )
    if (!project.acknowledged || project.modifiedCount !== 1) return false
    const ledger = await GitHubSyncRefUpdateLedgers.updateOne(
      {
        ...key,
        'personal.projectId': projectId.toString(),
        'personal.linkId': linkId.toString(),
        'personal.attemptId': attemptId,
      },
      { $unset: { personal: '' } },
      options
    )
    return ledger.acknowledged && ledger.modifiedCount === 1
  })
}

/**
 * @param {string} projectId
 * @param {string} userId
 * @param {{name: string, org?: string}} repoOptions
 */
async function claimProjectExport(projectId, userId, repoOptions) {
  const { _id } = normalizeQuery(projectId)
  const claimId = randomUUID()
  try {
    await GitHubSyncExportClaims.create({
      _id,
      claimId,
      userId,
      repositoryName: repoOptions.name,
      organization: repoOptions.org,
      startedAt: new Date(),
    })
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 11000) {
      throw new OError(
        'GitHub export is already in progress or awaits recovery for this project',
        { status: 409, projectId }
      )
    }
    throw error
  }
  return claimId
}

/**
 * @param {string} projectId
 * @param {string} claimId
 */
function releaseProjectExport(projectId, claimId) {
  const { _id } = normalizeQuery(projectId)
  return GitHubSyncExportClaims.deleteOne({ _id, claimId })
}

const fullRef = z
  .string()
  .startsWith('refs/heads/')
  .min(12)
  .max(1024)
  .regex(/^\S+$/u)
  .refine(ref =>
    Array.from(ref).every(char => {
      const code = char.charCodeAt(0)
      return code >= 32 && code !== 127
    })
  )
const refTarget = z.strictObject({
  repoId: z.number().int().positive(),
  ref: fullRef,
})
const objectId = z.string().regex(/^[0-9a-f]{24}$/)
const sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
const refUpdateIntent = refTarget.extend({
  attemptId: z.uuid(),
  projectId: objectId,
  linkId: objectId,
  editorId: objectId,
  expectedRevision: z.uuid(),
  expectedHead: sha,
  intendedHead: sha,
})
const outgoingRefIntent = refUpdateIntent.extend({
  repoFullName: z.string().min(1).max(140),
  expectedVersion: z.number().int().nonnegative(),
  intendedVersion: z.number().int().nonnegative(),
  recoveryAuthority: outgoingRefAuthority.optional(),
})
const refUpdateOutcome = z.enum(['confirmed', 'not-dispatched'])
const refLedgerWriteOptions = /** @type {const} */ ({
  writeConcern: { w: 'majority' },
  runValidators: true,
})

/** @typedef {import('./GitHubDelegatedRefUpdate.mjs').PendingRefUpdate & {recoveryAuthority?: import('./GitHubOutgoingRefAuthority.mjs').OutgoingRefAuthority}} PendingRefUpdate */

/** @param {number} repoId @param {string} ref */
export function refLedgerKey(repoId, ref) {
  const target = refTarget.safeParse({ repoId, ref })
  if (!target.success)
    throw new OError('Invalid GitHub ref ledger target', { status: 400 })
  const _id = createHash('sha256')
    .update(JSON.stringify([repoId, ref]))
    .digest('hex')
  return { _id, ...target.data }
}

/** @param {PendingRefUpdate} input */
function parseRefUpdateIntent(input) {
  const intent = z.union([outgoingRefIntent, refUpdateIntent]).safeParse(input)
  if (
    !intent.success ||
    intent.data.expectedHead === intent.data.intendedHead ||
    ('intendedVersion' in intent.data &&
      intent.data.intendedVersion <= intent.data.expectedVersion)
  )
    throw new OError('Invalid GitHub ref update intent', { status: 400 })
  return intent.data
}

/** @param {PendingRefUpdate} input */
async function claimRefUpdate(input) {
  const intent = parseRefUpdateIntent(input)
  const key = refLedgerKey(intent.repoId, intent.ref)
  try {
    const result = await GitHubSyncRefUpdateLedgers.updateOne(
      {
        ...key,
        pending: { $exists: false },
        personal: { $exists: false },
        'lastOutcome.intent.attemptId': { $ne: intent.attemptId },
      },
      {
        $setOnInsert: key,
        $set: { pending: intent, pendingSince: new Date() },
      },
      { ...refLedgerWriteOptions, upsert: true }
    )
    if (
      !result.acknowledged ||
      result.upsertedCount + result.modifiedCount !== 1
    )
      throw new OError('GitHub ref update intent could not be acknowledged', {
        status: 503,
      })
  } catch (error) {
    // An upsert which cannot match the existing slot cannot replace its _id.
    if (error instanceof Error && 'code' in error && error.code === 11000)
      throw new OError('GitHub ref update is pending or already recorded', {
        status: 409,
      })
    throw error
  }
}

/** @param {string} prefix @param {PendingRefUpdate} intent */
function matchRefUpdateIntent(prefix, intent) {
  const { recoveryAuthority, ...checkpoints } = intent
  /** @type {Record<string, string | number | NonNullable<PendingRefUpdate['recoveryAuthority']> | {$exists: boolean}>} */
  const fields = Object.fromEntries(
    Object.entries(checkpoints).map(([field, value]) => [
      `${prefix}.${field}`,
      value,
    ])
  )
  fields[`${prefix}.mixedIntentDigest`] = { $exists: false }
  fields[`${prefix}.recoveryAuthority`] = recoveryAuthority ?? {
    $exists: false,
  }
  if (!('repoFullName' in intent)) {
    for (const field of ['repoFullName', 'expectedVersion', 'intendedVersion'])
      fields[`${prefix}.${field}`] = { $exists: false }
  }
  return fields
}

/** @param {import('mongoose').FilterQuery<import('mongoose').InferSchemaType<typeof GitHubSyncRefUpdateLedgers.schema>>} filter */
function readRefUpdateLedger(filter) {
  return GitHubSyncRefUpdateLedgers.findOne(filter)
    .read('primary')
    .readConcern('majority')
    .lean()
}

/** @param {number} repoId @param {string} ref */
function getRefUpdateLedger(repoId, ref) {
  return readRefUpdateLedger(refLedgerKey(repoId, ref))
}

/** @param {string} ref */
async function hasActiveRefReservation(ref) {
  return (
    (await GitHubSyncRefUpdateLedgers.exists({
      ref,
      $or: [{ pending: { $exists: true } }, { personal: { $exists: true } }],
    })
      .read('primary')
      .readConcern('majority')
      .maxTimeMS(3_000)) !== null
  )
}

/**
 * Only settle a matching attempt after an exact known outcome. A failed
 * acknowledgement can be checked against the latest durable terminal receipt.
 * @param {PendingRefUpdate} input
 * @param {z.infer<typeof refUpdateOutcome>} requestedOutcome
 */
async function finishRefUpdate(input, requestedOutcome) {
  const intent = parseRefUpdateIntent(input)
  const outcome = refUpdateOutcome.safeParse(requestedOutcome)
  if (!outcome.success)
    throw new OError('Invalid GitHub ref update outcome', { status: 400 })
  const key = refLedgerKey(intent.repoId, intent.ref)
  const result = await GitHubSyncRefUpdateLedgers.updateOne(
    { ...key, ...matchRefUpdateIntent('pending', intent) },
    {
      $set: {
        lastOutcome: { intent, outcome: outcome.data, finishedAt: new Date() },
      },
      $unset: { pending: '', pendingSince: '' },
    },
    refLedgerWriteOptions
  )
  if (!result.acknowledged)
    throw new OError('GitHub ref update outcome could not be acknowledged', {
      status: 503,
    })
  if (result.modifiedCount === 1) return
  if (
    await readRefUpdateLedger({
      ...key,
      ...matchRefUpdateIntent('lastOutcome.intent', intent),
      'lastOutcome.outcome': outcome.data,
    })
  )
    return
  throw new OError('GitHub ref update attempt changed', { status: 409 })
}

/** @param {z.infer<typeof outgoingRefIntent>} intent @param {string} [linkRevision] */
function outgoingCheckpointFilter(
  intent,
  linkRevision = intent.expectedRevision
) {
  return normalizeQuery({
    _id: intent.linkId,
    projectId: intent.projectId,
    repoId: intent.repoId,
    repoFullName: intent.repoFullName,
    defaultBranchName: intent.ref.slice('refs/heads/'.length),
    delegationRevision: linkRevision,
    mergeStatus: 'clean',
    unmergedBranchName: null,
    unmergedBranchHead: null,
    conflictVersion: null,
    pendingPull: { $exists: false },
    personalMergeId: { $exists: false },
  })
}

/**
 * Called only after a confirmed non-force publication while its exact pending
 * intent remains held. A zero match or unknown acknowledgement leaves the
 * intent available for recovery.
 * @param {PendingRefUpdate} input
 */
async function commitOutgoingCheckpoint(input) {
  const intent = parseRefUpdateIntent(input)
  if (!('repoFullName' in intent))
    throw new OError('Invalid GitHub outgoing checkpoint', { status: 400 })
  const result = await GitHubSyncProjectStates.updateOne(
    {
      ...outgoingCheckpointFilter(intent),
      lastSyncCommit: intent.expectedHead,
      lastSyncVersion: intent.expectedVersion,
    },
    {
      $set: {
        lastSyncCommit: intent.intendedHead,
        lastSyncVersion: intent.intendedVersion,
      },
    },
    { ...refLedgerWriteOptions, maxTimeMS: 3_000 }
  )
  return result.acknowledged && result.modifiedCount === 1
}

/**
 * Close a verified pending intent only while its exact, already-intended
 * checkpoint still exists. Update both documents in one transaction so a
 * concurrent checkpoint change conflicts with the CAS, even if a lease expires.
 * @param {PendingRefUpdate} input
 * @param {{ownerId: string, linkRevision: string}} authority
 * @param {() => Promise<void>} authorizeCommit
 */
async function settleConfirmedOutgoingRef(input, authority, authorizeCommit) {
  const intent = parseRefUpdateIntent(input)
  const { ownerId, linkRevision } = authority
  if (
    !('repoFullName' in intent) ||
    intent.recoveryAuthority?.ownerId !== ownerId ||
    !z.uuid().safeParse(linkRevision).success
  )
    throw new OError('Invalid GitHub outgoing settlement', { status: 400 })
  const key = refLedgerKey(intent.repoId, intent.ref)
  const session = await GitHubSyncProjectStates.startSession()
  try {
    session.startTransaction({
      readPreference: 'primary',
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority' },
      maxCommitTimeMS: 3_000,
    })
    const options = { session, runValidators: true, maxTimeMS: 3_000 }
    const checkpoint = await GitHubSyncProjectStates.updateOne(
      {
        ...outgoingCheckpointFilter(intent, linkRevision),
        lastSyncCommit: intent.intendedHead,
        lastSyncVersion: intent.intendedVersion,
        lastSettledOutgoingAttemptId: { $ne: intent.attemptId },
      },
      { $set: { lastSettledOutgoingAttemptId: intent.attemptId } },
      options
    )
    if (!checkpoint.acknowledged || checkpoint.modifiedCount !== 1) return false

    const pending = await GitHubSyncRefUpdateLedgers.updateOne(
      { ...key, ...matchRefUpdateIntent('pending', intent) },
      {
        $set: {
          lastOutcome: {
            intent,
            outcome: 'confirmed',
            finishedAt: new Date(),
            settledByOwnerId: ownerId,
          },
        },
        $unset: { pending: '', pendingSince: '' },
      },
      options
    )
    if (!pending.acknowledged || pending.modifiedCount !== 1) return false
    await authorizeCommit()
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

export default {
  getProjectState,
  createProjectState,
  updateProjectState,
  updateDelegation,
  bindLegacyRepository,
  claimDelegatedPull,
  matchesDelegatedPullState,
  verifyDelegatedPull,
  finishDelegatedPull,
  removeProjectState,
  claimPersonalMerge,
  updatePersonalMergeCheckpoint,
  releasePersonalMerge,
  markPersonalPreviewDiverged,
  claimProjectExport,
  releaseProjectExport,
  claimRefUpdate,
  getRefUpdateLedger,
  hasActiveRefReservation,
  finishRefUpdate,
  commitOutgoingCheckpoint,
  settleConfirmedOutgoingRef,
}

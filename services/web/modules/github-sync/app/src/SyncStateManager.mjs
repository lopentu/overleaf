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
import {
  repositoryNodeId,
  repositoryRoute,
} from './GitHubAppInstallationClient.mjs'
import { outgoingRefAuthority } from './GitHubOutgoingRefAuthority.mjs'
import {
  readStoredStructuralPullJournal,
  isStoredStructuralPullTransition,
} from './GitHubStructuralPullJournal.mjs'
import { readScheduledStructuralPullJournal } from './GitHubStructuralPullScheduleEvidence.mjs'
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

/** @typedef {Pick<NonNullable<Awaited<ReturnType<typeof getProjectState>>>, '_id' | 'repoId' | 'repoFullName' | 'defaultBranchName' | 'delegationRevision' | 'delegation' | 'lastSyncCommit' | 'lastSyncVersion' | 'unmergedBranchName' | 'unmergedBranchHead' | 'conflictVersion'>} CleanPullBaseline */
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
    'pendingPull.structural': { $exists: false },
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
  if (!pull.recovery || pull.verified || Object.hasOwn(pull, 'structural'))
    return false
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

/** @typedef {import('./GitHubStructuralPullJournal.mjs').StoredStructuralPullJournal} StructuralJournal */

/**
 * The actual caller must hold the existing project and owner leases and
 * reauthorize the exact effect. These helpers only compare journal state;
 * they never authorize provider or project mutations.
 * @param {ProjectId} projectId
 * @param {CleanPullBaseline} base
 * @param {unknown} input
 * @param {Date} startedAt
 * @param {'live'|'owner-recovery'|'owner-resume'} [mode]
 */
function structuralPullRecord(
  projectId,
  base,
  input,
  startedAt,
  mode = 'live'
) {
  const structural = readStoredStructuralPullJournal(input)
  if (!structural || !z.date().safeParse(startedAt).success) return null
  const { intent } = structural
  const { scope, plan } = intent
  if (
    projectId.toString() !== intent.projectId ||
    base._id.toString() !== intent.linkId ||
    base.repoId !== scope.repoId ||
    base.repoFullName !== scope.repoFullName ||
    base.defaultBranchName !== scope.defaultBranchName ||
    (mode !== 'owner-recovery' && base.delegationRevision !== scope.revision) ||
    (mode === 'live' &&
      structural.dispatches.some(
        dispatch => 'executor' in dispatch && dispatch.executor !== undefined
      )) ||
    (mode === 'owner-recovery' &&
      !z.uuid().nullable().optional().safeParse(base.delegationRevision)
        .success) ||
    base.lastSyncVersion !== plan.checkpoint.baseVersion ||
    base.lastSyncCommit !== plan.checkpoint.baseCommit
  )
    return null
  return {
    attemptId: intent.attemptId,
    editorId: intent.editorId,
    remoteCommit: plan.checkpoint.remoteCommit,
    startedAt,
    structural,
  }
}

const structuralWriteOptions = /** @type {const} */ ({
  writeConcern: { w: 'majority' },
  maxTimeMS: 3000,
  runValidators: true,
})

/** @param {ProjectId} projectId @param {CleanPullBaseline} base
 * @param {NonNullable<ReturnType<typeof structuralPullRecord>>} pull */
function structuralPullFilter(projectId, base, pull) {
  return {
    ...cleanPullFilter(projectId, base),
    delegationRevision: base.delegationRevision ?? { $exists: false },
    'pendingPull.mixed': { $exists: false },
    'pendingPull.recovery': { $exists: false },
    'pendingPull.verified': { $exists: false },
    'pendingPull.attemptId': pull.attemptId,
    'pendingPull.editorId': pull.editorId,
    'pendingPull.remoteCommit': pull.remoteCommit,
    'pendingPull.startedAt': pull.startedAt,
    'pendingPull.structural': pull.structural,
  }
}

/** @param {ProjectId} projectId @param {CleanPullBaseline} base
 * @param {StructuralJournal} structural @param {Date} startedAt */
async function claimStructuralPull(projectId, base, structural, startedAt) {
  const pull = structuralPullRecord(projectId, base, structural, startedAt)
  if (!pull || pull.structural.dispatches.length || pull.structural.verified)
    return false
  const result = await GitHubSyncProjectStates.updateOne(
    { ...cleanPullFilter(projectId, base), pendingPull: { $exists: false } },
    { $set: { pendingPull: pull } },
    structuralWriteOptions
  )
  return result.acknowledged && result.modifiedCount === 1
}

/** @param {ProjectId} projectId @param {CleanPullBaseline} base
 * @param {StructuralJournal} current @param {StructuralJournal} next @param {Date} startedAt
 * @param {'live'|'owner-recovery'} mode */
async function transitionStructuralPull(
  projectId,
  base,
  current,
  next,
  startedAt,
  mode
) {
  const pull = structuralPullRecord(projectId, base, current, startedAt, mode)
  const after = structuralPullRecord(projectId, base, next, startedAt, mode)
  if (
    !pull ||
    !after ||
    (mode === 'owner-recovery' &&
      after.structural.dispatches.length !==
        pull.structural.dispatches.length) ||
    !isStoredStructuralPullTransition(pull.structural, after.structural)
  )
    return false
  const result = await GitHubSyncProjectStates.updateOne(
    structuralPullFilter(projectId, base, pull),
    { $set: { 'pendingPull.structural': after.structural } },
    structuralWriteOptions
  )
  return result.acknowledged && result.modifiedCount === 1
}

/** @param {ProjectId} projectId @param {CleanPullBaseline} base
 * @param {StructuralJournal} current @param {StructuralJournal} next @param {Date} startedAt */
function advanceStructuralPull(projectId, base, current, next, startedAt) {
  return transitionStructuralPull(
    projectId,
    base,
    current,
    next,
    startedAt,
    'live'
  )
}

/** Owner recovery can confirm an already dispatched ticket or seal, never dispatch.
 * Caller independently reauthorizes current owner and compares live proofs.
 * @param {ProjectId} projectId @param {CleanPullBaseline} base
 * @param {StructuralJournal} current @param {StructuralJournal} next @param {Date} startedAt */
function advanceStructuralPullRecovery(
  projectId,
  base,
  current,
  next,
  startedAt
) {
  return transitionStructuralPull(
    projectId,
    base,
    current,
    next,
    startedAt,
    'owner-recovery'
  )
}

/**
 * Owner resume is a fresh active-grant mutation, never the revoked-grant
 * observation mode. Bind both the current revision and the frozen grant
 * fields in the atomic query. The authority wrapper separately verifies
 * actual project ownership, credential epoch, repository and lease.
 * @param {ProjectId} projectId @param {CleanPullBaseline} base
 * @param {StructuralJournal} current @param {Date} startedAt @param {string} ownerId
 */
function ownerResumeRecord(projectId, base, current, startedAt, ownerId) {
  const pull = structuralPullRecord(
    projectId,
    base,
    current,
    startedAt,
    'owner-resume'
  )
  const structural = readScheduledStructuralPullJournal(pull?.structural)
  if (!pull || !structural || !structural.dispatches.length) return null
  const { intent } = structural
  const { grant, scope } = intent
  const active = base.delegation
  if (
    ownerId !== grant.ownerId ||
    !active ||
    active.ownerId !== ownerId ||
    (active.ownershipRevision ?? null) !== grant.ownershipRevision ||
    active.connectionGeneration !== grant.connectionGeneration ||
    active.repoId !== scope.repoId ||
    active.repoFullName !== scope.repoFullName ||
    active.defaultBranchName !== scope.defaultBranchName ||
    active.installationId !== scope.installationId ||
    !active.editorIds?.includes(intent.editorId)
  )
    return null
  return { ...pull, structural }
}

/** @param {ProjectId} projectId @param {CleanPullBaseline} base
 * @param {NonNullable<ReturnType<typeof ownerResumeRecord>>} pull */
function ownerResumeFilter(projectId, base, pull) {
  const { scope, grant, editorId } = pull.structural.intent
  return {
    ...structuralPullFilter(projectId, base, pull),
    'delegation.ownerId': grant.ownerId,
    'delegation.ownershipRevision': grant.ownershipRevision,
    'delegation.connectionGeneration': grant.connectionGeneration,
    'delegation.repoId': scope.repoId,
    'delegation.repoFullName': scope.repoFullName,
    'delegation.defaultBranchName': scope.defaultBranchName,
    'delegation.installationId': scope.installationId,
    'delegation.editorIds': editorId,
  }
}

/**
 * Keep an exact verified editor/owner prefix. Only append the next explicitly
 * owner-attributed ticket; no other change to the prior journal or proof.
 * @param {ProjectId} projectId @param {CleanPullBaseline} base
 * @param {StructuralJournal} current @param {StructuralJournal} next @param {Date} startedAt @param {string} ownerId
 * @param {'append'|'observe'} action
 */
async function transitionOwnerResume(
  projectId,
  base,
  current,
  next,
  startedAt,
  ownerId,
  action
) {
  const pull = ownerResumeRecord(projectId, base, current, startedAt, ownerId)
  const after = ownerResumeRecord(projectId, base, next, startedAt, ownerId)
  if (
    !pull ||
    !after ||
    !isStoredStructuralPullTransition(pull.structural, after.structural)
  )
    return false
  const prior = pull.structural.dispatches
  const target = after.structural.dispatches
  if (action === 'append') {
    if (
      pull.structural.verified ||
      prior.length >= pull.structural.intent.plan.steps.length ||
      !prior.every(dispatch => !!dispatch.verified) ||
      target.length !== prior.length + 1 ||
      target.at(-1)?.executor?.ownerId !== ownerId
    )
      return false
  } else if (
    prior.length !== target.length ||
    prior.at(-1)?.executor?.ownerId !== ownerId
  )
    return false
  const result = await GitHubSyncProjectStates.updateOne(
    ownerResumeFilter(projectId, base, pull),
    { $set: { 'pendingPull.structural': after.structural } },
    structuralWriteOptions
  )
  return result.acknowledged && result.modifiedCount === 1
}

/** @param {ProjectId} projectId @param {CleanPullBaseline} base
 * @param {StructuralJournal} current @param {StructuralJournal} next @param {Date} startedAt @param {string} ownerId */
function appendStructuralPullOwnerResume(
  projectId,
  base,
  current,
  next,
  startedAt,
  ownerId
) {
  return transitionOwnerResume(
    projectId,
    base,
    current,
    next,
    startedAt,
    ownerId,
    'append'
  )
}

/**
 * Active owner confirms/seals an already owner-dispatched ticket. The
 * observation-only recovery API remains available after grant rotation.
 * @param {ProjectId} projectId @param {CleanPullBaseline} base
 * @param {StructuralJournal} current @param {StructuralJournal} next @param {Date} startedAt @param {string} ownerId
 */
function advanceStructuralPullOwnerResume(
  projectId,
  base,
  current,
  next,
  startedAt,
  ownerId
) {
  return transitionOwnerResume(
    projectId,
    base,
    current,
    next,
    startedAt,
    ownerId,
    'observe'
  )
}

/** @param {ProjectId} projectId @param {CleanPullBaseline} base
 * @param {StructuralJournal} current @param {Date} startedAt @param {string} ownerId */
async function matchesStructuralPullOwnerResumeState(
  projectId,
  base,
  current,
  startedAt,
  ownerId
) {
  const pull = ownerResumeRecord(projectId, base, current, startedAt, ownerId)
  if (!pull) return false
  return !!(await GitHubSyncProjectStates.exists(
    ownerResumeFilter(projectId, base, pull)
  )
    .read('primary')
    .readConcern('majority')
    .maxTimeMS(3000))
}

/** @param {ProjectId} projectId @param {CleanPullBaseline} base
 * @param {StructuralJournal} current @param {Date} startedAt @param {string} ownerId */
async function finishStructuralPullOwnerResume(
  projectId,
  base,
  current,
  startedAt,
  ownerId
) {
  const pull = ownerResumeRecord(projectId, base, current, startedAt, ownerId)
  if (
    !pull?.structural.verified ||
    pull.structural.dispatches.at(-1)?.executor?.ownerId !== ownerId
  )
    return false
  const result = await GitHubSyncProjectStates.updateOne(
    ownerResumeFilter(projectId, base, pull),
    {
      $set: {
        lastSyncCommit: pull.remoteCommit,
        lastSyncVersion: pull.structural.verified.historyVersion,
      },
      $unset: { pendingPull: '' },
    },
    structuralWriteOptions
  )
  return result.acknowledged && result.modifiedCount === 1
}

/** @param {ProjectId} projectId @param {CleanPullBaseline} base
 * @param {StructuralJournal} current @param {Date} startedAt
 * @param {'live'|'owner-recovery'} mode */
async function readStructuralPullState(
  projectId,
  base,
  current,
  startedAt,
  mode
) {
  const pull = structuralPullRecord(projectId, base, current, startedAt, mode)
  if (!pull) return false
  return !!(await GitHubSyncProjectStates.exists(
    structuralPullFilter(projectId, base, pull)
  )
    .read('primary')
    .readConcern('majority')
    .maxTimeMS(3000))
}

/** @param {ProjectId} projectId @param {CleanPullBaseline} base
 * @param {StructuralJournal} current @param {Date} startedAt */
function matchesStructuralPullState(projectId, base, current, startedAt) {
  return readStructuralPullState(projectId, base, current, startedAt, 'live')
}

/** @param {ProjectId} projectId @param {CleanPullBaseline} base
 * @param {StructuralJournal} current @param {Date} startedAt */
function matchesStructuralPullRecoveryState(
  projectId,
  base,
  current,
  startedAt
) {
  return readStructuralPullState(
    projectId,
    base,
    current,
    startedAt,
    'owner-recovery'
  )
}

/**
 * Release only a never-dispatched structural intent. The owner recovery
 * caller must first attest the exact unchanged live baseline under current
 * authority. Once a dispatch exists, even an ambiguous reply is not abortable.
 * @param {ProjectId} projectId @param {CleanPullBaseline} base
 * @param {StructuralJournal} current @param {Date} startedAt
 */
async function abortPreparedStructuralPull(
  projectId,
  base,
  current,
  startedAt
) {
  const pull = structuralPullRecord(
    projectId,
    base,
    current,
    startedAt,
    'owner-recovery'
  )
  if (!pull || pull.structural.dispatches.length || pull.structural.verified)
    return false
  const result = await GitHubSyncProjectStates.updateOne(
    structuralPullFilter(projectId, base, pull),
    { $unset: { pendingPull: '' } },
    structuralWriteOptions
  )
  return result.acknowledged && result.modifiedCount === 1
}

/**
 * An external caller may use this only after independent live full-history
 * and entity observation, and a fresh exact branch read under current
 * authority. The CAS admits only the previously sealed exact journal.
 * @param {ProjectId} projectId @param {CleanPullBaseline} base
 * @param {StructuralJournal} current @param {Date} startedAt
 * @param {'live'|'owner-recovery'} mode
 */
async function finalizeStructuralPull(
  projectId,
  base,
  current,
  startedAt,
  mode
) {
  const pull = structuralPullRecord(projectId, base, current, startedAt, mode)
  if (!pull?.structural.verified) return false
  const result = await GitHubSyncProjectStates.updateOne(
    structuralPullFilter(projectId, base, pull),
    {
      $set: {
        lastSyncCommit: pull.remoteCommit,
        lastSyncVersion: pull.structural.verified.historyVersion,
      },
      $unset: { pendingPull: '' },
    },
    structuralWriteOptions
  )
  return result.acknowledged && result.modifiedCount === 1
}

/** @param {ProjectId} projectId @param {CleanPullBaseline} base
 * @param {StructuralJournal} current @param {Date} startedAt */
function finishStructuralPull(projectId, base, current, startedAt) {
  return finalizeStructuralPull(projectId, base, current, startedAt, 'live')
}

/** Current owner must independently reauthorize and verify the sealed outcome.
 * @param {ProjectId} projectId @param {CleanPullBaseline} base
 * @param {StructuralJournal} current @param {Date} startedAt */
function finishStructuralPullRecovery(projectId, base, current, startedAt) {
  return finalizeStructuralPull(
    projectId,
    base,
    current,
    startedAt,
    'owner-recovery'
  )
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

/**
 * @param {(options: {session: import('mongoose').ClientSession, maxTimeMS: number, runValidators: true}) => Promise<boolean>} operation
 * @param {() => Promise<boolean>} [authorizeCommit]
 */
async function withPersonalMergeTransaction(operation, authorizeCommit) {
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
    if (authorizeCommit && (await authorizeCommit()) !== true) return false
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
        'personal.append': { $exists: false },
      },
      { $unset: { personal: '' } },
      options
    )
    return ledger.acknowledged && ledger.modifiedCount === 1
  })
}

/**
 * @typedef {z.infer<typeof personalAppendIntent>} PersonalAppendIntent
 * @typedef {(intent: Readonly<PersonalAppendIntent>) => Promise<boolean>} AuthorizePersonalAppend
 * @typedef {import('mongoose').FilterQuery<import('mongoose').InferSchemaType<typeof GitHubSyncRefUpdateLedgers.schema>>} RefLedgerFilter
 * @typedef {import('mongoose').UpdateQuery<import('mongoose').InferSchemaType<typeof GitHubSyncRefUpdateLedgers.schema>>} RefLedgerUpdate
 */

/** @param {PersonalAppendIntent} input */
function personalAppendContext(input) {
  const parsed = personalAppendIntent.safeParse(input)
  if (
    !parsed.success ||
    parsed.data.intendedVersion <= parsed.data.expectedVersion ||
    parsed.data.expectedTreeOid.length !== parsed.data.expectedHead.length ||
    (parsed.data.storedRepoId != null &&
      parsed.data.storedRepoId !== parsed.data.repoId)
  )
    throw new OError('Invalid personal GitHub append intent', { status: 400 })

  const intent = Object.freeze(parsed.data)
  const {
    projectId,
    linkId,
    attemptId,
    repoId,
    defaultBranchName,
    ...evidence
  } = intent
  const intentDigest = createHash('sha256')
    .update(JSON.stringify(['github-personal-append-v1', intent]))
    .digest('hex')
  return {
    intent,
    project: normalizeQuery({
      projectId,
      _id: linkId,
      ...personalLinkBinding(intent),
      lastSyncCommit: intent.expectedHead,
      lastSyncVersion: intent.expectedVersion,
      mergeStatus: 'clean',
      unmergedBranchName: null,
      unmergedBranchHead: null,
      conflictVersion: null,
      pendingPull: { $exists: false },
      personalMergeId: attemptId,
    }),
    ledger: {
      ...refLedgerKey(repoId, `refs/heads/${defaultBranchName}`),
      pending: { $exists: false },
      'personal.projectId': projectId,
      'personal.linkId': linkId,
      'personal.attemptId': attemptId,
    },
    evidence,
    intentDigest,
  }
}

/**
 * The caller owns the project and acting credential leases. It supplies a
 * fresh authorization check on the exact intent before the transaction and
 * before commit. The caller can send one bounded request after a confirmed
 * dispatch transition and an immediate recheck of those same leases.
 * @param {ReturnType<typeof personalAppendContext>} context
 * @param {AuthorizePersonalAppend} authorize
 * @param {RefLedgerFilter} prior
 * @param {RefLedgerUpdate} change
 */
async function writePersonalAppend(context, authorize, prior, change) {
  const { intent, project, ledger } = context
  if ((await authorize(intent)) !== true) return false
  return withPersonalMergeTransaction(
    async options => {
      const owned = await GitHubSyncProjectStates.exists(project)
        .session(options.session)
        .maxTimeMS(options.maxTimeMS)
      if (!owned) return false
      const changed = await GitHubSyncRefUpdateLedgers.updateOne(
        { ...ledger, ...prior },
        change,
        options
      )
      return changed.acknowledged && changed.modifiedCount === 1
    },
    () => authorize(intent)
  )
}

/**
 * @typedef {{intent: Readonly<PersonalAppendIntent>, phase: 'prepared' | 'dispatching' | 'verified', commitOid?: string}} PersonalAppendRecovery
 * @typedef {Pick<NonNullable<Awaited<ReturnType<typeof getProjectState>>>, '_id' | 'repoFullName' | 'repoId' | 'defaultBranchName' | 'personalMergeId' | 'lastSyncCommit' | 'lastSyncVersion' | 'mergeStatus' | 'pendingPull'>} PersonalAppendLink
 */

/**
 * Resolve a journal only by its local link and claim. A legacy link can lack
 * a numeric repository ID, so recovery discovery stays entirely local.
 * @param {string} projectId
 * @param {PersonalAppendLink} link
 * @returns {Promise<PersonalAppendRecovery | null>}
 */
async function readPersonalAppendRecovery(projectId, link) {
  const linkId = link._id.toString()
  const attempt = z.uuid().safeParse(link.personalMergeId)
  const branch = link.defaultBranchName
  if (
    !objectId.safeParse(projectId).success ||
    !objectId.safeParse(linkId).success ||
    !attempt.success ||
    !branch ||
    link.mergeStatus !== 'clean' ||
    Object.hasOwn(link, 'pendingPull')
  )
    return null
  const ref = `refs/heads/${branch}`
  if (!fullRef.safeParse(ref).success) return null

  const rows = await GitHubSyncRefUpdateLedgers.find({
    ...(link.repoId == null ? { ref } : refLedgerKey(link.repoId, ref)),
    'personal.projectId': projectId,
    'personal.linkId': linkId,
    'personal.attemptId': attempt.data,
    'personal.append': { $exists: true },
    pending: { $exists: false },
  })
    .read('primary')
    .readConcern('majority')
    .lean()
    .maxTimeMS(3_000)
    .limit(2)
  if (rows.length !== 1) return null

  const [row] = rows
  const entry = row.personal
  if (
    !entry?.append ||
    entry.projectId !== projectId ||
    entry.linkId !== linkId ||
    entry.attemptId !== attempt.data ||
    row.ref !== ref ||
    Object.hasOwn(row, 'pending')
  )
    return null

  const { phase, commitOid, intentDigest, ...evidence } = entry.append
  const parsed = personalAppendIntent.safeParse({
    ...evidence,
    projectId,
    linkId,
    attemptId: attempt.data,
    repoId: row.repoId,
    defaultBranchName: branch,
  })
  if (
    !parsed.success ||
    row._id !== refLedgerKey(row.repoId, ref)._id ||
    parsed.data.repoFullName !== link.repoFullName ||
    parsed.data.storedRepoId !== link.repoId ||
    parsed.data.expectedHead !== link.lastSyncCommit ||
    parsed.data.expectedVersion !== link.lastSyncVersion
  )
    return null

  try {
    const { intent, intentDigest: expectedDigest } = personalAppendContext(
      parsed.data
    )
    if (intentDigest !== expectedDigest) return null
    if (phase === 'verified' && typeof commitOid === 'string') {
      validatePersonalAppendCommit(intent, commitOid)
      return { intent, phase, commitOid }
    }
    if (
      (phase === 'prepared' || phase === 'dispatching') &&
      !Object.hasOwn(entry.append, 'commitOid')
    )
      return { intent, phase }
  } catch {
    return null
  }
  return null
}

/** @param {PersonalAppendIntent} input @param {AuthorizePersonalAppend} authorize */
function preparePersonalAppend(input, authorize) {
  const context = personalAppendContext(input)
  const { evidence, intentDigest } = context
  return writePersonalAppend(
    context,
    authorize,
    {
      'personal.append': { $exists: false },
      'lastPersonalAppendOutcome.attemptId': { $ne: context.intent.attemptId },
    },
    {
      $set: {
        'personal.append': { ...evidence, intentDigest, phase: 'prepared' },
      },
    }
  )
}

/** @param {PersonalAppendIntent} input @param {AuthorizePersonalAppend} authorize */
function beginPersonalAppend(input, authorize) {
  const context = personalAppendContext(input)
  return writePersonalAppend(
    context,
    authorize,
    {
      'personal.append.intentDigest': context.intentDigest,
      'personal.append.phase': 'prepared',
      'personal.append.commitOid': { $exists: false },
    },
    { $set: { 'personal.append.phase': 'dispatching' } }
  )
}

/** @param {PersonalAppendIntent} intent @param {string} commitOid */
function validatePersonalAppendCommit(intent, commitOid) {
  if (
    !sha.safeParse(commitOid).success ||
    commitOid.length !== intent.expectedHead.length ||
    commitOid === intent.expectedHead
  )
    throw new OError('Invalid personal GitHub append commit', { status: 400 })
}

/**
 * Persist a provider result that the caller has verified independently.
 * @param {PersonalAppendIntent} input
 * @param {string} commitOid
 * @param {AuthorizePersonalAppend} authorize
 */
function verifyPersonalAppend(input, commitOid, authorize) {
  const context = personalAppendContext(input)
  validatePersonalAppendCommit(context.intent, commitOid)
  return writePersonalAppend(
    context,
    authorize,
    {
      'personal.append.intentDigest': context.intentDigest,
      'personal.append.phase': 'dispatching',
      'personal.append.commitOid': { $exists: false },
    },
    {
      $set: {
        'personal.append.phase': 'verified',
        'personal.append.commitOid': commitOid,
      },
    }
  )
}

/**
 * @param {ReturnType<typeof personalAppendContext>} context
 * @param {string | null} commitOid
 * @param {AuthorizePersonalAppend} authorize
 * @param {'dispatching' | 'verified'} [observedPhase]
 */
async function settlePersonalAppend(
  context,
  commitOid,
  authorize,
  observedPhase
) {
  const { intent, project, ledger, intentDigest } = context
  if ((await authorize(intent)) !== true) return false
  const { projectId, linkId, attemptId } = intent
  const checkpoint =
    commitOid === null
      ? {}
      : {
          $set: {
            lastSyncCommit: commitOid,
            lastSyncVersion: intent.intendedVersion,
          },
        }
  return withPersonalMergeTransaction(
    async options => {
      const link = await GitHubSyncProjectStates.updateOne(
        project,
        {
          ...checkpoint,
          $unset: { personalMergeId: '' },
        },
        options
      )
      if (!link.acknowledged || link.modifiedCount !== 1) return false
      const saved = await GitHubSyncRefUpdateLedgers.updateOne(
        {
          ...ledger,
          'personal.append.intentDigest': intentDigest,
          'personal.append.phase':
            observedPhase ?? (commitOid === null ? 'prepared' : 'verified'),
          'personal.append.commitOid':
            observedPhase === 'dispatching'
              ? { $exists: false }
              : (commitOid ?? { $exists: false }),
        },
        {
          $set: {
            lastPersonalAppendOutcome: {
              projectId,
              linkId,
              attemptId,
              intentDigest,
              outcome: observedPhase
                ? 'effect-observed'
                : commitOid === null
                  ? 'not-dispatched'
                  : 'confirmed',
              ...(commitOid !== null && { commitOid }),
              finishedAt: new Date(),
            },
          },
          $unset: { personal: '' },
        },
        options
      )
      return saved.acknowledged && saved.modifiedCount === 1
    },
    () => authorize(intent)
  )
}

/** @param {PersonalAppendIntent} input @param {string} commitOid @param {AuthorizePersonalAppend} authorize */
function finishPersonalAppend(input, commitOid, authorize) {
  const context = personalAppendContext(input)
  validatePersonalAppendCommit(context.intent, commitOid)
  return settlePersonalAppend(context, commitOid, authorize)
}

/**
 * The receipt distinguishes observed effect from a confirmed provider response.
 * @param {PersonalAppendIntent} input
 * @param {'dispatching' | 'verified'} phase
 * @param {string} commitOid
 * @param {AuthorizePersonalAppend} authorize
 */
function settleObservedPersonalAppend(input, phase, commitOid, authorize) {
  if (phase !== 'dispatching' && phase !== 'verified')
    throw new OError('Invalid personal GitHub append recovery phase', {
      status: 400,
    })
  const context = personalAppendContext(input)
  validatePersonalAppendCommit(context.intent, commitOid)
  return settlePersonalAppend(context, commitOid, authorize, phase)
}

/** @param {PersonalAppendIntent} input @param {AuthorizePersonalAppend} authorize */
function retirePreparedPersonalAppend(input, authorize) {
  return settlePersonalAppend(personalAppendContext(input), null, authorize)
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
const personalAppendIntent = z.strictObject({
  projectId: objectId,
  linkId: objectId,
  attemptId: z.uuid(),
  repoId: z.number().int().positive(),
  repoFullName: z
    .string()
    .max(140)
    .refine(name => repositoryRoute(name) !== null),
  defaultBranchName: z
    .string()
    .refine(branch => fullRef.safeParse(`refs/heads/${branch}`).success),
  storedRepoId: z.number().int().positive().nullish(),
  repositoryNodeId,
  refNodeId: repositoryNodeId,
  ownerId: objectId,
  ownershipRevision: z.uuid().nullable(),
  actorId: objectId,
  connectionGeneration: z.uuid(),
  expectedHead: sha,
  expectedVersion: z.number().int().nonnegative(),
  intendedVersion: z.number().int().positive(),
  expectedTreeOid: sha,
  snapshotDigest: z.string().regex(/^[a-f0-9]{64}$/),
})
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
  claimStructuralPull,
  advanceStructuralPull,
  matchesStructuralPullState,
  finishStructuralPull,
  abortPreparedStructuralPull,
  advanceStructuralPullRecovery,
  matchesStructuralPullRecoveryState,
  finishStructuralPullRecovery,
  appendStructuralPullOwnerResume,
  advanceStructuralPullOwnerResume,
  matchesStructuralPullOwnerResumeState,
  finishStructuralPullOwnerResume,
  removeProjectState,
  claimPersonalMerge,
  updatePersonalMergeCheckpoint,
  releasePersonalMerge,
  preparePersonalAppend,
  beginPersonalAppend,
  verifyPersonalAppend,
  finishPersonalAppend,
  readPersonalAppendRecovery,
  settleObservedPersonalAppend,
  retirePreparedPersonalAppend,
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

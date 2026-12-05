// @ts-check
import OError from '@overleaf/o-error'
import Settings from '@overleaf/settings'
import logger from '@overleaf/logger'
import { z } from 'zod'

import ProjectGetter from '../../../../app/src/Features/Project/ProjectGetter.mjs'
import { legacyBindingSelection } from './GitHubLegacyRepositoryBinding.mjs'
import GitHubProjectDelegation from './GitHubProjectDelegation.mjs'
import GitHubSyncHandler from './GitHubSyncHandler.mjs'
import { PermissionDeniedError } from './GitSyncErrors.mjs'
import SyncStateManager from './SyncStateManager.mjs'
import TokenManager from './TokenManager.mjs'

const revision = z.uuid()
const recoverBody = z.strictObject({
  direction: z.enum(['incoming', 'outgoing', 'mixed']),
  attemptId: z.uuid(),
  expectedRevision: revision,
})
const structuralResumeBody = z.strictObject({
  direction: z.literal('structural-resume'),
  attemptId: z.uuid(),
  expectedRevision: revision,
  linkId: z.string().regex(/^[0-9a-f]{24}$/),
  prefixDigest: z.string().regex(/^[0-9a-f]{64}$/),
})
const personalRecoverBody = z.strictObject({
  direction: z.literal('personal-append'),
  attemptId: z.uuid(),
  linkId: z.string().regex(/^[0-9a-f]{24}$/),
})
const expectedRevision = z.strictObject({
  expectedRevision: revision.nullable(),
})
const enableBody = expectedRevision.extend({
  editorIds: z.array(z.string().regex(/^[0-9a-f]{24}$/)).min(1),
})
const delegated = z.strictObject({ mode: z.literal('delegated'), revision })
const selection = z.union([
  z.strictObject({ mode: z.literal('personal').optional() }),
  delegated,
])

/** @typedef {z.infer<typeof selection>} Selection */
/** @typedef {z.infer<typeof delegated>} DelegatedSelection */
/** @typedef {import('./GitHubProjectDelegation.mjs').AuthorizedInstallation} AuthorizedInstallation */
/** @typedef {Pick<import('./GitHubAppInstallationClient.mjs').GitHubAppInstallationClient, 'verifyRepositoryInstallation' | 'mintToken'>} InstallationClient */
/** @typedef {<T>(operation: (token: string, scope: AuthorizedInstallation) => Promise<T>) => Promise<T>} CredentialRunner */
/** @typedef {NonNullable<Awaited<ReturnType<typeof SyncStateManager.getProjectState>>>} Link */

/** @type {InstallationClient | undefined} */
let installationClient

/** @param {InstallationClient | undefined} client */
function configureInstallationClient(client) {
  installationClient = client
}

function requireFeature() {
  if (Settings.githubSync?.projectDelegationEnabled !== true)
    throw new OError('GitHub project delegation is unavailable', {
      status: 404,
    })
}

function isEnabled() {
  return (
    Settings.githubSync?.projectDelegationEnabled === true &&
    !!installationClient
  )
}

function requireClient() {
  requireFeature()
  if (!installationClient)
    throw new OError('GitHub project delegation is unavailable', {
      status: 404,
    })
  return installationClient
}

function requireWrites() {
  requireFeature()
  if (Settings.githubSync?.projectDelegationWritesEnabled !== true)
    throw new OError('Delegated GitHub writes are unavailable', { status: 501 })
}

/** @param {string} revision @returns {{revision: string, cleanWrites?: true}} */
function delegatedCapability(revision) {
  return Settings.githubSync?.projectDelegationWritesEnabled === true
    ? { revision, cleanWrites: true }
    : { revision }
}

/** @param {unknown} mode @param {unknown} revision */
function parseSelection(mode, revision) {
  const raw = {
    ...(mode === undefined ? {} : { mode }),
    ...(revision === undefined ? {} : { revision }),
  }
  const parsed = selection.safeParse(raw)
  if (!parsed.success)
    throw new OError('Invalid GitHub sync mode or delegation revision', {
      status: 400,
    })
  if (parsed.data.mode === 'delegated') requireClient()
  return parsed.data
}

/** @param {string} projectId @param {string} actorId */
async function ownedProject(projectId, actorId) {
  const project = await ProjectGetter.promises.getProject(projectId, {
    owner_ref: 1,
    ownershipRevision: 1,
    namedEditorGenerations: 1,
  })
  return project?.owner_ref?.toString() === actorId ? project : null
}

/**
 * @param {Link | null} link
 * @returns {link is Link & {repoId: number, defaultBranchName: string}}
 */
function hasRepositoryBinding(link) {
  return (
    typeof link?.repoId === 'number' &&
    Number.isSafeInteger(link.repoId) &&
    link.repoId > 0 &&
    typeof link.defaultBranchName === 'string' &&
    link.defaultBranchName.length > 0
  )
}

/** @param {Link} link */
function repositoryOf(link) {
  return {
    repoId: link.repoId,
    repoFullName: link.repoFullName,
    defaultBranchName: link.defaultBranchName,
  }
}

/** @param {Link} link */
function publicState(link) {
  return {
    repoFullName: link.repoFullName,
    mergeStatus: link.mergeStatus,
    unmergedBranchName: link.unmergedBranchName,
  }
}

/** @param {string} projectId @param {string} editorId @param {string} expectedRevision */
function authorize(projectId, editorId, expectedRevision) {
  return { projectId: projectId.toLowerCase(), editorId, expectedRevision }
}

/**
 * @param {string} projectId
 * @param {string} actorId
 * @param {Link | null} link
 * @param {boolean} hasIndependentAction
 */
async function personalState(projectId, actorId, link, hasIndependentAction) {
  try {
    const connected = await GitHubSyncHandler.getGitConnState(actorId)
    const state =
      connected || !link
        ? await GitHubSyncHandler.getProjectState(actorId, projectId)
        : { mergeStatus: 'need-permission' }
    const personal = connected
      ? state.mergeStatus === 'need-permission'
        ? 'no-permission'
        : 'ready'
      : (await TokenManager.getConnectionGeneration(actorId))
        ? 'no-permission'
        : 'connect'
    return { state, personal }
  } catch (error) {
    if (!link || !hasIndependentAction) throw error
    // Personal provider availability must not hide an independent local action.
    // Only an explicit delegated request can choose an installation token.
    logger.warn({ projectId }, 'Cannot verify personal GitHub sync capability')
    return {
      state: { mergeStatus: 'need-permission' },
      personal: 'no-permission',
    }
  }
}

/** @param {string} projectId @param {string} actorId @param {Selection} requested */
async function state(projectId, actorId, requested) {
  requireFeature()
  const link = await SyncStateManager.getProjectState(projectId)
  const isOwner =
    link &&
    (isEnabled() || link.delegation || link.personalMergeId) &&
    (await ownedProject(projectId, actorId))
  const canManage = isOwner && (isEnabled() || link.delegation)
  const personalRecovery =
    isOwner &&
    link &&
    (await personalAppendRecoveryItem(projectId, actorId, link).catch(() => {
      logger.warn(
        { projectId },
        'Cannot discover personal GitHub append recovery'
      )
      return null
    }))
      ? { personalAppendRecovery: /** @type {const} */ (true) }
      : {}
  const manage =
    canManage && hasRepositoryBinding(link)
      ? {
          revision: link.delegationRevision ?? null,
          editorIds: link.delegation?.editorIds ?? [],
          ...(Settings.githubSync?.projectDelegationWritesEnabled === true
            ? { mixedRecovery: /** @type {const} */ (true) }
            : {}),
        }
      : null
  if (requested.mode === 'delegated') {
    requireClient()
    if (!link || link.delegationRevision !== requested.revision) {
      throw new PermissionDeniedError(
        'GitHub project delegation is unavailable',
        {
          status: 403,
        }
      )
    }
    await GitHubProjectDelegation.runAuthorized(
      authorize(projectId, actorId, requested.revision),
      async () => undefined
    )
    return {
      ...publicState(link),
      capability: {
        personal: 'unchecked',
        delegated: delegatedCapability(requested.revision),
        manage,
        ...personalRecovery,
      },
    }
  }

  /** @type {ReturnType<typeof delegatedCapability> | null} */
  let capability = null
  if (isEnabled() && link?.delegation && link.delegationRevision) {
    try {
      capability = await GitHubProjectDelegation.runAuthorized(
        authorize(projectId, actorId, link.delegationRevision),
        async scope => delegatedCapability(scope.revision)
      )
    } catch (error) {
      if (!(error instanceof PermissionDeniedError)) throw error
    }
  }
  const { state, personal } = await personalState(
    projectId,
    actorId,
    link,
    !!(
      capability ||
      manage?.revision ||
      personalRecovery.personalAppendRecovery
    )
  )
  const selectedState =
    link && capability && personal !== 'ready' ? publicState(link) : state
  if (
    isEnabled() &&
    canManage &&
    personal === 'ready' &&
    link &&
    link.repoId === undefined &&
    link.delegation === undefined
  ) {
    const legacyBinding = legacyBindingSelection.safeParse({
      linkId: link._id.toString(),
      repoFullName: link.repoFullName,
      defaultBranchName: link.defaultBranchName,
      lastSyncCommit: link.lastSyncCommit,
      expectedRevision: link.delegationRevision ?? null,
    })
    if (
      legacyBinding.success &&
      revision.safeParse(await TokenManager.getConnectionGeneration(actorId))
        .success
    ) {
      return {
        ...selectedState,
        capability: {
          personal,
          delegated: capability,
          ...personalRecovery,
          manage: {
            revision: legacyBinding.data.expectedRevision,
            editorIds: [],
            legacyBinding: legacyBinding.data,
          },
        },
      }
    }
  }
  return {
    ...selectedState,
    capability: {
      personal,
      delegated: capability,
      manage,
      ...personalRecovery,
    },
  }
}

/** @param {string} projectId @param {string} ownerId @param {unknown} body */
async function bindLegacyRepository(projectId, ownerId, body) {
  requireClient()
  const input = legacyBindingSelection.safeParse(body)
  if (!input.success)
    throw new OError('Invalid GitHub legacy repository binding', {
      status: 400,
    })
  return GitHubProjectDelegation.bindLegacyRepository({
    ...input.data,
    projectId: projectId.toLowerCase(),
    ownerId,
  })
}

/** @param {string} projectId @param {string} ownerId @param {unknown} body */
async function enable(projectId, ownerId, body) {
  const client = requireClient()
  const input = enableBody.safeParse(body)
  if (!input.success)
    throw new OError('Invalid GitHub delegation configuration', { status: 400 })
  const project = await ownedProject(projectId, ownerId)
  if (!project)
    throw new PermissionDeniedError(
      'Only the project owner can configure GitHub delegation',
      { status: 403 }
    )
  const link = await SyncStateManager.getProjectState(projectId)
  if (
    !hasRepositoryBinding(link) ||
    (link.delegationRevision ?? null) !== input.data.expectedRevision
  )
    throw new OError('GitHub project link or delegation revision changed', {
      status: 409,
    })
  const connectionGeneration =
    await TokenManager.getConnectionGeneration(ownerId)
  if (!connectionGeneration)
    throw new PermissionDeniedError('The project owner must connect GitHub', {
      status: 403,
    })
  const installation = await client.verifyRepositoryInstallation(
    repositoryOf(link)
  )
  const revision = await GitHubProjectDelegation.enable({
    projectId: projectId.toLowerCase(),
    ownerId,
    ...input.data,
    expectedAuthority: {
      linkId: link._id.toString(),
      ownershipRevision: project.ownershipRevision ?? null,
      connectionGeneration,
      editorGenerations: Object.fromEntries(
        input.data.editorIds.map(id => [
          id,
          project.namedEditorGenerations?.[id] ?? null,
        ])
      ),
    },
    installation,
  })
  logger.info(
    { projectId, ownerId, revision, repoId: installation.repoId },
    'GitHub project delegation enabled'
  )
  return revision
}

/** @param {string} projectId @param {string} ownerId @param {unknown} body */
async function revoke(projectId, ownerId, body) {
  requireFeature()
  const input = expectedRevision.safeParse(body)
  if (!input.success)
    throw new OError('Invalid GitHub delegation revision', { status: 400 })
  const revision = await GitHubProjectDelegation.revoke({
    projectId: projectId.toLowerCase(),
    ownerId,
    ...input.data,
  })
  logger.info(
    { projectId, ownerId, revision },
    'GitHub project delegation revoked'
  )
  return revision
}

/**
 * @param {string} projectId
 * @param {string} editorId
 * @param {DelegatedSelection} requested
 * @returns {CredentialRunner}
 */
function readCredentialRunner(projectId, editorId, requested) {
  return async operation => {
    const authority = authorize(projectId, editorId, requested.revision)
    const scope = await GitHubProjectDelegation.runAuthorized(
      authority,
      async scope => scope
    )
    const client = requireClient()
    const current = await client.verifyRepositoryInstallation({
      repoId: scope.repoId,
      repoFullName: scope.repoFullName,
      defaultBranchName: scope.defaultBranchName,
    })
    if (
      current.installationId !== scope.installationId ||
      current.repoId !== scope.repoId ||
      current.repoFullName !== scope.repoFullName ||
      current.defaultBranchName !== scope.defaultBranchName
    ) {
      throw new OError('GitHub project installation changed', { status: 409 })
    }
    const grant = await client.mintToken({
      repositoryId: scope.repoId,
      installationId: scope.installationId,
      contents: 'read',
    })
    const result = await operation(grant.getAccessToken(), scope)
    // Reads can span provider latency. Recheck local authority before releasing
    // repository details, without holding the project or owner lock over I/O.
    return GitHubProjectDelegation.runAuthorized(authority, async () => {
      requireClient()
      return result
    })
  }
}

/**
 * @param {string} projectId @param {string} editorId @param {DelegatedSelection} selected
 * @param {unknown} message @param {unknown} claimConflictIsResolved
 */
async function syncClean(
  projectId,
  editorId,
  selected,
  message,
  claimConflictIsResolved
) {
  requireWrites()
  const client = requireClient()
  const { runDelegatedCleanSync } =
    await import('./GitHubDelegatedCleanSync.mjs')
  return runDelegatedCleanSync(client, {
    ...authorize(projectId, editorId, selected.revision),
    mode: 'delegated',
    message,
    claimConflictIsResolved,
  })
}

/** @param {string} projectId @param {string} ownerId */
async function ownerRecoveryLink(projectId, ownerId) {
  if (!(await ownedProject(projectId, ownerId)))
    throw new PermissionDeniedError(
      'Only the project owner can recover GitHub sync',
      { status: 403 }
    )
  return SyncStateManager.getProjectState(projectId)
}

/** @param {string} projectId @param {string} ownerId @param {Link} link */
async function personalAppendRecoveryItem(projectId, ownerId, link) {
  const attemptId = z.uuid().safeParse(link.personalMergeId)
  if (!attemptId.success) return null
  const journal = await SyncStateManager.readPersonalAppendRecovery(
    projectId.toLowerCase(),
    link
  )
  if (!journal || journal.intent.ownerId !== ownerId) return null
  const project = await ProjectGetter.promises.getProject(projectId, {
    owner_ref: 1,
    ownershipRevision: 1,
  })
  if (
    project?.owner_ref?.toString() !== ownerId ||
    (project.ownershipRevision ?? null) !== journal.intent.ownershipRevision
  )
    return null
  return {
    direction: /** @type {const} */ ('personal-append'),
    attemptId: attemptId.data,
    linkId: link._id.toString(),
  }
}

/**
 * The owner-only GET exposes a bounded advisory status, not authority to
 * dispatch the next ticket. The worker repeats every proof under its locks.
 * @param {string} projectId @param {string} ownerId @param {Link} link
 * @param {string} currentRevision
 */
async function structuralRecoveryItem(
  projectId,
  ownerId,
  link,
  currentRevision
) {
  const pending = link.pendingPull
  if (
    !pending ||
    Object.hasOwn(pending, 'mixed') ||
    Object.hasOwn(pending, 'recovery') ||
    Object.hasOwn(pending, 'verified') ||
    !pending.structural ||
    !z.date().safeParse(pending.startedAt).success
  )
    return null
  const {
    readScheduledStructuralPullJournal,
    scheduledStructuralPullPrefixDigest,
  } = await import('./GitHubStructuralPullScheduleEvidence.mjs')
  const journal = readScheduledStructuralPullJournal(pending.structural)
  if (!journal) return null
  const { intent } = journal
  const { scope, plan, grant } = intent
  const linkId = link._id.toString()
  if (
    intent.projectId !== projectId ||
    intent.linkId !== linkId ||
    intent.attemptId !== pending.attemptId ||
    intent.editorId !== pending.editorId ||
    plan.checkpoint.remoteCommit !== pending.remoteCommit ||
    scope.repoId !== link.repoId ||
    scope.repoFullName !== link.repoFullName ||
    scope.defaultBranchName !== link.defaultBranchName ||
    plan.checkpoint.baseCommit !== link.lastSyncCommit ||
    plan.checkpoint.baseVersion !== link.lastSyncVersion
  )
    return null
  const prefixDigest = scheduledStructuralPullPrefixDigest(journal)
  if (!prefixDigest) return null
  const dispatchedCount = journal.dispatches.length
  const verifiedCount = journal.dispatches.filter(item => item.verified).length
  const totalCount = plan.steps.length
  const remainingCount = totalCount - dispatchedCount
  const pendingTicket = dispatchedCount !== verifiedCount
  const storedGrant = link.delegation
  let canResume = false
  if (
    Settings.githubSync?.projectDelegationStructuralPullEnabled === true &&
    isEnabled() &&
    !journal.verified &&
    verifiedCount > 0 &&
    !pendingTicket &&
    remainingCount > 0 &&
    scope.revision === currentRevision &&
    grant.ownerId === ownerId &&
    storedGrant?.ownerId === ownerId &&
    storedGrant.connectionGeneration === grant.connectionGeneration &&
    (storedGrant.ownershipRevision ?? null) === grant.ownershipRevision &&
    storedGrant.repoId === scope.repoId &&
    storedGrant.repoFullName === scope.repoFullName &&
    storedGrant.defaultBranchName === scope.defaultBranchName &&
    storedGrant.installationId === scope.installationId &&
    storedGrant.editorIds?.includes(intent.editorId) &&
    link.mergeStatus === 'clean' &&
    !Object.hasOwn(link, 'personalMergeId') &&
    link.unmergedBranchName == null &&
    link.unmergedBranchHead == null &&
    link.conflictVersion == null
  ) {
    // Local generation checks are advisory and never require a provider call.
    // If they are unavailable, retain the ordinary observation action only.
    try {
      const project = await ownedProject(projectId, ownerId)
      canResume =
        !!project &&
        (project.ownershipRevision ?? null) === grant.ownershipRevision &&
        (await TokenManager.getConnectionGeneration(ownerId)) ===
          grant.connectionGeneration
    } catch {
      canResume = false
    }
  }
  return {
    attemptId: intent.attemptId,
    expectedRevision: currentRevision,
    linkId,
    intentDigest: journal.intentDigest,
    prefixDigest,
    verifiedCount,
    dispatchedCount,
    totalCount,
    remainingCount,
    pendingTicket,
    canResume,
  }
}

/** @param {string} projectId @param {string} ownerId */
async function recoveryState(projectId, ownerId) {
  requireFeature()
  projectId = projectId.toLowerCase()
  const link = await ownerRecoveryLink(projectId, ownerId)
  /** @type {(z.infer<typeof recoverBody> | z.infer<typeof personalRecoverBody>)[]} */
  const attempts = []
  const item =
    link && (await personalAppendRecoveryItem(projectId, ownerId, link))
  if (item) attempts.push(item)
  const currentRevision = revision.safeParse(link?.delegationRevision)
  if (
    Settings.githubSync?.projectDelegationWritesEnabled !== true ||
    !currentRevision.success ||
    !link
  )
    return {
      attempts,
      personalSyncInFlight: !!link && Object.hasOwn(link, 'personalMergeId'),
    }

  const incoming = z.uuid().safeParse(link.pendingPull?.attemptId)
  const structural = incoming.success
    ? await structuralRecoveryItem(
        projectId,
        ownerId,
        link,
        currentRevision.data
      )
    : null
  if (incoming.success) {
    attempts.push({
      direction: Object.hasOwn(link.pendingPull ?? {}, 'mixed')
        ? 'mixed'
        : 'incoming',
      attemptId: incoming.data,
      expectedRevision: currentRevision.data,
    })
  }
  if (hasRepositoryBinding(link)) {
    const ledger = await SyncStateManager.getRefUpdateLedger(
      link.repoId,
      `refs/heads/${link.defaultBranchName}`
    )
    const outgoing = ledger?.pending
    const attempt = z.uuid().safeParse(outgoing?.attemptId)
    if (
      attempt.success &&
      outgoing &&
      !Object.hasOwn(outgoing, 'mixedIntentDigest') &&
      outgoing.projectId === projectId &&
      outgoing.linkId === link._id.toString()
    ) {
      attempts.push({
        direction: 'outgoing',
        attemptId: attempt.data,
        expectedRevision: currentRevision.data,
      })
    }
  }
  return {
    attempts,
    ...(structural ? { structural } : {}),
    personalSyncInFlight: Object.hasOwn(link, 'personalMergeId'),
  }
}

/** @param {string} projectId @param {string} ownerId @param {unknown} body */
async function recover(projectId, ownerId, body) {
  requireFeature()
  const parsed = z
    .union([personalRecoverBody, structuralResumeBody, recoverBody])
    .safeParse(body)
  if (!parsed.success)
    throw new OError('Invalid GitHub recovery request', { status: 400 })
  projectId = projectId.toLowerCase()
  if (parsed.data.direction === 'personal-append') {
    const { linkId, attemptId } = parsed.data
    const link = await ownerRecoveryLink(projectId, ownerId)
    if (
      !link ||
      link._id.toString() !== linkId ||
      link.personalMergeId !== attemptId
    )
      return /** @type {const} */ ({
        outcome: 'unresolved',
        reason: 'attempt-changed',
      })
    const { recoverPersonalAppendAsOwner } =
      await import('./GitHubPersonalAppendRecovery.mjs')
    return recoverPersonalAppendAsOwner({
      projectId,
      ownerId,
      linkId,
      attemptId,
    })
  }

  if (Settings.githubSync?.projectDelegationWritesEnabled !== true)
    throw new OError('Delegated GitHub recovery is unavailable', {
      status: 404,
    })
  const { direction, attemptId, expectedRevision } = parsed.data
  const link = await ownerRecoveryLink(projectId, ownerId)
  if (
    !link ||
    link.delegationRevision !== expectedRevision ||
    (direction === 'mixed') !== Object.hasOwn(link.pendingPull ?? {}, 'mixed')
  )
    return /** @type {const} */ ({
      outcome: 'unresolved',
      reason: 'attempt-changed',
    })

  const input = { projectId, ownerId, attemptId, expectedRevision }
  if (direction === 'structural-resume') {
    const { linkId, prefixDigest } = parsed.data
    if (
      link._id.toString() !== linkId ||
      link.pendingPull?.attemptId !== attemptId
    )
      return /** @type {const} */ ({
        outcome: 'unresolved',
        reason: 'attempt-changed',
      })
    const current = await structuralRecoveryItem(
      projectId,
      ownerId,
      link,
      expectedRevision
    )
    if (!current || current.prefixDigest !== prefixDigest)
      return /** @type {const} */ ({
        outcome: 'unresolved',
        reason: 'attempt-changed',
      })
    if (!current.canResume)
      return /** @type {const} */ ({
        outcome: 'unresolved',
        reason:
          current.pendingTicket ||
          current.verifiedCount === 0 ||
          current.remainingCount === 0
            ? 'verification-missing'
            : 'attempt-changed',
      })
    const { resumeScheduledStructuralPull } =
      await import('./GitHubDelegatedStructuralPull.mjs')
    const { createGitHubAppSnapshotReader } =
      await import('./GitHubAppSnapshotReader.mjs')
    return resumeScheduledStructuralPull(
      { ...input, linkId, prefixDigest },
      createGitHubAppSnapshotReader(requireClient())
    )
  }
  if (direction === 'mixed') {
    if (link.pendingPull?.attemptId !== attemptId)
      return /** @type {const} */ ({
        outcome: 'unresolved',
        reason: 'attempt-changed',
      })
    const { recoverMixedOperationAsOwner } =
      await import('./GitHubDelegatedMixedRecovery.mjs')
    return recoverMixedOperationAsOwner(requireClient(), {
      ...input,
      linkId: link._id.toString(),
    })
  }
  if (direction === 'incoming') {
    const { recoverDelegatedPull } =
      await import('./GitHubDelegatedPullRecovery.mjs')
    const { createGitHubAppBranchReader } =
      await import('./GitHubAppSnapshotReader.mjs')
    return recoverDelegatedPull(
      input,
      createGitHubAppBranchReader(requireClient())
    )
  }
  const client = requireClient()
  const { settlePendingOutgoingRefAsOwner } =
    await import('./GitHubDelegatedRefRecovery.mjs')
  if (
    await settlePendingOutgoingRefAsOwner(client, {
      ...input,
      linkId: link._id.toString(),
    })
  )
    return /** @type {const} */ ({ outcome: 'settled' })
  return /** @type {const} */ ({
    outcome: 'unresolved',
    reason: 'proof-mismatch',
  })
}

export default {
  configureInstallationClient,
  parseSelection,
  state,
  enable,
  revoke,
  readCredentialRunner,
  syncClean,
  recoveryState,
  recover,
  bindLegacyRepository,
}

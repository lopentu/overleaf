// @ts-check
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { isDeepStrictEqual } from 'node:util'
import OError from '@overleaf/o-error'
import Settings from '@overleaf/settings'
import { z } from 'zod'

import PrivilegeLevels from '../../../../app/src/Features/Authorization/PrivilegeLevels.mjs'
import CollaboratorsGetter from '../../../../app/src/Features/Collaborators/CollaboratorsGetter.mjs'
import { namedEditorGenerationPath } from '../../../../app/src/Features/Collaborators/NamedEditorMembership.mjs'
import ProjectGetter from '../../../../app/src/Features/Project/ProjectGetter.mjs'
import LockManager from '../../../../app/src/infrastructure/LockManager.mjs'
import { Project } from '../../../../app/src/models/Project.mjs'
import {
  PermissionDeniedError,
  requireNoPendingPull,
  requireNoPersonalMerge,
} from './GitSyncErrors.mjs'
import api from './GitHubApiClient.mjs'
import { legacyBindingSelection } from './GitHubLegacyRepositoryBinding.mjs'
import SyncStateManager from './SyncStateManager.mjs'
import TokenManager from './TokenManager.mjs'

const { ProjectAccess } = CollaboratorsGetter
const syncLock = LockManager.withTimeout(300)
const objectId = z.string().regex(/^[0-9a-f]{24}$/)
const verifiedInstallation = z.strictObject({
  repoId: z.number().int().positive(),
  repoFullName: z.string().min(1),
  defaultBranchName: z.string().min(1),
  installationId: z.number().int().positive(),
})
const editorIds = z.array(objectId).min(1)
const ownerChange = z.strictObject({
  projectId: objectId,
  ownerId: objectId,
  expectedRevision: z.uuid().nullable(),
})
const legacyBindingRequest = legacyBindingSelection.extend({
  projectId: objectId,
  ownerId: objectId,
})
const ownershipRevisionSchema = z.uuid().nullable()
const membershipGeneration = z.uuid()
const personalAppendActor = z.strictObject({
  actorId: objectId,
  linkId: objectId,
  attemptId: z.uuid().optional(),
})
const personalAppendRecovery = z.strictObject({
  projectId: objectId,
  ownerId: objectId,
  linkId: objectId,
  attemptId: z.uuid(),
})
const enableRequest = ownerChange.extend({
  expectedAuthority: z.strictObject({
    linkId: objectId,
    ownershipRevision: ownershipRevisionSchema,
    connectionGeneration: z.uuid(),
    editorGenerations: z.record(objectId, membershipGeneration.nullable()),
  }),
  editorIds,
  installation: verifiedInstallation,
})
const dispatchRequest = z.strictObject({
  projectId: objectId,
  editorId: objectId,
  expectedRevision: z.uuid(),
})
const mutationDispatchRequest = dispatchRequest.extend({ linkId: objectId })
const ownerSettlementRequest = ownerChange.extend({
  expectedRevision: z.uuid(),
  linkId: objectId,
})
const storedGrant = verifiedInstallation.extend({
  ownerId: objectId,
  connectionGeneration: z.uuid(),
  ownershipRevision: ownershipRevisionSchema,
  editorIds,
  editorGenerations: z.record(objectId, membershipGeneration),
})

/** @typedef {NonNullable<Awaited<ReturnType<typeof SyncStateManager.getProjectState>>>} Link */
/** @typedef {z.infer<typeof verifiedInstallation> & { revision: string }} AuthorizedInstallation */

/** @typedef {z.infer<typeof storedGrant>} StoredGrant */
/** @typedef {import('../../../../app/src/infrastructure/LockManager.mjs').OwnedLease} OwnedLease */
/** @typedef {{project: OwnedLease, owner: OwnedLease, reauthorize: () => Promise<AuthorizedInstallation>}} MutationAuthority */
/** @typedef {Readonly<MutationAuthority & {binding: Readonly<z.infer<typeof mutationDispatchRequest>>}>} BoundMutationAuthority */
/** @typedef {Readonly<MutationAuthority & {binding: Readonly<z.infer<typeof ownerSettlementRequest>>}>} OwnerSettlementAuthority */
/** @typedef {z.infer<typeof personalAppendActor>} PersonalAppendActor */
/** @typedef {Readonly<Awaited<ReturnType<typeof readPersonalAppendProject>>['binding'] & {connectionGeneration: string}>} PersonalAppendBinding */
/** @typedef {Readonly<{binding: PersonalAppendBinding, assertOwned: (minimumMs: number, attemptId?: string) => Promise<number>}>} PersonalAppendAuthority */
/** @typedef {<T>(action: PersonalAppendActor, operation: (token: string, authority: PersonalAppendAuthority) => Promise<T>) => Promise<T>} WithPersonalAppendAuthority */
/** @typedef {(minimumMs: number) => Promise<Link>} ReauthorizePersonalAppendRecovery */
/** @typedef {<T>(operation: (token: string, reauthorize: ReauthorizePersonalAppendRecovery) => Promise<T>) => Promise<T>} WithRecoveryOwnerCredential */
/** @typedef {Readonly<{ownershipRevision: string | null, reauthorize: ReauthorizePersonalAppendRecovery, withOwnerCredential: WithRecoveryOwnerCredential}>} PersonalAppendRecoveryAuthority */

function permissionDenied() {
  return new PermissionDeniedError('GitHub project delegation is unavailable', {
    status: 403,
  })
}

/** @param {string} ownerId */
async function getOwnerToken(ownerId) {
  try {
    return await TokenManager.getUserToken(ownerId)
  } catch {
    throw permissionDenied()
  }
}

/** @param {string} token @param {z.infer<typeof verifiedInstallation>} repository */
async function requirePersonalRepositoryWrite(
  token,
  { repoId, repoFullName, defaultBranchName }
) {
  const writable = await api
    .hasRepositoryWritePermission(token, {
      repoId,
      repoFullName,
      defaultBranchName,
    })
    .catch(() => false)
  if (!writable) throw permissionDenied()
}

function changed() {
  return new OError('GitHub project delegation changed', { status: 409 })
}

/** @param {string} projectId */
async function currentProjectAccess(projectId) {
  // Route authorization may have already populated a request-local access cache.
  const project = await ProjectGetter.promises.getProject(projectId, {
    ...ProjectAccess.PROJECTION,
    ownershipRevision: 1,
    namedEditorGenerations: 1,
  })
  if (!project?.owner_ref) throw permissionDenied()
  const ownershipRevision = ownershipRevisionSchema.safeParse(
    project.ownershipRevision ?? null
  )
  if (!ownershipRevision.success) throw permissionDenied()
  return {
    access: new ProjectAccess(project),
    ownershipRevision: ownershipRevision.data,
    namedEditorGenerations: project.namedEditorGenerations ?? {},
  }
}

/** @param {InstanceType<typeof ProjectAccess>} access @param {string} userId */
function isNamedEditor(access, userId) {
  return (
    access.isUserInvitedReadWriteMember(userId) &&
    access.privilegeLevelForUser(userId) === PrivilegeLevels.READ_AND_WRITE
  )
}

/** @param {Pick<Link, 'repoId' | 'repoFullName' | 'defaultBranchName'>} link @param {z.infer<typeof verifiedInstallation>} binding */
function sameRepository(link, binding) {
  return (
    link.repoId === binding.repoId &&
    link.repoFullName === binding.repoFullName &&
    link.defaultBranchName === binding.defaultBranchName
  )
}

/** @param {z.infer<typeof ownerChange>} request */
async function currentOwnerLink({ projectId, ownerId, expectedRevision }) {
  const project = await currentProjectAccess(projectId)
  const { access } = project
  if (access.getOwnerId().toString() !== ownerId) {
    throw new PermissionDeniedError(
      'Only the project owner can configure GitHub delegation',
      { status: 403 }
    )
  }
  const link = await SyncStateManager.getProjectState(projectId)
  if (!link || (link.delegationRevision ?? null) !== expectedRevision)
    throw changed()
  return { ...project, link }
}

/**
 * Assign generations to pre-existing named collaborators when first selected.
 * The project lock orders supported role changes with the owner opt-in.
 * @param {{projectId: string, ownerId: string, ownershipRevision: string | null, editorIds: string[], namedEditorGenerations: Record<string, unknown>}} selection
 */
async function captureEditorGenerations(selection) {
  const {
    projectId,
    ownerId,
    ownershipRevision,
    editorIds,
    namedEditorGenerations,
  } = selection
  /** @type {Record<string, string>} */
  const captured = {}
  for (const editorId of editorIds) {
    const existing = namedEditorGenerations[editorId]
    if (existing !== undefined) {
      const parsed = membershipGeneration.safeParse(existing)
      if (!parsed.success) throw changed()
      captured[editorId] = parsed.data
      continue
    }
    const field = namedEditorGenerationPath(editorId)
    const generation = randomUUID()
    const result = await Project.updateOne(
      {
        _id: projectId,
        owner_ref: ownerId,
        ownershipRevision,
        collaberator_refs: editorId,
        [field]: { $exists: false },
      },
      { $set: { [field]: generation } },
      { writeConcern: { w: 'majority' } }
    ).exec()
    if (result.modifiedCount !== 1) throw changed()
    captured[editorId] = generation
  }
  return captured
}

/**
 * The caller supplies an installation tuple from an independently verified
 * server-side provider lookup, never from browser input.
 * @param {z.infer<typeof enableRequest>} request
 */
async function enable(request) {
  const parsed = enableRequest.safeParse(request)
  if (!parsed.success)
    throw new OError('Invalid GitHub delegation configuration', { status: 400 })
  const {
    projectId,
    ownerId,
    expectedRevision,
    expectedAuthority,
    editorIds,
    installation,
  } = parsed.data
  return syncLock.promises.runWithLock('gitSync', projectId, async () => {
    const currentAuthority = async () => {
      const { access, link, ownershipRevision, namedEditorGenerations } =
        await currentOwnerLink(parsed.data)
      if (
        link._id.toString() !== expectedAuthority.linkId ||
        ownershipRevision !== expectedAuthority.ownershipRevision ||
        editorIds.some(
          id =>
            (namedEditorGenerations[id] ?? null) !==
            expectedAuthority.editorGenerations[id]
        )
      )
        throw changed()
      if (
        new Set(editorIds).size !== editorIds.length ||
        !editorIds.every(id => isNamedEditor(access, id))
      ) {
        throw new OError('GitHub delegation requires current named editors', {
          status: 400,
        })
      }
      if (!sameRepository(link, installation)) {
        throw new OError(
          'GitHub delegation repository does not match the verified project link',
          { status: 409 }
        )
      }
      const connectionGeneration =
        await TokenManager.getConnectionGeneration(ownerId)
      if (connectionGeneration !== expectedAuthority.connectionGeneration)
        throw changed()
      return {
        link,
        connectionGeneration,
        ownershipRevision,
        namedEditorGenerations,
      }
    }
    await currentAuthority()
    // Token renewal acquires the credential lock internally.
    const token = await getOwnerToken(ownerId)
    return TokenManager.withCredentialLock(ownerId, async () => {
      await currentAuthority()
      await requirePersonalRepositoryWrite(token, installation)
      const {
        link,
        connectionGeneration,
        ownershipRevision,
        namedEditorGenerations,
      } = await currentAuthority()
      const grant = {
        ...installation,
        ownerId,
        connectionGeneration,
        ownershipRevision,
        editorIds,
        editorGenerations: await captureEditorGenerations({
          projectId,
          ownerId,
          ownershipRevision,
          editorIds,
          namedEditorGenerations,
        }),
      }
      const revision = randomUUID()
      if (
        !(await SyncStateManager.updateDelegation(
          projectId,
          link,
          expectedRevision,
          revision,
          grant
        ))
      )
        throw changed()
      return revision
    })
  })
}

/** @param {Link} link @param {z.infer<typeof legacyBindingRequest>} request */
function requireLegacyLink(link, request) {
  if (
    link._id.toString() !== request.linkId ||
    link.repoId !== undefined ||
    link.delegation !== undefined ||
    link.repoFullName !== request.repoFullName ||
    link.defaultBranchName !== request.defaultBranchName ||
    link.lastSyncCommit !== request.lastSyncCommit
  )
    throw changed()
}

/**
 * Owner-approved binding for an existing personal link. A successful action
 * establishes current provider identity and leaves any editor grant separate.
 * @param {unknown} input
 * @returns {Promise<number>}
 */
async function bindLegacyRepository(input) {
  const parsed = legacyBindingRequest.safeParse(input)
  if (!parsed.success)
    throw new OError('Invalid GitHub legacy repository binding', {
      status: 400,
    })
  const request = parsed.data
  const {
    projectId,
    ownerId,
    repoFullName,
    defaultBranchName,
    lastSyncCommit,
  } = request
  return syncLock.promises.runWithLease(
    'gitSync',
    projectId,
    /** @param {OwnedLease} project */ async project => {
      const before = await currentOwnerLink(request)
      requireLegacyLink(before.link, request)
      const generation = await TokenManager.getConnectionGeneration(ownerId)
      if (!z.uuid().safeParse(generation).success) throw permissionDenied()

      // Renewal acquires the credential lock itself.
      const token = await TokenManager.getUserToken(ownerId)
      return TokenManager.withCredentialLease(ownerId, async owner => {
        const recheck = async () => {
          const current = await currentOwnerLink(request)
          requireLegacyLink(current.link, request)
          if (
            current.ownershipRevision !== before.ownershipRevision ||
            (await TokenManager.getConnectionGeneration(ownerId)) !== generation
          )
            throw changed()
        }
        const assertHeldFor = async (/** @type {number} */ minimumMs) =>
          Promise.all([
            project.assertHeldFor(minimumMs),
            owner.assertHeldFor(minimumMs),
          ])

        await recheck()
        // Two bounded metadata reads and one bounded branch read.
        await assertHeldFor(35_000)
        const repoId = await api.verifyLegacyRepositoryBinding(
          token,
          repoFullName,
          defaultBranchName,
          lastSyncCommit
        )
        if (repoId === null)
          throw new OError(
            'GitHub repository and sync anchor could not be verified',
            {
              status: 409,
            }
          )

        await recheck()
        await assertHeldFor(10_000)
        if (
          !(await SyncStateManager.bindLegacyRepository(
            projectId,
            before.link,
            repoId
          ))
        )
          throw changed()
        return repoId
      })
    }
  )
}

/** @param {z.infer<typeof ownerChange>} request */
async function revoke(request) {
  const parsed = ownerChange.safeParse(request)
  if (!parsed.success)
    throw new OError('Invalid GitHub delegation revision', { status: 400 })
  const { projectId, expectedRevision } = parsed.data
  return syncLock.promises.runWithLock('gitSync', projectId, async () => {
    const { link } = await currentOwnerLink(parsed.data)
    const revision = randomUUID()
    if (
      !(await SyncStateManager.updateDelegation(
        projectId,
        link,
        expectedRevision,
        revision,
        null
      ))
    )
      throw changed()
    return revision
  })
}

/** @param {Pick<z.infer<typeof dispatchRequest>, 'projectId' | 'expectedRevision'>} request */
async function readDispatchGrant({ projectId, expectedRevision }) {
  const link = await SyncStateManager.getProjectState(projectId)
  const grant = storedGrant.safeParse(link?.delegation)
  if (
    !link ||
    !grant.success ||
    link.delegationRevision !== expectedRevision ||
    !sameRepository(link, grant.data)
  ) {
    throw permissionDenied()
  }
  return { link, grant: grant.data }
}

/** @param {z.infer<typeof dispatchRequest>} request @param {StoredGrant} grant */
async function authorizeEditor(
  { projectId, editorId, expectedRevision },
  grant
) {
  const {
    ownerId,
    editorIds,
    editorGenerations,
    connectionGeneration,
    ownershipRevision,
    ...installation
  } = grant
  const current = await currentProjectAccess(projectId)
  if (
    current.access.getOwnerId().toString() !== ownerId ||
    current.ownershipRevision !== ownershipRevision ||
    !editorIds.includes(editorId) ||
    !editorGenerations[editorId] ||
    current.namedEditorGenerations[editorId] !== editorGenerations[editorId] ||
    !isNamedEditor(current.access, editorId) ||
    (await TokenManager.getConnectionGeneration(ownerId)) !==
      connectionGeneration
  ) {
    throw permissionDenied()
  }
  return { ...installation, revision: expectedRevision }
}

/**
 * Keep the authorized dispatch under both locks. Operations passed here must
 * use this scope and must not acquire the project lock again.
 * @template T
 * @param {z.infer<typeof dispatchRequest>} request
 * @param {(scope: AuthorizedInstallation) => Promise<T>} operation
 * @returns {Promise<T>}
 */
async function runAuthorized(request, operation) {
  const parsed = dispatchRequest.safeParse(request)
  if (!parsed.success) throw permissionDenied()
  return syncLock.promises.runWithLock(
    'gitSync',
    parsed.data.projectId,
    async () => {
      const { grant } = await readDispatchGrant(parsed.data)
      return TokenManager.withCredentialLock(grant.ownerId, async () =>
        operation(await authorizeEditor(parsed.data, grant))
      )
    }
  )
}

/**
 * A single mutation must verify each held lease at its own dispatch boundary.
 * @template T
 * @param {z.infer<typeof mutationDispatchRequest>} request
 * @param {(scope: AuthorizedInstallation, leases: BoundMutationAuthority) => Promise<T>} operation
 * @returns {Promise<T>}
 */
async function runAuthorizedMutation(request, operation) {
  const parsed = mutationDispatchRequest.safeParse(request)
  if (!parsed.success) throw permissionDenied()
  const action = Object.freeze(parsed.data)
  return syncLock.promises.runWithLease(
    'gitSync',
    action.projectId,
    /** @param {OwnedLease} project */ async project => {
      const initial = await readDispatchGrant(action)
      requireNoPersonalMerge(initial.link)
      if (initial.link._id.toString() !== action.linkId)
        throw permissionDenied()
      const { ownerId, connectionGeneration } = initial.grant
      const reauthorize = async () => {
        const { link, grant } = await readDispatchGrant(action)
        requireNoPersonalMerge(link)
        if (
          link._id.toString() !== action.linkId ||
          grant.ownerId !== ownerId ||
          grant.connectionGeneration !== connectionGeneration
        )
          throw permissionDenied()
        return authorizeEditor(action, grant)
      }
      await reauthorize()
      // Token renewal acquires the credential lock internally.
      const token = await getOwnerToken(ownerId)
      return TokenManager.withCredentialLease(ownerId, async owner => {
        const scope = await reauthorize()
        // Repository metadata has a 10-second provider timeout.
        const budget = 10_250
        const deadlines = await Promise.all([
          project.assertHeldFor(budget),
          owner.assertHeldFor(budget),
        ])
        const deadline = Math.min(...deadlines)
        if (!(deadline - performance.now() >= budget)) throw permissionDenied()
        await requirePersonalRepositoryWrite(token, scope)
        const current = await reauthorize()
        if (
          !(deadline > performance.now()) ||
          !sameRepository(current, scope) ||
          current.installationId !== scope.installationId
        )
          throw permissionDenied()
        return operation(
          current,
          Object.freeze({ project, owner, reauthorize, binding: action })
        )
      })
    }
  )
}

/**
 * The original editor need not remain a member. Settlement requires the
 * exact current owner and the same live owner, link and connection epochs.
 * @template T
 * @param {z.infer<typeof ownerSettlementRequest>} request
 * @param {(scope: AuthorizedInstallation, leases: OwnerSettlementAuthority) => Promise<T>} operation
 * @param {boolean} [resume]
 * @returns {Promise<T>}
 */
async function runAuthorizedOwnerScoped(request, operation, resume = false) {
  const parsed = ownerSettlementRequest.safeParse(request)
  if (!parsed.success) throw permissionDenied()
  const binding = Object.freeze(parsed.data)
  const { projectId, ownerId, linkId, expectedRevision } = binding
  return syncLock.promises.runWithLease(
    'gitSync',
    projectId,
    /** @param {OwnedLease} project */ async project => {
      const initial = await readDispatchGrant(binding)
      requireNoPersonalMerge(initial.link)
      if (
        initial.link._id.toString() !== linkId ||
        initial.grant.ownerId !== ownerId
      )
        throw permissionDenied()
      if (resume) {
        requireStructuralResumeEnabled()
        await currentOwnerLink(binding)
      }
      // As with delegated mutation, renewal must precede the credential lease.
      const token = resume ? await getOwnerToken(ownerId) : null
      return TokenManager.withCredentialLease(ownerId, async owner => {
        const reauthorize = async () => {
          if (resume) requireStructuralResumeEnabled()
          const { link, grant } = await readDispatchGrant(binding)
          requireNoPersonalMerge(link)
          const current = await currentProjectAccess(projectId)
          if (
            (resume && !isDeepStrictEqual(grant, initial.grant)) ||
            link._id.toString() !== linkId ||
            grant.ownerId !== ownerId ||
            current.access.getOwnerId().toString() !== ownerId ||
            current.ownershipRevision !== grant.ownershipRevision ||
            (await TokenManager.getConnectionGeneration(ownerId)) !==
              grant.connectionGeneration
          )
            throw permissionDenied()
          return {
            repoId: grant.repoId,
            repoFullName: grant.repoFullName,
            defaultBranchName: grant.defaultBranchName,
            installationId: grant.installationId,
            revision: expectedRevision,
          }
        }
        const scope = await reauthorize()
        if (resume) {
          if (!token) throw permissionDenied()
          const budget = 10_250
          const deadlines = await Promise.all([
            project.assertHeldFor(budget),
            owner.assertHeldFor(budget),
          ])
          const deadline = Math.min(...deadlines)
          if (deadline - performance.now() < budget) throw permissionDenied()
          await requirePersonalRepositoryWrite(token, scope)
          if (
            !isDeepStrictEqual(scope, await reauthorize()) ||
            performance.now() >= deadline
          )
            throw permissionDenied()
        }
        return operation(
          scope,
          Object.freeze({ project, owner, reauthorize, binding })
        )
      })
    }
  )
}

function requireStructuralResumeEnabled() {
  if (
    Settings.githubSync?.projectDelegationEnabled !== true ||
    Settings.githubSync?.projectDelegationWritesEnabled !== true ||
    Settings.githubSync?.projectDelegationStructuralPullEnabled !== true
  )
    throw permissionDenied()
}

/** @template T @param {z.infer<typeof ownerSettlementRequest>} request
 * @param {(scope: AuthorizedInstallation, leases: OwnerSettlementAuthority) => Promise<T>} operation */
function runAuthorizedOwnerSettlement(request, operation) {
  return runAuthorizedOwnerScoped(request, operation)
}

/** New local effects demand an active unchanged grant, current owner and
 * owner personal repository authority. Observation-only recovery is separate.
 * @template T @param {z.infer<typeof ownerSettlementRequest>} request
 * @param {(scope: AuthorizedInstallation, leases: OwnerSettlementAuthority) => Promise<T>} operation */
function runAuthorizedOwnerStructuralResume(request, operation) {
  requireStructuralResumeEnabled()
  return runAuthorizedOwnerScoped(request, operation, true)
}

/**
 * Repair an exact journal as the current owner, even once its editor grant
 * or OAuth connection has been revoked. The existing ownership-transfer lock
 * ordering applies while delegation is enabled.
 * @template T
 * @param {unknown} input
 * @param {(link: Link, authority: {project: OwnedLease, owner: OwnedLease, ownershipRevision: string | null, reauthorize: () => Promise<Link>}) => Promise<T>} operation
 * @returns {Promise<T>}
 */
async function runAuthorizedOwnerRecovery(input, operation) {
  const parsed = ownerChange.safeParse(input)
  if (!parsed.success || Settings.githubSync?.projectDelegationEnabled !== true)
    throw permissionDenied()
  const action = parsed.data
  return syncLock.promises.runWithLease(
    'gitSync',
    action.projectId,
    /** @param {OwnedLease} project */ async project => {
      const before = await currentOwnerLink(action)
      requireNoPersonalMerge(before.link)
      return TokenManager.withCredentialLease(action.ownerId, async owner => {
        const reauthorize = async () => {
          if (Settings.githubSync?.projectDelegationEnabled !== true)
            throw permissionDenied()
          const current = await currentOwnerLink(action)
          requireNoPersonalMerge(current.link)
          if (
            current.ownershipRevision !== before.ownershipRevision ||
            current.link._id.toString() !== before.link._id.toString()
          )
            throw changed()
          return current.link
        }
        return operation(await reauthorize(), {
          project,
          owner,
          ownershipRevision: before.ownershipRevision,
          reauthorize,
        })
      })
    }
  )
}

/**
 * Keep the exact current owner and pending personal attempt under the project
 * lease. A prepared retirement needs no GitHub credential.
 * @template T
 * @param {z.infer<typeof personalAppendRecovery>} input
 * @param {(link: Link, authority: PersonalAppendRecoveryAuthority) => Promise<T>} operation
 */
async function runAuthorizedPersonalAppendRecovery(input, operation) {
  const parsed = personalAppendRecovery.safeParse(input)
  if (!parsed.success || Settings.githubSync?.projectDelegationEnabled !== true)
    throw permissionDenied()
  const { projectId, ownerId, linkId, attemptId } = parsed.data
  return syncLock.promises.runWithLease(
    'gitSync',
    projectId,
    /** @param {OwnedLease} project */ async project => {
      const readCurrent = async () => {
        if (Settings.githubSync?.projectDelegationEnabled !== true)
          throw permissionDenied()
        const { access, ownershipRevision } =
          await currentProjectAccess(projectId)
        if (access.getOwnerId().toString() !== ownerId) throw permissionDenied()
        const link = await SyncStateManager.getProjectState(projectId)
        if (
          !link ||
          link._id.toString() !== linkId ||
          link.personalMergeId !== attemptId
        )
          throw changed()
        requireNoPendingPull(link)
        return { link, ownershipRevision }
      }
      const {
        link: initialLink,
        ownershipRevision: expectedOwnershipRevision,
      } = await readCurrent()
      const { repoId, repoFullName, defaultBranchName } = initialLink
      await project.assertHeldFor(1)

      /**
       * @param {number} minimumMs
       * @param {{lease: OwnedLease, generation: string | null}} [credential]
       */
      const recheck = async (minimumMs, credential) => {
        if (!Number.isSafeInteger(minimumMs) || minimumMs <= 0)
          throw permissionDenied()
        const { link, ownershipRevision } = await readCurrent()
        if (
          ownershipRevision !== expectedOwnershipRevision ||
          link.repoId !== repoId ||
          link.repoFullName !== repoFullName ||
          link.defaultBranchName !== defaultBranchName ||
          (credential &&
            (await TokenManager.getConnectionGeneration(ownerId)) !==
              credential.generation)
        )
          throw changed()
        const deadlines = await Promise.all([
          project.assertHeldFor(minimumMs),
          ...(credential ? [credential.lease.assertHeldFor(minimumMs)] : []),
        ])
        if (!(Math.min(...deadlines) - performance.now() >= minimumMs))
          throw permissionDenied()
        return link
      }

      /** @type {WithRecoveryOwnerCredential} */
      const withOwnerCredential = async observe => {
        await recheck(1)
        return TokenManager.withStoredCredentialLease(
          ownerId,
          async (token, generation, lease) => {
            /** @type {ReauthorizePersonalAppendRecovery} */
            const reauthorize = minimumMs =>
              recheck(minimumMs, { lease, generation })
            await reauthorize(1)
            return observe(token, reauthorize)
          }
        )
      }

      return operation(
        initialLink,
        Object.freeze({
          ownershipRevision: expectedOwnershipRevision,
          reauthorize: minimumMs => recheck(minimumMs),
          withOwnerCredential,
        })
      )
    }
  )
}

function requirePersonalAppendPolicy() {
  if (
    Settings.githubSync?.projectDelegationEnabled !== true ||
    Settings.githubSync.projectDelegationWritesEnabled !== true ||
    Settings.githubSync.personalAppendEnabled !== true
  )
    throw permissionDenied()
}

/**
 * @param {string} projectId
 * @param {PersonalAppendActor} action
 * @param {string} [attemptId]
 */
async function readPersonalAppendProject(
  projectId,
  { actorId, linkId },
  attemptId
) {
  requirePersonalAppendPolicy()
  const { access, ownershipRevision, namedEditorGenerations } =
    await currentProjectAccess(projectId)
  const ownerId = access.getOwnerId().toString()
  let editorGeneration = null
  if (actorId !== ownerId) {
    const current = membershipGeneration.safeParse(
      namedEditorGenerations[actorId]
    )
    if (!isNamedEditor(access, actorId) || !current.success)
      throw permissionDenied()
    editorGeneration = current.data
  }

  const link = await SyncStateManager.getProjectState(projectId)
  if (!link || link._id.toString() !== linkId || !link.defaultBranchName)
    throw permissionDenied()
  requireNoPendingPull(link)
  requireNoPersonalMerge(link, attemptId)
  if (attemptId !== undefined && link.personalMergeId !== attemptId)
    throw permissionDenied()

  return {
    editorGeneration,
    binding: {
      projectId,
      linkId,
      actorId,
      ownerId,
      ownershipRevision,
      repoFullName: link.repoFullName,
      defaultBranchName: link.defaultBranchName,
      storedRepoId: link.repoId,
    },
  }
}

/**
 * Own the existing project key once for a guarded personal workflow. The
 * credential lease is acquired only inside the callback when it is needed.
 * @template T
 * @param {string} projectId
 * @param {(withAuthority: WithPersonalAppendAuthority) => Promise<T>} operation
 */
async function runWithPersonalAppendProjectLease(projectId, operation) {
  requirePersonalAppendPolicy()
  if (!objectId.safeParse(projectId).success) throw permissionDenied()
  return syncLock.promises.runWithLease(
    'gitSync',
    projectId,
    /** @param {OwnedLease} project */ async project => {
      /** @type {WithPersonalAppendAuthority} */
      const withAuthority = async (requested, run) => {
        const parsed = personalAppendActor.safeParse(requested)
        if (!parsed.success) throw permissionDenied()
        const action = parsed.data
        await project.assertHeldFor(1)
        const initial = await readPersonalAppendProject(
          projectId,
          action,
          action.attemptId
        )
        return TokenManager.withFreshCredentialLease(
          action.actorId,
          async (token, connectionGeneration, credential) => {
            const binding = Object.freeze({
              ...initial.binding,
              connectionGeneration,
            })
            /** @type {PersonalAppendAuthority['assertOwned']} */
            const assertOwned = async (
              minimumMs,
              attemptId = action.attemptId
            ) => {
              if (
                (action.attemptId !== undefined &&
                  attemptId !== action.attemptId) ||
                !Number.isSafeInteger(minimumMs) ||
                minimumMs <= 0 ||
                (attemptId !== undefined &&
                  !z.uuid().safeParse(attemptId).success)
              )
                throw permissionDenied()
              const current = await readPersonalAppendProject(
                projectId,
                action,
                attemptId
              )
              if (
                current.binding.ownerId !== binding.ownerId ||
                current.binding.ownershipRevision !==
                  binding.ownershipRevision ||
                current.editorGeneration !== initial.editorGeneration ||
                current.binding.repoFullName !== binding.repoFullName ||
                current.binding.defaultBranchName !==
                  binding.defaultBranchName ||
                current.binding.storedRepoId !== binding.storedRepoId ||
                (await TokenManager.getConnectionGeneration(action.actorId)) !==
                  connectionGeneration
              )
                throw permissionDenied()

              const deadlines = await Promise.all([
                project.assertHeldFor(minimumMs),
                credential.assertHeldFor(minimumMs),
              ])
              const deadline = Math.min(...deadlines)
              if (!(deadline - performance.now() >= minimumMs))
                throw permissionDenied()
              return deadline
            }
            await assertOwned(1)
            return run(token, Object.freeze({ binding, assertOwned }))
          }
        )
      }
      return operation(withAuthority)
    }
  )
}

export default {
  enable,
  bindLegacyRepository,
  revoke,
  runAuthorized,
  runAuthorizedMutation,
  runAuthorizedOwnerSettlement,
  runAuthorizedOwnerStructuralResume,
  runAuthorizedOwnerRecovery,
  runAuthorizedPersonalAppendRecovery,
  runWithPersonalAppendProjectLease,
}

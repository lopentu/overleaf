// @ts-check
import assert from 'node:assert/strict'
import Settings from '@overleaf/settings'
import { Types } from 'mongoose'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import GitHubProjectDelegation from '../../app/src/GitHubProjectDelegation.mjs'

const projectId = '507f1f77bcf86cd799439011'
const ownerId = '507f1f77bcf86cd799439012'
const editorId = '507f1f77bcf86cd799439013'
const otherId = '507f1f77bcf86cd799439014'
const linkId = '507f1f77bcf86cd799439015'
const generation = '58d84fb6-a3c2-4f9b-876e-9651e0057982'
const otherGeneration = '1eab3a31-4f83-4220-b3ab-b10309a4c452'
const editorGeneration = 'c8ed7f28-703a-481b-a58a-e665b5748a4a'
const otherEditorGeneration = 'ee1513e0-4cbd-4fc9-85f0-a82a4711b242'
const repository = {
  repoId: 43,
  repoFullName: 'test/synthetic',
  defaultBranchName: 'main',
}
const installation = { ...repository, installationId: 322 }
const personalToken = 'synthetic-personal-token'
const expectedAuthority = {
  linkId,
  ownershipRevision: null,
  connectionGeneration: generation,
  editorGenerations: { [editorId]: editorGeneration },
}
const optIn = {
  projectId,
  expectedAuthority,
  ownerId,
  expectedRevision: null,
  editorIds: [editorId],
  installation,
}

const mocks = vi.hoisted(() => ({
  project: vi.fn(),
  state: vi.fn(),
  persist: vi.fn(),
  bindLegacy: vi.fn(),
  getUserToken: vi.fn(),
  verifyLegacy: vi.fn(),
  verifyWritePermission: vi.fn(),
  updateOne: vi.fn(),
  projectUpdate: vi.fn(),
  generation: vi.fn(),
  lock: vi.fn(),
  ownerLock: vi.fn(),
  projectLease: vi.fn(),
  ownerLease: vi.fn(),
  freshCredentialLease: vi.fn(),
  storedCredentialLease: vi.fn(),
}))
vi.mock('../../../../app/src/Features/Project/ProjectGetter.mjs', () => ({
  default: { promises: { getProject: mocks.project } },
}))
vi.mock(
  '../../../../app/src/Features/Collaborators/CollaboratorsGetter.mjs',
  () => ({
    default: {
      ProjectAccess: class {
        static PROJECTION = { owner_ref: 1 }
        /** @param {{owner_ref: string, editors: string[]}} project */
        constructor(project) {
          this.project = project
        }
        getOwnerId() {
          return this.project.owner_ref
        }
        /** @param {string} userId */
        isUserInvitedReadWriteMember(userId) {
          return this.project.editors.includes(userId)
        }
        /** @param {string} userId */
        privilegeLevelForUser(userId) {
          return this.project.editors.includes(userId)
            ? 'readAndWrite'
            : 'readOnly'
        }
      },
    },
  })
)
vi.mock('../../../../app/src/infrastructure/LockManager.mjs', () => ({
  default: {
    withTimeout: () => ({
      promises: { runWithLock: mocks.lock, runWithLease: mocks.projectLease },
    }),
  },
}))
vi.mock('../../app/models/githubSyncProjectStates.mjs', () => ({
  GitHubSyncProjectStates: { updateOne: mocks.updateOne },
  GitHubSyncExportClaims: {},
}))
vi.mock('../../../../app/src/models/Project.mjs', () => ({
  Project: { updateOne: mocks.projectUpdate },
}))
vi.mock('../../app/src/SyncStateManager.mjs', () => ({
  default: {
    getProjectState: mocks.state,
    updateDelegation: mocks.persist,
    bindLegacyRepository: mocks.bindLegacy,
  },
}))
vi.mock('../../app/src/TokenManager.mjs', () => ({
  default: {
    withCredentialLock: mocks.ownerLock,
    withCredentialLease: mocks.ownerLease,
    withFreshCredentialLease: mocks.freshCredentialLease,
    withStoredCredentialLease: mocks.storedCredentialLease,
    getConnectionGeneration: mocks.generation,
    getUserToken: mocks.getUserToken,
  },
}))

vi.mock('../../app/src/GitHubApiClient.mjs', () => ({
  default: {
    verifyLegacyRepositoryBinding: mocks.verifyLegacy,
    hasRepositoryWritePermission: mocks.verifyWritePermission,
  },
}))

beforeEach(() => {
  vi.resetAllMocks()
  mocks.project.mockResolvedValue({
    owner_ref: ownerId,
    editors: [editorId],
    namedEditorGenerations: { [editorId]: editorGeneration },
  })
  mocks.state.mockResolvedValue({ _id: linkId, ...repository })
  mocks.generation.mockResolvedValue(generation)
  mocks.getUserToken.mockResolvedValue(personalToken)
  mocks.verifyWritePermission.mockResolvedValue(true)
  mocks.persist.mockResolvedValue(true)
  mocks.lock.mockImplementation((_name, _id, job) => job())
  mocks.ownerLock.mockImplementation((_id, job) => job())
})

async function storedGrant() {
  const revision = await GitHubProjectDelegation.enable(optIn)
  const grant = mocks.persist.mock.calls[0][4]
  mocks.state.mockResolvedValue({
    _id: linkId,
    ...repository,
    delegationRevision: revision,
    delegation: grant,
  })
  return revision
}

describe('personal append owner recovery authority', () => {
  const projectLease = { assertHeldFor: vi.fn() }
  const ownerLease = { assertHeldFor: vi.fn() }
  const attemptId = 'a8703258-8cd3-4a03-835e-65cd43eab401'
  const action = { projectId, ownerId, linkId, attemptId }
  const link = { _id: linkId, ...repository, personalMergeId: attemptId }
  /** @type {typeof Settings.githubSync} */
  let previous

  beforeEach(() => {
    previous = Settings.githubSync
    Settings.githubSync = {
      ...previous,
      projectDelegationEnabled: true,
      projectDelegationWritesEnabled: false,
      personalAppendEnabled: false,
    }
    mocks.state.mockResolvedValue(link)
    mocks.projectLease.mockImplementation((_, __, run) => run(projectLease))
    mocks.storedCredentialLease.mockImplementation((_, run) =>
      run(personalToken, generation, ownerLease)
    )
    projectLease.assertHeldFor.mockResolvedValue(Number.MAX_SAFE_INTEGER)
    ownerLease.assertHeldFor.mockResolvedValue(Number.MAX_SAFE_INTEGER)
  })

  afterEach(() => {
    Settings.githubSync = previous
  })

  it('rechecks the exact owner and attempt for prepared recovery without any credential lookup', async () => {
    await GitHubProjectDelegation.runAuthorizedPersonalAppendRecovery(
      action,
      async (pending, recovery) => {
        expect(pending).toEqual(link)
        expect(recovery.ownershipRevision).toBeNull()
        expect(await recovery.reauthorize(5_000)).toEqual(link)
        mocks.project.mockResolvedValueOnce({
          owner_ref: ownerId,
          ownershipRevision: otherGeneration,
        })
        await assert.rejects(recovery.reauthorize(5_000))
        mocks.project.mockResolvedValueOnce({ owner_ref: otherId })
        await assert.rejects(recovery.reauthorize(5_000))
        mocks.state.mockResolvedValueOnce({ ...link, _id: otherId })
        await assert.rejects(recovery.reauthorize(5_000))
        mocks.state.mockResolvedValueOnce({
          ...link,
          personalMergeId: otherGeneration,
        })
        await assert.rejects(recovery.reauthorize(5_000))
      }
    )
    expect(mocks.projectLease).toHaveBeenCalledExactlyOnceWith(
      'gitSync',
      projectId,
      expect.any(Function)
    )
    expect(projectLease.assertHeldFor).toHaveBeenLastCalledWith(5_000)
    expect(mocks.ownerLease).not.toHaveBeenCalled()
    expect(mocks.storedCredentialLease).not.toHaveBeenCalled()
    expect(mocks.getUserToken).not.toHaveBeenCalled()
    expect(mocks.generation).not.toHaveBeenCalled()
  })

  it('opens only the current owner credential on demand and rechecks both leases', async () => {
    await GitHubProjectDelegation.runAuthorizedPersonalAppendRecovery(
      action,
      async (_, { withOwnerCredential }) => {
        expect(mocks.storedCredentialLease).not.toHaveBeenCalled()
        await withOwnerCredential(async (token, reauthorize) => {
          expect(token).toBe(personalToken)
          expect(await reauthorize(11_000)).toEqual(link)
          expect(projectLease.assertHeldFor).toHaveBeenLastCalledWith(11_000)
          expect(ownerLease.assertHeldFor).toHaveBeenLastCalledWith(11_000)
          mocks.generation.mockResolvedValueOnce(otherGeneration)
          await assert.rejects(reauthorize(11_000))
          ownerLease.assertHeldFor.mockRejectedValueOnce(
            new Error('synthetic lease loss')
          )
          await assert.rejects(reauthorize(11_000), /synthetic lease loss/)
        })
      }
    )
    expect(mocks.storedCredentialLease).toHaveBeenCalledExactlyOnceWith(
      ownerId,
      expect.any(Function)
    )
    expect(mocks.freshCredentialLease).not.toHaveBeenCalled()
    expect(mocks.getUserToken).not.toHaveBeenCalled()
  })

  it('rejects editor, missing pending attempt and disabled base delegation before any recovery callback', async () => {
    const run = vi.fn()
    await assert.rejects(
      GitHubProjectDelegation.runAuthorizedPersonalAppendRecovery(
        { ...action, ownerId: editorId },
        run
      )
    )
    mocks.state.mockResolvedValueOnce({ _id: linkId, ...repository })
    await assert.rejects(
      GitHubProjectDelegation.runAuthorizedPersonalAppendRecovery(action, run)
    )
    Settings.githubSync = {
      ...Settings.githubSync,
      projectDelegationEnabled: false,
    }
    await assert.rejects(
      GitHubProjectDelegation.runAuthorizedPersonalAppendRecovery(action, run)
    )
    expect(mocks.projectLease).toHaveBeenCalledTimes(2)
    expect(run).not.toHaveBeenCalled()
    expect(mocks.storedCredentialLease).not.toHaveBeenCalled()
  })
})

describe('personal append authority', () => {
  const projectLease = { assertHeldFor: vi.fn() }
  const credentialLease = { assertHeldFor: vi.fn() }
  const action = { actorId: editorId, linkId }
  const attemptId = 'a8703258-8cd3-4a03-835e-65cd43eab401'
  /** @type {typeof Settings.githubSync} */
  let previous

  beforeEach(() => {
    previous = Settings.githubSync
    Settings.githubSync = {
      ...previous,
      projectDelegationEnabled: true,
      projectDelegationWritesEnabled: true,
      personalAppendEnabled: true,
    }
    mocks.projectLease.mockImplementation((_, __, run) => run(projectLease))
    mocks.freshCredentialLease.mockImplementation((_, run) =>
      run(personalToken, generation, credentialLease)
    )
    projectLease.assertHeldFor.mockResolvedValue(Number.MAX_SAFE_INTEGER)
    credentialLease.assertHeldFor.mockResolvedValue(Number.MAX_SAFE_INTEGER)
  })

  afterEach(() => {
    Settings.githubSync = previous
  })

  it('owns one project lease and only the acting editor credential with an exact pending claim', async () => {
    const result =
      await GitHubProjectDelegation.runWithPersonalAppendProjectLease(
        projectId,
        withAuthority =>
          withAuthority(action, async (token, { binding, assertOwned }) => {
            expect(token).toBe(personalToken)
            expect(binding).toEqual({
              projectId,
              linkId,
              actorId: editorId,
              ownerId,
              ownershipRevision: null,
              connectionGeneration: generation,
              repoFullName: repository.repoFullName,
              defaultBranchName: repository.defaultBranchName,
              storedRepoId: repository.repoId,
            })
            mocks.state.mockResolvedValue({
              _id: linkId,
              ...repository,
              personalMergeId: attemptId,
            })
            expect(await assertOwned(8_500, attemptId)).toBe(
              Number.MAX_SAFE_INTEGER
            )
            return 'synthetic-authorized'
          })
      )
    expect(result).toBe('synthetic-authorized')
    expect(mocks.projectLease).toHaveBeenCalledExactlyOnceWith(
      'gitSync',
      projectId,
      expect.any(Function)
    )
    expect(mocks.freshCredentialLease).toHaveBeenCalledExactlyOnceWith(
      editorId,
      expect.any(Function)
    )
    expect(mocks.ownerLease).not.toHaveBeenCalled()
    expect(projectLease.assertHeldFor).toHaveBeenLastCalledWith(8_500)
    expect(credentialLease.assertHeldFor).toHaveBeenLastCalledWith(8_500)
  })

  it('does not acquire an acting credential for a missing membership epoch or disabled write policy', async () => {
    const run = vi.fn()
    Settings.githubSync = {
      ...Settings.githubSync,
      personalAppendEnabled: false,
    }
    await assert.rejects(
      GitHubProjectDelegation.runWithPersonalAppendProjectLease(projectId, run)
    )
    expect(mocks.projectLease).not.toHaveBeenCalled()
    Settings.githubSync = {
      ...Settings.githubSync,
      personalAppendEnabled: true,
    }
    mocks.project.mockResolvedValue({ owner_ref: ownerId, editors: [editorId] })
    await assert.rejects(
      GitHubProjectDelegation.runWithPersonalAppendProjectLease(
        projectId,
        withAuthority => withAuthority(action, run)
      )
    )
    expect(mocks.freshCredentialLease).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
  })

  it('rejects a fresh claim check on an owner, role, connection or exact link change', async () => {
    await GitHubProjectDelegation.runWithPersonalAppendProjectLease(
      projectId,
      withAuthority =>
        withAuthority(action, async (_token, { assertOwned }) => {
          const original = await mocks.project()
          const link = {
            _id: linkId,
            ...repository,
            personalMergeId: attemptId,
          }
          mocks.state.mockResolvedValue(link)
          mocks.project.mockResolvedValueOnce({
            ...original,
            ownershipRevision: otherGeneration,
          })
          await assert.rejects(assertOwned(250, attemptId))
          mocks.project.mockResolvedValueOnce({
            ...original,
            namedEditorGenerations: { [editorId]: otherEditorGeneration },
          })
          await assert.rejects(assertOwned(250, attemptId))
          mocks.generation.mockResolvedValueOnce(otherGeneration)
          await assert.rejects(assertOwned(250, attemptId))
          mocks.state.mockResolvedValueOnce({ ...link, _id: otherId })
          await assert.rejects(assertOwned(250, attemptId))
          mocks.state.mockResolvedValueOnce({
            ...link,
            repoId: repository.repoId + 1,
          })
          await assert.rejects(assertOwned(250, attemptId))
          mocks.state.mockResolvedValueOnce({
            ...link,
            personalMergeId: generation,
          })
          await assert.rejects(assertOwned(250, attemptId))
          projectLease.assertHeldFor.mockResolvedValueOnce(0)
          await assert.rejects(assertOwned(250, attemptId))
          expect(await assertOwned(250, attemptId)).toBe(
            Number.MAX_SAFE_INTEGER
          )
        })
    )
  })
})

describe('GitHub project delegation authority', () => {
  it('opts in exactly the current owner, connection, repository, installation, branch and named editors', async () => {
    const revision = await GitHubProjectDelegation.enable(optIn)
    expect(mocks.lock).toHaveBeenCalledWith(
      'gitSync',
      projectId,
      expect.any(Function)
    )
    expect(mocks.ownerLock).toHaveBeenCalledWith(ownerId, expect.any(Function))
    expect(mocks.getUserToken).toHaveBeenCalledWith(ownerId)
    expect(mocks.verifyWritePermission).toHaveBeenCalledExactlyOnceWith(
      personalToken,
      repository
    )
    expect(mocks.persist).toHaveBeenCalledWith(
      projectId,
      { _id: linkId, ...repository },
      null,
      revision,
      {
        ...installation,
        ownerId,
        connectionGeneration: generation,
        ownershipRevision: null,
        editorIds: [editorId],
        editorGenerations: { [editorId]: editorGeneration },
      }
    )
  })

  it('does not persist an App grant for a read-only repository owner', async () => {
    mocks.verifyWritePermission.mockResolvedValue(false)
    await assert.rejects(GitHubProjectDelegation.enable(optIn), /delegation/)
    expect(mocks.persist).not.toHaveBeenCalled()
  })

  it('discards an opt-in proof when the owner connection changes during the provider request', async () => {
    mocks.verifyWritePermission.mockImplementationOnce(async () => {
      mocks.generation.mockResolvedValue(otherGeneration)
      return true
    })
    await assert.rejects(GitHubProjectDelegation.enable(optIn), /changed/)
    expect(mocks.persist).not.toHaveBeenCalled()
  })

  it('denies a guest owner, an uninvited editor, a legacy link and a substituted repository', async () => {
    await assert.rejects(
      GitHubProjectDelegation.enable({ ...optIn, ownerId: otherId }),
      /owner/
    )
    await assert.rejects(
      GitHubProjectDelegation.enable({
        ...optIn,
        editorIds: [otherId],
        expectedAuthority: {
          ...expectedAuthority,
          editorGenerations: { [otherId]: null },
        },
      }),
      /editor/
    )
    await assert.rejects(
      GitHubProjectDelegation.enable({
        ...optIn,
        installation: { ...installation, repoId: 44 },
      }),
      /repository/
    )
    mocks.state.mockResolvedValue({
      _id: linkId,
      repoFullName: repository.repoFullName,
      defaultBranchName: 'main',
    })
    await assert.rejects(GitHubProjectDelegation.enable(optIn), /repository/)
    expect(mocks.persist).not.toHaveBeenCalled()
  })

  it('refuses opt-in after the verified owner, connection or link epoch changes', async () => {
    mocks.project.mockResolvedValueOnce({
      owner_ref: ownerId,
      editors: [editorId],
      ownershipRevision: otherGeneration,
    })
    await assert.rejects(GitHubProjectDelegation.enable(optIn), /changed/)
    mocks.state.mockResolvedValueOnce({ _id: otherId, ...repository })
    await assert.rejects(GitHubProjectDelegation.enable(optIn), /changed/)
    mocks.generation.mockResolvedValueOnce(otherGeneration)
    await assert.rejects(GitHubProjectDelegation.enable(optIn), /changed/)
    expect(mocks.persist).not.toHaveBeenCalled()
  })

  it('only lets an eligible delegated editor dispatch under the project and owner locks', async () => {
    const revision = await storedGrant()
    const operation = vi.fn().mockResolvedValue('dispatched')
    expect(
      await GitHubProjectDelegation.runAuthorized(
        { projectId, editorId, expectedRevision: revision },
        operation
      )
    ).toBe('dispatched')
    expect(operation).toHaveBeenCalledWith({ ...installation, revision })
    await assert.rejects(
      GitHubProjectDelegation.runAuthorized(
        { projectId, editorId: otherId, expectedRevision: revision },
        operation
      ),
      /delegation/
    )
    mocks.project.mockResolvedValue({ owner_ref: ownerId, editors: [] })
    await assert.rejects(
      GitHubProjectDelegation.runAuthorized(
        { projectId, editorId, expectedRevision: revision },
        operation
      ),
      /delegation/
    )
    expect(operation).toHaveBeenCalledTimes(1)
  })

  it('denies a removed then re-added editor and preserves the other named editor’s grant', async () => {
    const project = {
      owner_ref: ownerId,
      editors: [editorId, otherId],
      namedEditorGenerations: {
        [editorId]: editorGeneration,
        [otherId]: otherEditorGeneration,
      },
    }
    mocks.project.mockResolvedValue(project)
    const revision = await GitHubProjectDelegation.enable({
      ...optIn,
      editorIds: [editorId, otherId],
      expectedAuthority: {
        ...expectedAuthority,
        editorGenerations: project.namedEditorGenerations,
      },
    })
    mocks.state.mockResolvedValue({
      ...repository,
      _id: linkId,
      delegationRevision: revision,
      delegation: mocks.persist.mock.lastCall?.[4],
    })
    const action = { projectId, editorId, expectedRevision: revision }
    const operation = vi.fn()
    await GitHubProjectDelegation.runAuthorized(action, operation)
    mocks.project.mockResolvedValue({
      ...project,
      editors: [otherId],
      namedEditorGenerations: { [otherId]: otherEditorGeneration },
    })
    await assert.rejects(
      GitHubProjectDelegation.runAuthorized(action, operation),
      /delegation/
    )
    mocks.project.mockResolvedValue({
      ...project,
      namedEditorGenerations: {
        [editorId]: otherGeneration,
        [otherId]: otherEditorGeneration,
      },
    })
    await assert.rejects(
      GitHubProjectDelegation.runAuthorized(action, operation),
      /delegation/
    )
    await GitHubProjectDelegation.runAuthorized(
      { ...action, editorId: otherId },
      operation
    )
    expect(operation).toHaveBeenCalledTimes(2)
  })

  it('seeds a legacy named editor only while owner and membership remain current', async () => {
    mocks.project.mockResolvedValue({ owner_ref: ownerId, editors: [editorId] })
    const enable = () =>
      GitHubProjectDelegation.enable({
        ...optIn,
        expectedAuthority: {
          ...expectedAuthority,
          editorGenerations: { [editorId]: null },
        },
      })
    const exec = vi.fn().mockResolvedValue({ modifiedCount: 1 })
    mocks.projectUpdate.mockReturnValue({ exec })
    await enable()
    const field = `namedEditorGenerations.${editorId}`
    const generation =
      mocks.persist.mock.lastCall?.[4].editorGenerations[editorId]
    expect(mocks.projectUpdate).toHaveBeenCalledExactlyOnceWith(
      {
        _id: projectId,
        owner_ref: ownerId,
        ownershipRevision: null,
        collaberator_refs: editorId,
        [field]: { $exists: false },
      },
      { $set: { [field]: generation } },
      { writeConcern: { w: 'majority' } }
    )
    expect(generation).toBeTypeOf('string')
    mocks.persist.mockClear()
    exec.mockResolvedValueOnce({ modifiedCount: 0 })
    await assert.rejects(enable(), /changed/)
    expect(mocks.persist).not.toHaveBeenCalled()
  })

  it('rejects a replacement membership during installation verification and allows local revoke of an old grant', async () => {
    mocks.project.mockResolvedValue({
      owner_ref: ownerId,
      editors: [editorId],
      namedEditorGenerations: { [editorId]: otherEditorGeneration },
    })
    await assert.rejects(GitHubProjectDelegation.enable(optIn), /changed/)
    expect(mocks.persist).not.toHaveBeenCalled()
    expect(mocks.projectUpdate).not.toHaveBeenCalled()
    mocks.state.mockResolvedValue({
      _id: linkId,
      ...repository,
      delegationRevision: otherGeneration,
      delegation: {
        ...installation,
        ownerId,
        connectionGeneration: generation,
        ownershipRevision: null,
        editorIds: [editorId],
      },
    })
    await assert.rejects(
      GitHubProjectDelegation.runAuthorized(
        {
          projectId,
          editorId,
          expectedRevision: otherGeneration,
        },
        vi.fn()
      ),
      /delegation/
    )
    await GitHubProjectDelegation.revoke({
      projectId,
      ownerId,
      expectedRevision: otherGeneration,
    })
    expect(mocks.persist.mock.lastCall?.[4]).toBeNull()
  })

  it('rejects queued authority after revoke, owner transfer or an owner reconnection', async () => {
    const revision = await storedGrant()
    const operation = vi.fn()
    const action = { projectId, editorId, expectedRevision: revision }
    mocks.generation.mockResolvedValueOnce(otherGeneration)
    await assert.rejects(
      GitHubProjectDelegation.runAuthorized(action, operation),
      /delegation/
    )
    mocks.project.mockResolvedValueOnce({
      owner_ref: otherId,
      editors: [editorId],
    })
    await assert.rejects(
      GitHubProjectDelegation.runAuthorized(action, operation),
      /delegation/
    )
    const revokedRevision = await GitHubProjectDelegation.revoke({
      projectId,
      ownerId,
      expectedRevision: revision,
    })
    expect(revokedRevision).not.toEqual(revision)
    expect(mocks.persist).toHaveBeenLastCalledWith(
      projectId,
      expect.objectContaining({ _id: linkId }),
      revision,
      revokedRevision,
      null
    )
    mocks.state.mockResolvedValue({
      _id: linkId,
      ...repository,
      delegationRevision: revokedRevision,
    })
    await assert.rejects(
      GitHubProjectDelegation.runAuthorized(action, operation),
      /delegation/
    )
    expect(operation).not.toHaveBeenCalled()
  })

  it('refuses the old grant after the owner transfers away and receives the project again', async () => {
    const revision = await storedGrant()
    mocks.project.mockResolvedValue({
      owner_ref: ownerId,
      editors: [editorId],
      ownershipRevision: otherGeneration,
      namedEditorGenerations: { [editorId]: editorGeneration },
    })
    const dispatch = vi.fn()
    await assert.rejects(
      GitHubProjectDelegation.runAuthorized(
        { projectId, editorId, expectedRevision: revision },
        dispatch
      ),
      /delegation/
    )
    expect(dispatch).not.toHaveBeenCalled()

    const newRevision = await GitHubProjectDelegation.enable({
      ...optIn,
      expectedRevision: revision,
      expectedAuthority: {
        ...expectedAuthority,
        ownershipRevision: otherGeneration,
      },
    })
    expect(newRevision).not.toEqual(revision)
    expect(mocks.persist.mock.lastCall?.[4].ownershipRevision).toEqual(
      otherGeneration
    )
  })

  it('denies a dispatch waiting behind a queued revocation', async () => {
    const revision = await storedGrant()
    /** @type {Promise<unknown>} */
    let queue = Promise.resolve()
    mocks.lock.mockImplementation(
      (_namespace, _id, /** @type {() => Promise<unknown>} */ job) => {
        const result = queue.then(job, job)
        queue = result
        return result
      }
    )
    const pendingWrite = Promise.withResolvers()
    mocks.persist.mockImplementationOnce(
      async (_project, _link, _previous, newRevision) => {
        await pendingWrite.promise
        mocks.state.mockResolvedValue({
          _id: linkId,
          ...repository,
          delegationRevision: newRevision,
        })
        return true
      }
    )
    const revoke = GitHubProjectDelegation.revoke({
      projectId,
      ownerId,
      expectedRevision: revision,
    })
    const operation = vi.fn()
    const dispatch = GitHubProjectDelegation.runAuthorized(
      { projectId, editorId, expectedRevision: revision },
      operation
    )
    const denial = assert.rejects(dispatch, /delegation/)
    pendingWrite.resolve(undefined)
    await revoke
    await denial
    expect(operation).not.toHaveBeenCalled()
  })

  it('reports stale revisions and a lost compare-and-set without overwriting state', async () => {
    const revision = await storedGrant()
    await assert.rejects(
      GitHubProjectDelegation.revoke({
        projectId,
        ownerId,
        expectedRevision: null,
      }),
      /changed/
    )
    expect(mocks.persist).toHaveBeenCalledTimes(1)
    mocks.persist.mockResolvedValueOnce(false)
    await assert.rejects(
      GitHubProjectDelegation.revoke({
        projectId,
        ownerId,
        expectedRevision: revision,
      }),
      /changed/
    )
  })
})

describe('GitHub mutation authorization', () => {
  const projectLease = { assertHeldFor: vi.fn() }
  const ownerLease = { assertHeldFor: vi.fn() }

  beforeEach(() => {
    mocks.projectLease.mockImplementation((_, __, run) => run(projectLease))
    mocks.ownerLease.mockImplementation((_, run) => run(ownerLease))
    projectLease.assertHeldFor.mockResolvedValue(Number.MAX_SAFE_INTEGER)
    ownerLease.assertHeldFor.mockResolvedValue(Number.MAX_SAFE_INTEGER)
  })

  it('refuses a delegated runner after taking a new lease while an old personal execution remains', async () => {
    const revision = await storedGrant()
    const link = await mocks.state()
    mocks.state.mockResolvedValue({ ...link, personalMergeId: 'fixture' })
    const operation = vi.fn()
    await assert.rejects(
      GitHubProjectDelegation.runAuthorizedMutation(
        { projectId, editorId, linkId, expectedRevision: revision },
        operation
      ),
      /personal GitHub sync/i
    )
    expect(mocks.projectLease).toHaveBeenCalledTimes(1)
    expect(mocks.ownerLease).not.toHaveBeenCalled()
    expect(operation).not.toHaveBeenCalled()
  })

  it('authorizes recovery for the current owner without an editor grant or OAuth token', async () => {
    const previous = Settings.githubSync
    Settings.githubSync = { ...previous, projectDelegationEnabled: true }
    try {
      const action = { projectId, ownerId, expectedRevision: null }
      const recover = vi.fn().mockResolvedValue('fixture-settled')
      expect(
        await GitHubProjectDelegation.runAuthorizedOwnerRecovery(
          action,
          recover
        )
      ).toBe('fixture-settled')
      expect(mocks.projectLease).toHaveBeenCalledExactlyOnceWith(
        'gitSync',
        projectId,
        expect.any(Function)
      )
      expect(mocks.ownerLease).toHaveBeenCalledExactlyOnceWith(
        ownerId,
        expect.any(Function)
      )
      expect(mocks.generation).not.toHaveBeenCalled()
      expect(mocks.getUserToken).not.toHaveBeenCalled()
      await assert.rejects(
        GitHubProjectDelegation.runAuthorizedOwnerRecovery(
          { ...action, ownerId: editorId },
          recover
        ),
        /only the project owner/i
      )
      expect(recover).toHaveBeenCalledTimes(1)
    } finally {
      Settings.githubSync = previous
    }
  })

  it('rejects owner recovery when ownership changes before settlement', async () => {
    const previous = Settings.githubSync
    Settings.githubSync = { ...previous, projectDelegationEnabled: true }
    try {
      const action = { projectId, ownerId, expectedRevision: null }
      await assert.rejects(
        GitHubProjectDelegation.runAuthorizedOwnerRecovery(
          action,
          async (_, authority) => {
            mocks.project.mockResolvedValueOnce({ owner_ref: editorId })
            await authority.reauthorize()
          }
        ),
        /only the project owner/i
      )
    } finally {
      Settings.githubSync = previous
    }
  })

  it('holds the project lease before the named owner lease', async () => {
    const revision = await storedGrant()
    const operation = vi.fn().mockResolvedValue('synthetic')
    const result = await GitHubProjectDelegation.runAuthorizedMutation(
      { projectId, editorId, linkId, expectedRevision: revision },
      operation
    )
    expect(result).toBe('synthetic')
    expect(mocks.projectLease).toHaveBeenCalledExactlyOnceWith(
      'gitSync',
      projectId,
      expect.any(Function)
    )
    expect(mocks.ownerLease).toHaveBeenCalledExactlyOnceWith(
      ownerId,
      expect.any(Function)
    )
    expect(mocks.projectLease.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.ownerLease.mock.invocationCallOrder[0]
    )
    expect(operation).toHaveBeenCalledExactlyOnceWith(
      { ...installation, revision },
      {
        project: projectLease,
        owner: ownerLease,
        reauthorize: expect.any(Function),
        binding: { projectId, editorId, linkId, expectedRevision: revision },
      }
    )
  })

  it('denies delegated mutation after GitHub removes the owner push permission without reconnecting OAuth', async () => {
    const revision = await storedGrant()
    mocks.verifyWritePermission.mockResolvedValue(false)
    const operation = vi.fn()
    await assert.rejects(
      GitHubProjectDelegation.runAuthorizedMutation(
        { projectId, editorId, linkId, expectedRevision: revision },
        operation
      ),
      /delegation/
    )
    expect(operation).not.toHaveBeenCalled()
  })

  it('discards a mutation admission proof if the owner credential changes during the provider request', async () => {
    const revision = await storedGrant()
    mocks.verifyWritePermission.mockImplementationOnce(async () => {
      mocks.generation.mockResolvedValue(otherGeneration)
      return true
    })
    const operation = vi.fn()
    await assert.rejects(
      GitHubProjectDelegation.runAuthorizedMutation(
        { projectId, editorId, linkId, expectedRevision: revision },
        operation
      ),
      /delegation/
    )
    expect(operation).not.toHaveBeenCalled()
  })

  it('requires live owner and active unchanged grant plus personal repository authority for explicit structural resume', async () => {
    const previous = Settings.githubSync
    Settings.githubSync = {
      ...previous,
      projectDelegationEnabled: true,
      projectDelegationWritesEnabled: true,
      projectDelegationStructuralPullEnabled: true,
    }
    try {
      const revision = await storedGrant()
      const action = { projectId, ownerId, linkId, expectedRevision: revision }
      const operation = vi.fn().mockResolvedValue('synthetic-resumed')
      mocks.verifyWritePermission.mockClear()
      expect(
        await GitHubProjectDelegation.runAuthorizedOwnerStructuralResume(
          action,
          operation
        )
      ).toBe('synthetic-resumed')
      expect(mocks.verifyWritePermission).toHaveBeenCalledExactlyOnceWith(
        personalToken,
        repository
      )
      expect(operation).toHaveBeenCalledTimes(1)
      mocks.verifyWritePermission.mockResolvedValueOnce(false)
      await assert.rejects(
        GitHubProjectDelegation.runAuthorizedOwnerStructuralResume(
          action,
          operation
        ),
        /delegation/
      )
      expect(operation).toHaveBeenCalledTimes(1)
      mocks.verifyWritePermission.mockImplementationOnce(async () => {
        mocks.generation.mockResolvedValue(otherGeneration)
        return true
      })
      await assert.rejects(
        GitHubProjectDelegation.runAuthorizedOwnerStructuralResume(
          action,
          operation
        ),
        /delegation/
      )
      expect(operation).toHaveBeenCalledTimes(1)
      mocks.generation.mockResolvedValue(generation)
      const link = await mocks.state()
      mocks.state.mockResolvedValue({ ...link, delegation: undefined })
      await assert.rejects(
        GitHubProjectDelegation.runAuthorizedOwnerStructuralResume(
          action,
          operation
        ),
        /delegation/
      )
      expect(operation).toHaveBeenCalledTimes(1)
    } finally {
      Settings.githubSync = previous
    }
  })

  it('lets the current owner hold exact settlement authority after the original editor is removed', async () => {
    const revision = await storedGrant()
    mocks.project.mockResolvedValue({ owner_ref: ownerId, editors: [] })
    const binding = { projectId, ownerId, linkId, expectedRevision: revision }
    const result = await GitHubProjectDelegation.runAuthorizedOwnerSettlement(
      binding,
      async (scope, leases) => {
        expect(leases.binding).toEqual(binding)
        expect(await leases.reauthorize()).toEqual(scope)
        return scope
      }
    )
    expect(result).toEqual({ ...installation, revision })
    expect(mocks.projectLease).toHaveBeenCalledExactlyOnceWith(
      'gitSync',
      projectId,
      expect.any(Function)
    )
    expect(mocks.ownerLease).toHaveBeenCalledExactlyOnceWith(
      ownerId,
      expect.any(Function)
    )
    await assert.rejects(
      GitHubProjectDelegation.runAuthorizedOwnerSettlement(
        { ...binding, ownerId: otherId },
        vi.fn()
      ),
      /delegation/
    )
  })

  it('rejects outgoing settlement after an ownership epoch or OAuth generation change', async () => {
    const revision = await storedGrant()
    const binding = { projectId, ownerId, linkId, expectedRevision: revision }
    const operation = vi.fn()
    mocks.project.mockResolvedValueOnce({
      owner_ref: ownerId,
      editors: [],
      ownershipRevision: otherGeneration,
    })
    await assert.rejects(
      GitHubProjectDelegation.runAuthorizedOwnerSettlement(binding, operation),
      /delegation/
    )
    mocks.generation.mockResolvedValueOnce(otherGeneration)
    await assert.rejects(
      GitHubProjectDelegation.runAuthorizedOwnerSettlement(binding, operation),
      /delegation/
    )
    expect(operation).not.toHaveBeenCalled()
  })

  it('rejects a changed editor generation on a second check within the same held leases', async () => {
    const revision = await storedGrant()
    await assert.rejects(
      GitHubProjectDelegation.runAuthorizedMutation(
        { projectId, editorId, linkId, expectedRevision: revision },
        async (_, authority) => {
          mocks.project.mockResolvedValueOnce({
            owner_ref: ownerId,
            editors: [editorId],
            namedEditorGenerations: { [editorId]: otherEditorGeneration },
          })
          await authority.reauthorize()
        }
      ),
      /delegation/
    )
  })

  it('denies lost editor permission and a changed grant during owner lease acquisition', async () => {
    const revision = await storedGrant()
    const original = await mocks.state()
    const action = { projectId, editorId, linkId, expectedRevision: revision }
    const operation = vi.fn()
    mocks.ownerLease.mockImplementationOnce((_, run) => {
      mocks.project.mockResolvedValueOnce({ owner_ref: ownerId, editors: [] })
      return run(ownerLease)
    })
    await assert.rejects(
      GitHubProjectDelegation.runAuthorizedMutation(action, operation),
      /delegation/
    )
    mocks.ownerLease.mockImplementationOnce((_, run) => {
      mocks.state.mockResolvedValueOnce({
        ...original,
        delegationRevision: otherGeneration,
      })
      return run(ownerLease)
    })
    await assert.rejects(
      GitHubProjectDelegation.runAuthorizedMutation(action, operation),
      /delegation/
    )
    expect(operation).not.toHaveBeenCalled()
  })
})

describe('owner binding for a legacy repository', () => {
  const lastSyncCommit = 'a'.repeat(40)
  const request = {
    projectId,
    ownerId,
    linkId,
    expectedRevision: null,
    repoFullName: repository.repoFullName,
    defaultBranchName: repository.defaultBranchName,
    lastSyncCommit,
  }
  const legacy = {
    _id: linkId,
    repoFullName: request.repoFullName,
    defaultBranchName: request.defaultBranchName,
    lastSyncCommit,
    lastSyncVersion: 18,
    mergeStatus: /** @type {const} */ ('conflict'),
    unmergedBranchName: 'synthetic-preserved',
  }
  const projectLease = { assertHeldFor: vi.fn() }
  const ownerLease = { assertHeldFor: vi.fn() }

  beforeEach(() => {
    mocks.state.mockResolvedValue(legacy)
    mocks.getUserToken.mockResolvedValue('synthetic-personal-token')
    mocks.verifyLegacy.mockResolvedValue(42)
    mocks.bindLegacy.mockResolvedValue(true)
    mocks.projectLease.mockImplementation((_, __, run) => run(projectLease))
    mocks.ownerLease.mockImplementation((_, run) => run(ownerLease))
  })

  it('binds the current repository separately from the editor grant', async () => {
    assert.equal(
      await GitHubProjectDelegation.bindLegacyRepository(request),
      42
    )
    expect(mocks.verifyLegacy).toHaveBeenCalledExactlyOnceWith(
      'synthetic-personal-token',
      request.repoFullName,
      request.defaultBranchName,
      lastSyncCommit
    )
    expect(mocks.projectLease.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.ownerLease.mock.invocationCallOrder[0]
    )
    expect(projectLease.assertHeldFor).toHaveBeenCalledTimes(2)
    expect(ownerLease.assertHeldFor).toHaveBeenCalledTimes(2)
    expect(mocks.bindLegacy).toHaveBeenCalledExactlyOnceWith(
      projectId,
      legacy,
      42
    )
    expect(mocks.persist).not.toHaveBeenCalled()
  })

  it('rejects an editor, a stale anchor, and a browser-selected numeric ID before provider access', async () => {
    await assert.rejects(
      GitHubProjectDelegation.bindLegacyRepository({
        ...request,
        ownerId: editorId,
      }),
      /owner/
    )
    await assert.rejects(
      GitHubProjectDelegation.bindLegacyRepository({
        ...request,
        lastSyncCommit: 'b'.repeat(40),
      }),
      /changed/
    )
    await assert.rejects(
      GitHubProjectDelegation.bindLegacyRepository({ ...request, repoId: 42 }),
      /Invalid/
    )
    expect(mocks.verifyLegacy).not.toHaveBeenCalled()
    expect(mocks.bindLegacy).not.toHaveBeenCalled()
  })

  it('refuses a new connection or ownership revision during provider verification', async () => {
    mocks.verifyLegacy.mockImplementationOnce(async () => {
      mocks.generation.mockResolvedValueOnce(otherGeneration)
      return 42
    })
    await assert.rejects(
      GitHubProjectDelegation.bindLegacyRepository(request),
      /changed/
    )
    mocks.verifyLegacy.mockImplementationOnce(async () => {
      mocks.project.mockResolvedValueOnce({
        owner_ref: ownerId,
        editors: [editorId],
        ownershipRevision: otherGeneration,
      })
      return 42
    })
    await assert.rejects(
      GitHubProjectDelegation.bindLegacyRepository(request),
      /changed/
    )
    expect(mocks.bindLegacy).not.toHaveBeenCalled()
  })

  it('refuses an unverified provider, a replacement link, and a lost lease before the CAS', async () => {
    mocks.verifyLegacy.mockResolvedValueOnce(null)
    await assert.rejects(
      GitHubProjectDelegation.bindLegacyRepository(request),
      /verified/
    )
    mocks.verifyLegacy.mockImplementationOnce(async () => {
      mocks.state.mockResolvedValueOnce({ ...legacy, _id: otherId })
      return 42
    })
    await assert.rejects(
      GitHubProjectDelegation.bindLegacyRepository(request),
      /changed/
    )
    ownerLease.assertHeldFor
      .mockResolvedValueOnce(100000)
      .mockRejectedValueOnce(new Error('synthetic lease lost'))
    await assert.rejects(
      GitHubProjectDelegation.bindLegacyRepository(request),
      /lease lost/
    )
    expect(mocks.bindLegacy).not.toHaveBeenCalled()
  })

  it('changes only an absent numeric ID on the exact link and preserves the conflict and sync state', async () => {
    /** @type {typeof import('../../app/src/SyncStateManager.mjs')} */
    const { default: store } = await vi.importActual(
      '../../app/src/SyncStateManager.mjs'
    )
    mocks.updateOne.mockResolvedValueOnce({
      acknowledged: true,
      modifiedCount: 1,
    })
    const link = { ...legacy, _id: new Types.ObjectId(linkId) }
    expect(await store.bindLegacyRepository(projectId, link, 42)).toBe(true)
    const [filter, update] = mocks.updateOne.mock.calls[0]
    expect({ ...filter, _id: filter._id.toString() }).toMatchObject({
      ...legacy,
      projectId,
      repoId: { $exists: false },
      delegation: { $exists: false },
    })
    expect(update).toEqual({ $set: { repoId: 42 } })
  })
})

describe('delegation persistence', () => {
  it('matches the link document, repository and previous revision before removing a grant', async () => {
    /** @type {typeof import('../../app/src/SyncStateManager.mjs')} */
    const { default: store } = await vi.importActual(
      '../../app/src/SyncStateManager.mjs'
    )
    mocks.updateOne.mockResolvedValueOnce({ modifiedCount: 0 })
    const link = { _id: new Types.ObjectId(linkId), ...repository }
    const updated = await store.updateDelegation(
      projectId,
      link,
      generation,
      otherGeneration,
      null
    )
    expect(updated).toBe(false)
    const [filter, update, options] = mocks.updateOne.mock.calls[0]
    expect({ ...filter, _id: filter._id.toString() }).toEqual({
      projectId,
      ...repository,
      _id: linkId,
      delegationRevision: generation,
    })
    expect(update).toEqual({
      $set: { delegationRevision: otherGeneration },
      $unset: { delegation: '' },
    })
    expect(options).toEqual({ runValidators: true })
  })
})

// @ts-check
import assert from 'node:assert/strict'
import { beforeEach, expect, it, vi } from 'vitest'

const mocked = vi.hoisted(() => ({
  settings: {
    githubSync: {
      projectDelegationEnabled: false,
      projectDelegationWritesEnabled: false,
    },
  },
  readLink: vi.fn(),
  getProject: vi.fn(),
  getGitConnState: vi.fn(),
  getConnectionGeneration: vi.fn(),
  getProjectState: vi.fn(),
  refLedger: vi.fn(),
  recoverMixed: vi.fn(),
  personalJournal: vi.fn(),
  recoverPersonal: vi.fn(),
  getMergeOverview: vi.fn(),
  gitMerge: vi.fn(),
  runAuthorized: vi.fn(),
  enable: vi.fn(),
  bindLegacyRepository: vi.fn(),
  revoke: vi.fn(),
  lookup: vi.fn(),
  mint: vi.fn(),
}))

vi.mock('@overleaf/settings', () => ({ default: mocked.settings }))
vi.mock('../../app/src/SyncStateManager.mjs', () => ({
  default: {
    getProjectState: mocked.readLink,
    getRefUpdateLedger: mocked.refLedger,
    readPersonalAppendRecovery: mocked.personalJournal,
  },
}))
vi.mock('../../../../app/src/Features/Project/ProjectGetter.mjs', () => ({
  default: { promises: { getProject: mocked.getProject } },
}))
vi.mock('../../app/src/GitHubSyncHandler.mjs', () => ({
  default: {
    getGitConnState: mocked.getGitConnState,
    getProjectState: mocked.getProjectState,
    getMergeOverview: mocked.getMergeOverview,
  },
}))
vi.mock('../../app/src/GitMerge.mjs', () => ({
  doGitMerge: mocked.gitMerge,
}))
vi.mock(
  '../../../../app/src/Features/Authentication/AuthenticationController.mjs',
  () => ({
    default: { requireLogin: () => vi.fn() },
  })
)
vi.mock(
  '../../../../app/src/Features/Authorization/AuthorizationMiddleware.mjs',
  () => ({
    default: {
      ensureUserCanAdminProject: vi.fn(),
      ensureUserCanWriteProjectContent: vi.fn(),
    },
  })
)
vi.mock('../../app/src/GitHubPersonalAppendRecovery.mjs', () => ({
  recoverPersonalAppendAsOwner: mocked.recoverPersonal,
}))
vi.mock('../../app/src/GitHubDelegatedMixedRecovery.mjs', () => ({
  recoverMixedOperationAsOwner: mocked.recoverMixed,
}))
vi.mock('../../app/src/TokenManager.mjs', () => ({
  default: { getConnectionGeneration: mocked.getConnectionGeneration },
}))
vi.mock('../../app/src/GitHubProjectDelegation.mjs', () => ({
  default: {
    runAuthorized: mocked.runAuthorized,
    enable: mocked.enable,
    bindLegacyRepository: mocked.bindLegacyRepository,
    revoke: mocked.revoke,
  },
}))

const owner = 'a'.repeat(24)
const editor = 'b'.repeat(24)
const projectId = 'c'.repeat(24)
const linkId = 'd'.repeat(24)
const ownerGeneration = 'ba6f4225-f435-4590-825f-48cde93b399b'
const revision = '0ea8cd7e-3ede-45c7-907a-87fa598d07d5'
const repository = {
  repoFullName: 'group/project',
  repoId: 42,
  defaultBranchName: 'main',
}
const verified = { ...repository, installationId: 23 }
const state = {
  _id: linkId,
  ...repository,
  delegationRevision: revision,
  delegation: { ...verified, editorIds: [editor] },
  mergeStatus: 'conflict',
  unmergedBranchName: 'overleaf-fixture',
}

/** @type {typeof import('../../app/src/GitHubDelegatedSync.mjs').default} */
let DelegatedSync
/** @type {typeof import('../../app/src/GitHubSyncController.mjs').default} */
let Controller
/** @type {typeof import('../../app/src/GitSyncErrors.mjs').PermissionDeniedError} */
let PermissionDeniedError

beforeEach(async () => {
  vi.resetAllMocks()
  mocked.settings.githubSync.projectDelegationEnabled = true
  mocked.settings.githubSync.projectDelegationWritesEnabled = false
  DelegatedSync = (await import('../../app/src/GitHubDelegatedSync.mjs'))
    .default
  Controller = (await import('../../app/src/GitHubSyncController.mjs')).default
  const errors = await import('../../app/src/GitSyncErrors.mjs')
  PermissionDeniedError = errors.PermissionDeniedError
  DelegatedSync.configureInstallationClient({
    verifyRepositoryInstallation: mocked.lookup,
    mintToken: mocked.mint,
  })
  mocked.readLink.mockResolvedValue(state)
  mocked.personalJournal.mockResolvedValue(null)
  mocked.getProject.mockResolvedValue({ owner_ref: owner })
  mocked.getGitConnState.mockResolvedValue(false)
  mocked.getConnectionGeneration.mockResolvedValue(null)
  mocked.lookup.mockResolvedValue(verified)
  mocked.mint.mockResolvedValue({
    getAccessToken: () => 'synthetic-installation-token',
  })
})

it('keeps delegation disabled without the explicit runtime gate', async () => {
  mocked.settings.githubSync.projectDelegationEnabled = false
  await assert.rejects(
    DelegatedSync.enable(projectId, owner, {
      expectedRevision: revision,
      editorIds: [editor],
    }),
    /unavailable/
  )
  expect(mocked.lookup).not.toHaveBeenCalled()
})

it('exposes ready merge state to an unlinked eligible editor without exposing the installation', async () => {
  mocked.runAuthorized.mockImplementation((_, operation) =>
    operation({ ...verified, revision })
  )
  const project = await DelegatedSync.state(projectId, editor, {
    mode: 'delegated',
    revision,
  })
  expect(project).toMatchObject({
    mergeStatus: 'conflict',
    unmergedBranchName: 'overleaf-fixture',
    capability: {
      personal: 'unchecked',
      delegated: { revision },
      manage: null,
    },
  })
  expect(JSON.stringify(project)).not.toContain('installationId')
  expect(mocked.getGitConnState).not.toHaveBeenCalled()
  expect(mocked.getConnectionGeneration).not.toHaveBeenCalled()
  expect(mocked.getProjectState).not.toHaveBeenCalled()
})

it('keeps a separately eligible delegation choice visible if personal connection verification fails', async () => {
  mocked.runAuthorized.mockImplementation((_, operation) =>
    operation({ ...verified, revision })
  )
  mocked.getGitConnState.mockRejectedValue(
    new Error('fixture provider unavailable')
  )
  const project = await DelegatedSync.state(projectId, editor, {})
  expect(project).toMatchObject({
    mergeStatus: 'conflict',
    capability: { personal: 'no-permission', delegated: { revision } },
  })
  expect(mocked.mint).not.toHaveBeenCalled()
})

it('advertises clean writes only in the enabled exact delegated revision', async () => {
  mocked.runAuthorized.mockImplementation((_, operation) =>
    operation({ ...verified, revision })
  )
  const selected = { mode: /** @type {const} */ ('delegated'), revision }
  expect(
    (await DelegatedSync.state(projectId, editor, selected)).capability
      .delegated
  ).toEqual({ revision })
  mocked.settings.githubSync.projectDelegationWritesEnabled = true
  expect(
    (await DelegatedSync.state(projectId, editor, selected)).capability
      .delegated
  ).toEqual({
    revision,
    cleanWrites: true,
  })
  expect(
    (await DelegatedSync.state(projectId, editor, {})).capability.delegated
  ).toEqual({
    revision,
    cleanWrites: true,
  })
})

it('returns the recognized pending-pull code without exposing internal diagnostics in preview', async () => {
  const { GitHubPullPendingError } =
    await import('../../app/src/GitSyncErrors.mjs')
  mocked.runAuthorized.mockImplementation((_, operation) =>
    operation({ ...verified, revision })
  )
  mocked.getMergeOverview.mockRejectedValue(new GitHubPullPendingError())
  const preview = response()
  await Controller.getMergeOverview(
    { ...editorRequest, query: { mode: 'delegated', revision } },
    preview,
    assert.fail
  )
  expect(preview.status).toHaveBeenCalledExactlyOnceWith(409)
  expect(preview.json).toHaveBeenCalledExactlyOnceWith({
    code: 'pull-pending',
    message: expect.stringContaining('recovery'),
  })
})

it('withholds linked repository metadata from a disconnected writer outside the grant', async () => {
  mocked.runAuthorized.mockRejectedValue(
    new PermissionDeniedError('fixture denied', { status: 403 })
  )

  expect(await DelegatedSync.state(projectId, editor, {})).toEqual({
    mergeStatus: 'need-permission',
    capability: { personal: 'connect', delegated: null, manage: null },
  })
  expect(mocked.getProjectState).not.toHaveBeenCalled()
  expect(mocked.lookup).not.toHaveBeenCalled()
})

it.each([{ repoId: undefined }, { defaultBranchName: null }])(
  'preserves personal state without offering management for an unbound link (%j)',
  async missingBinding => {
    mocked.readLink.mockResolvedValue({
      ...state,
      ...missingBinding,
      delegation: undefined,
      delegationRevision: undefined,
    })
    const personal = {
      mergeStatus: 'conflict',
      repoFullName: repository.repoFullName,
      unmergedBranchName: state.unmergedBranchName,
    }
    mocked.getGitConnState.mockResolvedValue(true)
    mocked.getProjectState.mockResolvedValue(personal)

    expect(await DelegatedSync.state(projectId, owner, {})).toEqual({
      ...personal,
      capability: { personal: 'ready', delegated: null, manage: null },
    })
    await assert.rejects(
      DelegatedSync.enable(projectId, owner, {
        expectedRevision: null,
        editorIds: [editor],
      }),
      /link or delegation revision changed/
    )
    expect(mocked.lookup).not.toHaveBeenCalled()
  }
)

it('keeps initial management available to the owner of a bound link', async () => {
  mocked.readLink.mockResolvedValue({
    ...state,
    delegation: undefined,
    delegationRevision: undefined,
  })
  mocked.getGitConnState.mockResolvedValue(true)
  const personal = {
    mergeStatus: 'clean',
    repoFullName: repository.repoFullName,
  }
  mocked.getProjectState.mockResolvedValue(personal)

  expect(await DelegatedSync.state(projectId, owner, {})).toEqual({
    ...personal,
    capability: {
      personal: 'ready',
      delegated: null,
      manage: { revision: null, editorIds: [] },
    },
  })
  expect(mocked.lookup).not.toHaveBeenCalled()
})

it('rejects direct browser installation authority and non-owner requests before provider lookup', async () => {
  await assert.rejects(
    DelegatedSync.enable(projectId, owner, {
      expectedRevision: revision,
      editorIds: [editor],
      installationId: 23,
    }),
    /Invalid/
  )
  await assert.rejects(
    DelegatedSync.enable(projectId, editor, {
      expectedRevision: revision,
      editorIds: [editor],
    }),
    /owner/
  )
  expect(mocked.lookup).not.toHaveBeenCalled()

  mocked.getConnectionGeneration.mockResolvedValue(ownerGeneration)
  mocked.enable.mockResolvedValue(revision)
  expect(
    await DelegatedSync.enable(projectId, owner, {
      expectedRevision: revision,
      editorIds: [editor],
    })
  ).toBe(revision)
  expect(mocked.lookup).toHaveBeenCalledExactlyOnceWith(repository)
  expect(mocked.enable).toHaveBeenCalledExactlyOnceWith({
    projectId,
    ownerId: owner,
    expectedRevision: revision,
    editorIds: [editor],
    expectedAuthority: {
      linkId,
      ownershipRevision: null,
      connectionGeneration: ownerGeneration,
      editorGenerations: { [editor]: null },
    },
    installation: verified,
  })
})

it('checks the exact installation and requests read scope between local authority checks', async () => {
  mocked.runAuthorized.mockImplementation((_, operation) =>
    operation({ ...verified, revision })
  )
  mocked.mint.mockResolvedValue({
    getAccessToken: () => 'synthetic-installation-token',
  })
  const run = DelegatedSync.readCredentialRunner(projectId, editor, {
    mode: 'delegated',
    revision,
  })
  const operation = vi.fn().mockResolvedValue('synthetic-result')
  expect(await run(operation)).toBe('synthetic-result')
  expect(mocked.runAuthorized).toHaveBeenCalledTimes(2)
  for (const [authority] of mocked.runAuthorized.mock.calls) {
    expect(authority).toEqual({
      projectId,
      editorId: editor,
      expectedRevision: revision,
    })
  }
  expect(mocked.mint).toHaveBeenCalledExactlyOnceWith({
    repositoryId: 42,
    installationId: 23,
    contents: 'read',
  })
  expect(operation).toHaveBeenCalledExactlyOnceWith(
    'synthetic-installation-token',
    expect.objectContaining(verified)
  )

  mocked.lookup.mockResolvedValue({ ...verified, installationId: 99 })
  await assert.rejects(run(operation), /changed/)
  expect(mocked.mint).toHaveBeenCalledTimes(1)
})

it('does not mint or fall back to the actor’s personal credentials on denied authorization', async () => {
  mocked.runAuthorized.mockRejectedValue(
    new PermissionDeniedError('fixture denied', { status: 403 })
  )
  const run = DelegatedSync.readCredentialRunner(projectId, editor, {
    mode: 'delegated',
    revision,
  })
  await assert.rejects(run(vi.fn()), /fixture denied/)
  expect(mocked.lookup).not.toHaveBeenCalled()
  expect(mocked.mint).not.toHaveBeenCalled()
  expect(mocked.getGitConnState).not.toHaveBeenCalled()
})

function response() {
  return { status: vi.fn().mockReturnThis(), json: vi.fn() }
}

const editorRequest = {
  params: { project_id: projectId },
  session: { user: { _id: editor } },
}

it('routes an explicit preview through read authority and retains personal dispatch as the default', async () => {
  mocked.runAuthorized.mockImplementation((_, operation) =>
    operation({ ...verified, revision })
  )
  const result = { mergeStatus: 'clean' }
  mocked.getMergeOverview.mockResolvedValue(result)
  const delegatedResponse = response()
  await Controller.getMergeOverview(
    { ...editorRequest, query: { mode: 'delegated', revision } },
    delegatedResponse,
    assert.fail
  )
  expect(delegatedResponse.status).not.toHaveBeenCalled()
  expect(delegatedResponse.json).toHaveBeenCalledExactlyOnceWith(result)
  expect(mocked.getMergeOverview).toHaveBeenNthCalledWith(
    1,
    editor,
    projectId,
    {
      token: 'synthetic-installation-token',
      scope: { ...verified, revision },
    }
  )
  expect(mocked.mint).toHaveBeenCalledExactlyOnceWith({
    installationId: 23,
    repositoryId: 42,
    contents: 'read',
  })

  const personalResponse = response()
  await Controller.getMergeOverview(
    editorRequest,
    personalResponse,
    assert.fail
  )
  expect(personalResponse.json).toHaveBeenCalledExactlyOnceWith(result)
  expect(mocked.getMergeOverview).toHaveBeenNthCalledWith(2, editor, projectId)
  expect(mocked.mint).toHaveBeenCalledTimes(1)
})

it('withholds the preview result when authority changes during provider reads', async () => {
  mocked.runAuthorized
    .mockImplementationOnce((_, operation) =>
      operation({ ...verified, revision })
    )
    .mockRejectedValueOnce(
      new PermissionDeniedError('revision no longer current', { status: 403 })
    )
  mocked.getMergeOverview.mockResolvedValue({
    commits: [{ message: 'synthetic private commit' }],
  })
  const res = response()
  await Controller.getMergeOverview(
    { ...editorRequest, query: { mode: 'delegated', revision } },
    res,
    assert.fail
  )
  expect(mocked.runAuthorized).toHaveBeenCalledTimes(2)
  expect(mocked.getMergeOverview).toHaveBeenCalledTimes(1)
  expect(res.status).toHaveBeenCalledExactlyOnceWith(403)
  expect(res.json).toHaveBeenCalledExactlyOnceWith({
    message: 'GitHub project delegation request failed',
  })
})

it('blocks delegated writes before token acquisition and leaves personal sync unchanged', async () => {
  const req = {
    ...editorRequest,
    body: { mode: 'delegated', revision, message: 'Synthetic commit' },
  }
  const blocked = response()
  await Controller.gitMerge(req, blocked, assert.fail)
  expect(blocked.status).toHaveBeenCalledExactlyOnceWith(501)
  expect(blocked.json).toHaveBeenCalledExactlyOnceWith({
    message: 'GitHub project delegation request failed',
  })
  expect(mocked.runAuthorized).not.toHaveBeenCalled()
  expect(mocked.lookup).not.toHaveBeenCalled()
  expect(mocked.mint).not.toHaveBeenCalled()
  expect(mocked.gitMerge).not.toHaveBeenCalled()

  const result = { mergeStatus: 'clean', repoFullName: 'group/project' }
  mocked.gitMerge.mockResolvedValue(result)
  const personal = response()
  await Controller.gitMerge(
    { ...editorRequest, body: { message: 'Synthetic commit' } },
    personal,
    assert.fail
  )
  expect(personal.json).toHaveBeenCalledExactlyOnceWith(result)
  expect(mocked.gitMerge).toHaveBeenCalledExactlyOnceWith(
    editor,
    projectId,
    'Synthetic commit',
    undefined
  )
})

it('omits management routes when disabled and allows local revocation without an installation client', async () => {
  const Router = (await import('../../app/src/GitHubSyncRouter.mjs')).default
  const webRouter = {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  }
  const route = '/project/:project_id/github-sync/delegation'
  mocked.settings.githubSync.projectDelegationEnabled = false
  Router.apply(webRouter)
  expect(webRouter.put).not.toHaveBeenCalled()
  expect(webRouter.delete).not.toHaveBeenCalledWith(
    route,
    expect.any(Function),
    expect.any(Function),
    expect.any(Function)
  )
  mocked.settings.githubSync.projectDelegationEnabled = true
  DelegatedSync.configureInstallationClient(undefined)
  Router.apply(webRouter)
  expect(webRouter.delete).toHaveBeenCalledWith(
    route,
    expect.any(Function),
    expect.any(Function),
    Controller.revokeDelegation
  )
  mocked.revoke.mockResolvedValue(revision)
  const ownerResponse = response()
  await Controller.revokeDelegation(
    {
      ...editorRequest,
      session: { user: { _id: owner } },
      body: { expectedRevision: revision },
    },
    ownerResponse,
    assert.fail
  )
  expect(ownerResponse.json).toHaveBeenCalledExactlyOnceWith({ revision })
  expect(mocked.revoke).toHaveBeenCalledExactlyOnceWith({
    projectId,
    ownerId: owner,
    expectedRevision: revision,
  })
  const ownerState = await DelegatedSync.state(projectId, owner, {})
  expect(ownerState.capability).toEqual({
    personal: 'connect',
    delegated: null,
    manage: { revision, editorIds: [editor] },
  })
  expect(mocked.lookup).not.toHaveBeenCalled()
  expect(mocked.mint).not.toHaveBeenCalled()
})

it('registers recovery with base delegation and discloses attempts only to the current owner', async () => {
  const Router = (await import('../../app/src/GitHubSyncRouter.mjs')).default
  const Authorization = (
    await import('../../../../app/src/Features/Authorization/AuthorizationMiddleware.mjs')
  ).default
  const router = { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() }
  const route = '/project/:project_id/github-sync/delegation/recovery'
  mocked.settings.githubSync.projectDelegationEnabled = false
  Router.apply(router)
  expect(router.post.mock.calls.some(([path]) => path === route)).toBe(false)
  mocked.settings.githubSync.projectDelegationEnabled = true
  mocked.settings.githubSync.projectDelegationWritesEnabled = true
  Router.apply(router)
  expect(router.post).toHaveBeenCalledWith(
    route,
    expect.any(Function),
    Authorization.ensureUserCanAdminProject,
    Controller.recoverDelegation
  )
  expect(router.get).toHaveBeenCalledWith(
    route,
    expect.any(Function),
    Authorization.ensureUserCanAdminProject,
    Controller.getDelegationRecovery
  )
  mocked.readLink.mockResolvedValue({
    ...state,
    pendingPull: { attemptId: ownerGeneration },
    personalMergeId: 'fixture',
  })
  const denied = response()
  await Controller.getDelegationRecovery(editorRequest, denied, assert.fail)
  expect(denied.status).toHaveBeenCalledExactlyOnceWith(403)
  expect(mocked.readLink).not.toHaveBeenCalled()
  const allowed = response()
  const ownerRequest = { ...editorRequest, session: { user: { _id: owner } } }
  await Controller.getDelegationRecovery(ownerRequest, allowed, assert.fail)
  expect(allowed.json).toHaveBeenCalledExactlyOnceWith({
    attempts: [
      {
        direction: 'incoming',
        attemptId: ownerGeneration,
        expectedRevision: revision,
      },
    ],
    personalSyncInFlight: true,
  })

  mocked.readLink.mockResolvedValue({
    ...state,
    pendingPull: { attemptId: ownerGeneration, mixed: {} },
  })
  const mixed = response()
  await Controller.getDelegationRecovery(ownerRequest, mixed, assert.fail)
  expect(mixed.json).toHaveBeenCalledExactlyOnceWith({
    attempts: [
      {
        direction: 'mixed',
        attemptId: ownerGeneration,
        expectedRevision: revision,
      },
    ],
    personalSyncInFlight: false,
  })
  expect(mocked.recoverMixed).not.toHaveBeenCalled()
  expect(mocked.lookup).not.toHaveBeenCalled()
  expect(mocked.mint).not.toHaveBeenCalled()

  const mixedBody = {
    direction: 'mixed',
    attemptId: ownerGeneration,
    expectedRevision: revision,
  }
  const deniedMixed = response()
  await Controller.recoverDelegation(
    { ...editorRequest, body: mixedBody },
    deniedMixed,
    assert.fail
  )
  expect(deniedMixed.status).toHaveBeenCalledExactlyOnceWith(403)
  const wrongDirection = response()
  await Controller.recoverDelegation(
    { ...ownerRequest, body: { ...mixedBody, direction: 'incoming' } },
    wrongDirection,
    assert.fail
  )
  expect(wrongDirection.status).toHaveBeenCalledExactlyOnceWith(409)
  expect(mocked.recoverMixed).not.toHaveBeenCalled()
  mocked.recoverMixed.mockResolvedValue({ outcome: 'settled' })
  const settled = response()
  await Controller.recoverDelegation(
    { ...ownerRequest, body: mixedBody },
    settled,
    assert.fail
  )
  expect(mocked.recoverMixed).toHaveBeenCalledExactlyOnceWith(
    expect.any(Object),
    {
      projectId,
      ownerId: owner,
      linkId,
      attemptId: ownerGeneration,
      expectedRevision: revision,
    }
  )
  expect(settled.json).toHaveBeenCalledExactlyOnceWith({ outcome: 'settled' })

  const stale = response()
  await Controller.recoverDelegation(
    {
      ...ownerRequest,
      body: {
        direction: 'incoming',
        attemptId: ownerGeneration,
        expectedRevision: ownerGeneration,
      },
    },
    stale,
    assert.fail
  )
  expect(stale.status).toHaveBeenCalledExactlyOnceWith(409)
  expect(stale.json).toHaveBeenCalledExactlyOnceWith({
    code: 'attempt-changed',
    message: expect.stringContaining('Refresh'),
  })
})

it('offers and posts an exact owner personal attempt with delegated writes and OAuth off', async () => {
  const attemptId = ownerGeneration
  const Router = (await import('../../app/src/GitHubSyncRouter.mjs')).default
  const router = { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() }
  Router.apply(router)
  expect(
    router.post.mock.calls.some(([path]) =>
      path.endsWith('/delegation/recovery')
    )
  ).toBe(true)
  mocked.readLink.mockResolvedValue({
    _id: linkId,
    ...repository,
    mergeStatus: 'clean',
    personalMergeId: attemptId,
  })
  mocked.personalJournal.mockResolvedValue({
    phase: 'prepared',
    intent: { ownerId: owner, ownershipRevision: null },
  })
  const model = await DelegatedSync.state(projectId, owner, {})
  expect(model.capability).toMatchObject({
    personal: 'connect',
    personalAppendRecovery: true,
  })
  expect(
    (await DelegatedSync.state(projectId, editor, {})).capability
  ).not.toHaveProperty('personalAppendRecovery')

  const ownerRequest = { ...editorRequest, session: { user: { _id: owner } } }
  const allowed = response()
  const body = { direction: 'personal-append', attemptId, linkId }
  await Controller.getDelegationRecovery(ownerRequest, allowed, assert.fail)
  expect(allowed.json).toHaveBeenCalledExactlyOnceWith({
    attempts: [body],
    personalSyncInFlight: true,
  })
  const denied = response()
  await Controller.recoverDelegation(
    { ...editorRequest, body },
    denied,
    assert.fail
  )
  expect(denied.status).toHaveBeenCalledExactlyOnceWith(403)
  const poll = response()
  await Controller.recoverDelegation(
    { ...ownerRequest, body: { ...body, linkId: editor } },
    poll,
    assert.fail
  )
  expect(poll.status).toHaveBeenCalledExactlyOnceWith(409)
  expect(mocked.recoverPersonal).not.toHaveBeenCalled()
  mocked.recoverPersonal.mockResolvedValue({
    outcome: 'settled',
    effect: 'not-dispatched',
  })
  const confirmed = response()
  await Controller.recoverDelegation(
    { ...ownerRequest, body },
    confirmed,
    assert.fail
  )
  expect(mocked.recoverPersonal).toHaveBeenCalledExactlyOnceWith({
    projectId,
    ownerId: owner,
    linkId,
    attemptId,
  })
  expect(confirmed.json).toHaveBeenCalledExactlyOnceWith({
    outcome: 'settled',
    effect: 'not-dispatched',
  })
  expect(mocked.mint).not.toHaveBeenCalled()

  mocked.personalJournal.mockRejectedValueOnce(new Error('ledger read timeout'))
  const otherwiseUsable = await DelegatedSync.state(projectId, owner, {})
  expect(otherwiseUsable.capability).toMatchObject({ personal: 'connect' })
  expect(otherwiseUsable.capability).not.toHaveProperty(
    'personalAppendRecovery'
  )

  mocked.getProject.mockResolvedValue({
    owner_ref: owner,
    ownershipRevision: revision,
  })
  const transferred = response()
  await Controller.getDelegationRecovery(ownerRequest, transferred, assert.fail)
  expect(transferred.json).toHaveBeenCalledExactlyOnceWith({
    attempts: [],
    personalSyncInFlight: true,
  })
})

it('advertises and dispatches binding only for the current eligible owner through the protected route', async () => {
  const Router = (await import('../../app/src/GitHubSyncRouter.mjs')).default
  const Authorization = (
    await import('../../../../app/src/Features/Authorization/AuthorizationMiddleware.mjs')
  ).default
  const webRouter = {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  }
  const route = '/project/:project_id/github-sync/repository-binding'
  mocked.settings.githubSync.projectDelegationEnabled = false
  Router.apply(webRouter)
  expect(webRouter.put).not.toHaveBeenCalled()
  mocked.settings.githubSync.projectDelegationEnabled = true
  Router.apply(webRouter)
  expect(webRouter.put).toHaveBeenCalledWith(
    route,
    expect.any(Function),
    Authorization.ensureUserCanAdminProject,
    Controller.bindLegacyRepository
  )

  const binding = {
    linkId,
    repoFullName: repository.repoFullName,
    defaultBranchName: repository.defaultBranchName,
    lastSyncCommit: 'a'.repeat(40),
    expectedRevision: null,
  }
  mocked.readLink.mockResolvedValue({ _id: linkId, ...binding })
  mocked.getGitConnState.mockResolvedValue(true)
  mocked.getGitConnState.mockResolvedValueOnce(false)
  mocked.getConnectionGeneration.mockResolvedValue(ownerGeneration)
  mocked.getProjectState.mockResolvedValue({
    mergeStatus: 'clean',
    repoFullName: binding.repoFullName,
  })
  expect(
    (await DelegatedSync.state(projectId, owner, {})).capability.manage
  ).toBeNull()
  expect(
    (await DelegatedSync.state(projectId, editor, {})).capability.manage
  ).toBeNull()
  expect(
    (await DelegatedSync.state(projectId, owner, {})).capability.manage
  ).toEqual({
    revision: null,
    editorIds: [],
    legacyBinding: binding,
  })

  const ownerRequest = { ...editorRequest, session: { user: { _id: owner } } }
  const rejected = response()
  await Controller.bindLegacyRepository(
    { ...ownerRequest, body: { ...binding, repoId: 99, ownerId: editor } },
    rejected,
    assert.fail
  )
  expect(rejected.status).toHaveBeenCalledExactlyOnceWith(400)
  expect(mocked.bindLegacyRepository).not.toHaveBeenCalled()

  const bound = response()
  mocked.bindLegacyRepository.mockResolvedValue(42)
  await Controller.bindLegacyRepository(
    { ...ownerRequest, body: binding },
    bound,
    assert.fail
  )
  expect(bound.json).toHaveBeenCalledExactlyOnceWith({ repoId: 42 })
  expect(mocked.bindLegacyRepository).toHaveBeenCalledExactlyOnceWith({
    ...binding,
    projectId,
    ownerId: owner,
  })
  DelegatedSync.configureInstallationClient(undefined)
  expect(
    (await DelegatedSync.state(projectId, owner, {})).capability.manage
  ).toBeNull()
  const unavailable = response()
  await Controller.bindLegacyRepository(
    { ...ownerRequest, body: binding },
    unavailable,
    assert.fail
  )
  expect(unavailable.status).toHaveBeenCalledExactlyOnceWith(404)
  expect(mocked.bindLegacyRepository).toHaveBeenCalledTimes(1)
  expect(mocked.enable).not.toHaveBeenCalled()
  expect(mocked.mint).not.toHaveBeenCalled()
})

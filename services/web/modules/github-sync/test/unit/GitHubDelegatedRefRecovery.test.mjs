// @ts-check
import assert from 'node:assert/strict'
import { beforeEach, expect, it, vi } from 'vitest'

import {
  inspectPendingOutgoingRef,
  settlePendingOutgoingRefAsOwner,
} from '../../app/src/GitHubDelegatedRefRecovery.mjs'

const mocks = vi.hoisted(() => ({
  settings: { githubSync: { projectDelegationEnabled: true } },
  lock: vi.fn(),
  ownerLock: vi.fn(),
  ownerReauthorize: vi.fn(),
  generation: vi.fn(),
  settle: vi.fn(),
  reauthorize: vi.fn(),
  projectProof: vi.fn(),
  ownerProof: vi.fn(),
  pending: vi.fn(),
  local: vi.fn(),
  primary: vi.fn(),
  majority: vi.fn(),
  lean: vi.fn(),
  verify: vi.fn(),
  mint: vi.fn(),
  egress: vi.fn(),
  fetch: vi.fn(),
}))

vi.mock('@overleaf/settings', () => ({ default: mocks.settings }))
vi.mock('node:perf_hooks', () => ({ performance: { now: () => 1000 } }))
vi.mock('@overleaf/fetch-utils', () => ({ fetchJsonWithResponse: mocks.fetch }))
vi.mock(
  '../../../../app/src/Features/Integrations/ProviderHttpsAgent.mjs',
  () => ({ withProviderHttpsAgent: mocks.egress })
)
vi.mock('../../app/src/GitHubProjectDelegation.mjs', () => ({
  default: {
    runAuthorizedMutation: mocks.lock,
    runAuthorizedOwnerRecovery: mocks.ownerLock,
  },
}))
vi.mock('../../app/src/TokenManager.mjs', () => ({
  default: { getConnectionGeneration: mocks.generation },
}))
vi.mock('../../app/src/SyncStateManager.mjs', () => ({
  default: {
    getRefUpdateLedger: mocks.pending,
    settleConfirmedOutgoingRef: mocks.settle,
  },
}))
vi.mock('../../app/models/githubSyncProjectStates.mjs', () => ({
  GitHubSyncProjectStates: { findOne: mocks.local },
}))

const request = {
  projectId: 'a'.repeat(24),
  editorId: 'b'.repeat(24),
  linkId: 'c'.repeat(24),
  expectedRevision: '29d907d6-044f-4edf-87d6-b116b855c7bd',
  attemptId: 'be47063e-741f-44a7-924e-68e66f763941',
}
const repo = {
  repoId: 42,
  repoFullName: 'test/synthetic',
  defaultBranchName: 'release/main',
  installationId: 588,
}
const scope = { ...repo, revision: request.expectedRevision }
const old = '1'.repeat(40)
const next = '2'.repeat(40)
const different = '3'.repeat(40)
const ref = 'refs/heads/release/main'
const recoveryAuthority = {
  ownerId: 'f'.repeat(24),
  ownershipRevision: null,
  connectionGeneration: '41d95b24-f0b5-495f-9d78-6ebc09b6a78b',
  installationId: repo.installationId,
}
const ownerLink = {
  ...repo,
  _id: request.linkId,
  delegationRevision: request.expectedRevision,
}
const intent = {
  ...request,
  repoId: repo.repoId,
  repoFullName: repo.repoFullName,
  ref,
  expectedHead: old,
  intendedHead: next,
  expectedVersion: 19,
  intendedVersion: 23,
  recoveryAuthority,
}
const oldLink = {
  lastSyncCommit: old,
  lastSyncVersion: intent.expectedVersion,
  mergeStatus: 'clean',
}
const newLink = {
  lastSyncCommit: next,
  lastSyncVersion: intent.intendedVersion,
  mergeStatus: 'clean',
}
const client = {
  verifyRepositoryInstallation: mocks.verify,
  mintToken: mocks.mint,
}
const ownerRequest = {
  projectId: request.projectId,
  ownerId: recoveryAuthority.ownerId,
  linkId: request.linkId,
  expectedRevision: request.expectedRevision,
  attemptId: request.attemptId,
}

/** @param {string} head */
function reply(head) {
  return {
    response: { status: 200 },
    json: { ref, object: { type: 'commit', sha: head } },
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.settings.githubSync.projectDelegationEnabled = true
  mocks.lock.mockImplementation((binding, operation) =>
    operation(scope, {
      project: { assertHeldFor: mocks.projectProof },
      owner: { assertHeldFor: mocks.ownerProof },
      reauthorize: mocks.reauthorize,
      binding,
    })
  )
  mocks.ownerLock.mockImplementation((_, operation) =>
    operation(ownerLink, {
      project: { assertHeldFor: mocks.projectProof },
      owner: { assertHeldFor: mocks.ownerProof },
      ownershipRevision: recoveryAuthority.ownershipRevision,
      reauthorize: mocks.ownerReauthorize,
    })
  )
  mocks.ownerReauthorize.mockResolvedValue(ownerLink)
  mocks.generation.mockResolvedValue(recoveryAuthority.connectionGeneration)
  mocks.settle.mockImplementation(async (_intent, _owner, authorize) => {
    await authorize()
    return true
  })
  mocks.reauthorize.mockResolvedValue(scope)
  mocks.projectProof.mockResolvedValue(45_000)
  mocks.ownerProof.mockResolvedValue(45_000)
  mocks.pending.mockResolvedValue({ pending: intent })
  mocks.verify.mockResolvedValue(repo)
  mocks.mint.mockResolvedValue({
    repositoryId: repo.repoId,
    contents: 'read',
    expiresAt: Date.now() + 60_000,
    getAccessToken: () => 'synthetic-read-token',
  })
  mocks.egress.mockImplementation((_, __, options) => options)
  mocks.fetch.mockResolvedValue(reply(old))
  mocks.local.mockReturnValue({ read: mocks.primary })
  mocks.primary.mockReturnValue({ readConcern: mocks.majority })
  mocks.majority.mockReturnValue({ lean: mocks.lean })
  mocks.lean.mockResolvedValue(oldLink)
})

it('lets the bound current owner settle only exact intended evidence with a read-only provider call', async () => {
  mocks.fetch.mockResolvedValue(reply(next))
  mocks.lean.mockResolvedValue(newLink)
  expect(await settlePendingOutgoingRefAsOwner(client, ownerRequest)).toBe(true)
  expect(mocks.ownerLock).toHaveBeenCalledOnce()
  expect(mocks.lock).not.toHaveBeenCalled()
  expect(mocks.settle).toHaveBeenCalledExactlyOnceWith(
    intent,
    {
      ownerId: ownerRequest.ownerId,
      linkRevision: ownerRequest.expectedRevision,
    },
    expect.any(Function)
  )
  expect(mocks.fetch).toHaveBeenCalledExactlyOnceWith(
    expect.any(String),
    expect.objectContaining({ method: 'GET', redirect: 'error' })
  )
  expect(mocks.mint).toHaveBeenCalledWith(
    expect.objectContaining({ contents: 'read' })
  )
})

it.each(['revoked', 'replaced'])(
  'settles exact completed evidence after the grant is %s',
  async grantState => {
    const revision = 'c5a2c500-5ee6-422c-8e4d-47ef61eb32b8'
    const current = {
      ...ownerLink,
      delegationRevision: revision,
      ...(grantState === 'replaced' && { delegation: { installationId: 900 } }),
    }
    mocks.fetch.mockResolvedValue(reply(next))
    mocks.lean.mockResolvedValue(newLink)
    mocks.ownerReauthorize.mockResolvedValue(current)
    mocks.ownerLock.mockImplementationOnce((_, operation) =>
      operation(current, {
        project: { assertHeldFor: mocks.projectProof },
        owner: { assertHeldFor: mocks.ownerProof },
        reauthorize: mocks.ownerReauthorize,
        ownershipRevision: null,
      })
    )
    expect(
      await settlePendingOutgoingRefAsOwner(client, {
        ...ownerRequest,
        expectedRevision: revision,
      })
    ).toBe(true)
    expect(mocks.local).toHaveBeenCalledWith(
      expect.objectContaining({ delegationRevision: revision }),
      expect.any(Object),
      expect.any(Object)
    )
    expect(mocks.settle).toHaveBeenCalledWith(
      intent,
      { ownerId: ownerRequest.ownerId, linkRevision: revision },
      expect.any(Function)
    )
    expect(mocks.mint).toHaveBeenCalledWith({
      repositoryId: repo.repoId,
      installationId: repo.installationId,
      contents: 'read',
    })
  }
)

it('keeps a pre-existing receipt without recorded owner authority pending', async () => {
  const { recoveryAuthority: _, ...legacy } = intent
  mocks.pending.mockResolvedValue({ pending: legacy })
  mocks.fetch.mockResolvedValue(reply(next))
  mocks.lean.mockResolvedValue(newLink)
  expect(await settlePendingOutgoingRefAsOwner(client, ownerRequest)).toBe(
    false
  )
  expect(mocks.fetch).not.toHaveBeenCalled()
  expect(mocks.settle).not.toHaveBeenCalled()
})

it('keeps the hold when the authenticated owner is different from the original owner', async () => {
  mocks.lean.mockResolvedValue(newLink)
  expect(
    await settlePendingOutgoingRefAsOwner(client, {
      ...ownerRequest,
      ownerId: 'e'.repeat(24),
    })
  ).toBe(false)
  expect(mocks.verify).not.toHaveBeenCalled()
  expect(mocks.settle).not.toHaveBeenCalled()
})

it('keeps the hold when the original owner has a different GitHub connection', async () => {
  mocks.generation.mockResolvedValue('c5a2c500-5ee6-422c-8e4d-47ef61eb32b8')
  mocks.lean.mockResolvedValue(newLink)
  await assert.rejects(
    settlePendingOutgoingRefAsOwner(client, ownerRequest),
    /pending/
  )
  expect(mocks.verify).not.toHaveBeenCalled()
  expect(mocks.settle).not.toHaveBeenCalled()
})

it('keeps the hold after an ownership change even if the same owner subsequently returns', async () => {
  mocks.pending.mockResolvedValue({
    pending: {
      ...intent,
      recoveryAuthority: {
        ...recoveryAuthority,
        ownershipRevision: 'c5a2c500-5ee6-422c-8e4d-47ef61eb32b8',
      },
    },
  })
  expect(await settlePendingOutgoingRefAsOwner(client, ownerRequest)).toBe(
    false
  )
  expect(mocks.verify).not.toHaveBeenCalled()
  expect(mocks.settle).not.toHaveBeenCalled()
})

it('declines read-back against a substituted installation or ref', async () => {
  mocks.lean.mockResolvedValue(newLink)
  mocks.verify.mockResolvedValueOnce({ ...repo, installationId: 999 })
  await assert.rejects(
    settlePendingOutgoingRefAsOwner(client, ownerRequest),
    /pending/
  )
  expect(mocks.mint).not.toHaveBeenCalled()
  mocks.fetch.mockResolvedValueOnce({
    ...reply(next),
    json: { ...reply(next).json, ref: 'refs/heads/another' },
  })
  await assert.rejects(
    settlePendingOutgoingRefAsOwner(client, ownerRequest),
    /could not be verified/
  )
  expect(mocks.settle).not.toHaveBeenCalled()
})

it('leaves an old or changed local checkpoint fenced even if the ref could match', async () => {
  mocks.fetch.mockResolvedValue(reply(next))
  expect(await settlePendingOutgoingRefAsOwner(client, ownerRequest)).toBe(
    false
  )
  mocks.lean.mockResolvedValue({
    ...newLink,
    lastSyncVersion: intent.expectedVersion,
  })
  expect(await settlePendingOutgoingRefAsOwner(client, ownerRequest)).toBe(
    false
  )
  expect(mocks.fetch).not.toHaveBeenCalled()
  expect(mocks.settle).not.toHaveBeenCalled()
})

it('does not settle old or unrelated remote heads with an already-intended checkpoint', async () => {
  mocks.lean.mockResolvedValue(newLink)
  mocks.fetch
    .mockResolvedValueOnce(reply(old))
    .mockResolvedValueOnce(reply(different))
  expect(await settlePendingOutgoingRefAsOwner(client, ownerRequest)).toBe(
    false
  )
  expect(await settlePendingOutgoingRefAsOwner(client, ownerRequest)).toBe(
    false
  )
  expect(mocks.fetch).toHaveBeenCalledTimes(2)
  expect(mocks.settle).not.toHaveBeenCalled()
})

it('keeps exact intended evidence fenced if the grant changes at the final commit boundary', async () => {
  mocks.fetch.mockResolvedValue(reply(next))
  mocks.lean.mockResolvedValue(newLink)
  mocks.ownerReauthorize
    .mockResolvedValueOnce(ownerLink)
    .mockResolvedValueOnce(ownerLink)
    .mockResolvedValueOnce(ownerLink)
    .mockRejectedValueOnce(new Error('synthetic lost ownership'))
  await assert.rejects(
    settlePendingOutgoingRefAsOwner(client, ownerRequest),
    /could not be confirmed/
  )
  expect(mocks.settle).toHaveBeenCalledOnce()
  expect(mocks.fetch).toHaveBeenCalledOnce()
})

it('reports an observation of the expected remote and local anchors through exact read-only authority', async () => {
  expect(await inspectPendingOutgoingRef(client, request)).toEqual({
    remoteRef: 'expected',
    localCheckpoint: 'expected',
  })
  expect(mocks.pending.mock.calls).toEqual([
    [repo.repoId, ref],
    [repo.repoId, ref],
  ])
  expect(mocks.mint).toHaveBeenCalledExactlyOnceWith({
    repositoryId: repo.repoId,
    installationId: repo.installationId,
    contents: 'read',
  })
  expect(mocks.fetch).toHaveBeenCalledExactlyOnceWith(
    'https://api.github.com/repos/test/synthetic/git/ref/heads/release%2Fmain',
    expect.objectContaining({
      method: 'GET',
      redirect: 'error',
      signal: expect.any(AbortSignal),
      headers: expect.objectContaining({
        Authorization: 'Bearer synthetic-read-token',
      }),
    })
  )
  expect(mocks.primary).toHaveBeenCalledExactlyOnceWith('primary')
  expect(mocks.majority).toHaveBeenCalledExactlyOnceWith('majority')
  expect(mocks.reauthorize).toHaveBeenCalledTimes(2)
})

it('reports the intended remote anchor independently of the durable local checkpoint', async () => {
  mocks.fetch.mockResolvedValue(reply(next))
  expect(await inspectPendingOutgoingRef(client, request)).toEqual({
    remoteRef: 'intended',
    localCheckpoint: 'expected',
  })
  mocks.lean.mockResolvedValue(newLink)
  expect(await inspectPendingOutgoingRef(client, request)).toEqual({
    remoteRef: 'intended',
    localCheckpoint: 'intended',
  })
})

it('does not inspect a pending attempt owned by a different actor', async () => {
  mocks.pending.mockResolvedValue({
    pending: { ...intent, editorId: 'e'.repeat(24) },
  })
  await assert.rejects(inspectPendingOutgoingRef(client, request), /pending/i)
  expect(mocks.verify).not.toHaveBeenCalled()
  expect(mocks.fetch).not.toHaveBeenCalled()
})

it('fails closed without an active editor grant or when disabled', async () => {
  mocks.settings.githubSync.projectDelegationEnabled = false
  await assert.rejects(
    inspectPendingOutgoingRef(client, request),
    /unavailable/
  )
  expect(mocks.lock).not.toHaveBeenCalled()
  mocks.settings.githubSync.projectDelegationEnabled = true
  mocks.lock.mockRejectedValueOnce(
    new Error('synthetic actor no longer authorized')
  )
  await assert.rejects(
    inspectPendingOutgoingRef(client, request),
    /no longer authorized/
  )
  expect(mocks.pending).not.toHaveBeenCalled()
  expect(mocks.fetch).not.toHaveBeenCalled()
})

it('preserves uncertainty for unrelated branch heads and incomplete local checkpoints', async () => {
  mocks.fetch.mockResolvedValue(reply(different))
  mocks.lean.mockResolvedValue({
    ...newLink,
    lastSyncVersion: intent.expectedVersion,
  })
  expect(await inspectPendingOutgoingRef(client, request)).toEqual({
    remoteRef: 'other',
    localCheckpoint: 'other',
  })
  const [filter] = mocks.local.mock.calls[0]
  expect(filter).toEqual({
    _id: request.linkId,
    projectId: request.projectId,
    repoId: repo.repoId,
    repoFullName: repo.repoFullName,
    defaultBranchName: repo.defaultBranchName,
    delegationRevision: request.expectedRevision,
  })
})

it('rejects a changed receipt even with the same attempt ID and same observed branch', async () => {
  mocks.pending
    .mockResolvedValueOnce({ pending: intent })
    .mockResolvedValueOnce({ pending: { ...intent, intendedVersion: 24 } })
  await assert.rejects(inspectPendingOutgoingRef(client, request), /pending/i)
  expect(mocks.fetch).toHaveBeenCalledOnce()
  expect(mocks.local).not.toHaveBeenCalled()
})

it('does not accept a ref-only intent without history versions', async () => {
  mocks.pending.mockResolvedValueOnce({
    pending: { ...intent, expectedVersion: undefined },
  })
  await assert.rejects(inspectPendingOutgoingRef(client, request), /pending/i)
  expect(mocks.verify).not.toHaveBeenCalled()
})

it('rechecks held authority before returning the observed remote or local result', async () => {
  mocks.reauthorize
    .mockResolvedValueOnce(scope)
    .mockRejectedValueOnce(new Error('synthetic membership revoked after GET'))
  await assert.rejects(
    inspectPendingOutgoingRef(client, request),
    /revoked after GET/
  )
  expect(mocks.fetch).toHaveBeenCalledOnce()
  expect(mocks.local).toHaveBeenCalledOnce()
})

it('does not use a substituted provider installation, a write token or an exhausted lease', async () => {
  mocks.verify.mockResolvedValueOnce({ ...repo, installationId: 1 })
  await assert.rejects(inspectPendingOutgoingRef(client, request), /pending/i)
  expect(mocks.mint).not.toHaveBeenCalled()
  mocks.mint.mockResolvedValueOnce({
    contents: 'write',
    repositoryId: repo.repoId,
  })
  await assert.rejects(inspectPendingOutgoingRef(client, request), /pending/i)
  mocks.ownerProof.mockResolvedValueOnce(8_000)
  await assert.rejects(inspectPendingOutgoingRef(client, request), /pending/i)
  expect(mocks.fetch).not.toHaveBeenCalled()
})

it('never treats a malformed, redirected or mismatched provider result as an exact ref observation', async () => {
  mocks.fetch
    .mockResolvedValueOnce({
      ...reply(next),
      json: { ...reply(next).json, ref: 'refs/heads/other' },
    })
    .mockResolvedValueOnce({
      ...reply(next),
      json: { ...reply(next).json, object: { type: 'tag', sha: next } },
    })
    .mockRejectedValueOnce(new Error('synthetic private redirect URL'))
  for (let i = 0; i < 3; ++i)
    await assert.rejects(inspectPendingOutgoingRef(client, request), {
      message: 'GitHub pending ref could not be verified',
    })
  expect(mocks.fetch).toHaveBeenCalledTimes(3)
  expect(mocks.local).not.toHaveBeenCalled()
})

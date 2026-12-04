// @ts-check
import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { beforeEach, expect, it, vi } from 'vitest'

import { recoverPersonalAppendAsOwner } from '../../app/src/GitHubPersonalAppendRecovery.mjs'

const mocks = vi.hoisted(() => ({
  run: vi.fn(),
  withCredential: vi.fn(),
  authorizeOwner: vi.fn(),
  authorizeCredential: vi.fn(),
  read: vi.fn(),
  retire: vi.fn(),
  settle: vi.fn(),
  snapshot: vi.fn(),
  observe: vi.fn(),
}))
vi.mock('../../app/src/GitHubProjectDelegation.mjs', () => ({
  default: { runAuthorizedPersonalAppendRecovery: mocks.run },
}))
vi.mock('../../app/src/SyncStateManager.mjs', () => ({
  default: {
    readPersonalAppendRecovery: mocks.read,
    retirePreparedPersonalAppend: mocks.retire,
    settleObservedPersonalAppend: mocks.settle,
  },
}))
vi.mock('../../app/src/HistoryManager.mjs', () => ({
  default: { getCheckpointSnapshot: mocks.snapshot },
}))
vi.mock('../../app/src/GitHubApiClient.mjs', () => ({
  default: { observePersonalAppendCommit: mocks.observe },
}))

const ownerId = '1'.repeat(24)
const projectId = '2'.repeat(24)
const linkId = '3'.repeat(24)
const attemptId = '123e4567-e89b-42d3-a456-426614174009'
const expectedHead = 'a'.repeat(40)
const observedCommit = 'b'.repeat(40)
const authority = { projectId, ownerId, linkId, attemptId }
const snapshot = { 'main.tex': { data: { content: 'after' } } }
const snapshotDigest = createHash('sha256')
  .update(
    JSON.stringify([
      'github-pull-project-content-v1',
      [['main.tex', '5c80f32d7908f9c0730c009c70915ab560722778']],
    ])
  )
  .digest('hex')
const intent = {
  ...authority,
  ownershipRevision: null,
  actorId: '4'.repeat(24),
  repositoryNodeId: 'R_synthetic',
  refNodeId: 'REF_synthetic',
  repoId: 42,
  repoFullName: 'sample/private-repo',
  defaultBranchName: 'main',
  expectedHead,
  expectedTreeOid: 'c'.repeat(40),
  expectedVersion: 3,
  intendedVersion: 4,
  snapshotDigest,
}
const link = { _id: linkId, personalMergeId: attemptId }
const token = 'synthetic-owner-read-token'

beforeEach(() => {
  vi.resetAllMocks()
  mocks.run.mockImplementation(async (_, operation) =>
    operation(link, {
      ownershipRevision: null,
      reauthorize: mocks.authorizeOwner,
      withOwnerCredential: mocks.withCredential,
    })
  )
  mocks.withCredential.mockImplementation(async operation =>
    operation(token, mocks.authorizeCredential)
  )
  mocks.authorizeOwner.mockResolvedValue(link)
  mocks.authorizeCredential.mockResolvedValue(link)
  mocks.read.mockResolvedValue({ phase: 'dispatching', intent })
  mocks.snapshot.mockResolvedValue(snapshot)
  mocks.retire.mockImplementation((item, authorize) => authorize(item))
  mocks.settle.mockImplementation((item, _phase, _commit, authorize) =>
    authorize(item)
  )
  mocks.observe.mockResolvedValue(observedCommit)
})

it('retires an exact prepared attempt without loading provider credentials or History', async () => {
  mocks.read.mockResolvedValue({ phase: 'prepared', intent })
  expect(await recoverPersonalAppendAsOwner(authority)).toEqual({
    outcome: 'settled',
    effect: 'not-dispatched',
  })
  expect(mocks.run).toHaveBeenCalledExactlyOnceWith(
    authority,
    expect.any(Function)
  )
  expect(mocks.authorizeOwner).toHaveBeenCalled()
  expect(mocks.withCredential).not.toHaveBeenCalled()
  expect(mocks.snapshot).not.toHaveBeenCalled()
  expect(mocks.observe).not.toHaveBeenCalled()
})

it.each(/** @type {const} */ (['dispatching', 'verified']))(
  'settles %s with exact Git and durable History evidence',
  async phase => {
    mocks.read.mockResolvedValue({
      phase,
      intent,
      ...(phase === 'verified' && { commitOid: observedCommit }),
    })
    expect(await recoverPersonalAppendAsOwner(authority)).toEqual({
      outcome: 'settled',
      effect: 'observed',
    })
    expect(mocks.snapshot).toHaveBeenCalledExactlyOnceWith(projectId, 4)
    expect(mocks.observe).toHaveBeenCalledExactlyOnceWith(token, {
      repoId: 42,
      repositoryNodeId: 'R_synthetic',
      repoFullName: 'sample/private-repo',
      defaultBranchName: 'main',
      refId: 'REF_synthetic',
      expectedHeadOid: expectedHead,
      expectedTreeOid: intent.expectedTreeOid,
      ...(phase === 'verified' && { confirmedCommitOid: observedCommit }),
    })
    expect(mocks.settle).toHaveBeenCalledExactlyOnceWith(
      intent,
      phase,
      observedCommit,
      expect.any(Function)
    )
    expect(mocks.authorizeCredential.mock.calls.length).toBeGreaterThanOrEqual(
      2
    )
    expect(mocks.retire).not.toHaveBeenCalled()
  }
)

it('refuses expired Git observation at the settlement authorization boundary', async () => {
  const now = vi.spyOn(performance, 'now').mockReturnValue(100)
  try {
    mocks.settle.mockImplementation(
      async (item, _phase, _commit, authorize) => {
        expect(await authorize(item)).toBe(true)
        now.mockReturnValue(10_101)
        return authorize(item)
      }
    )
    expect(await recoverPersonalAppendAsOwner(authority)).toEqual({
      outcome: 'unresolved',
      reason: 'attempt-changed',
    })
  } finally {
    now.mockRestore()
  }
})

it('keeps a pending attempt when the expected remote effect is inconclusive', async () => {
  mocks.observe.mockResolvedValue(null)
  expect(await recoverPersonalAppendAsOwner(authority)).toEqual({
    outcome: 'unresolved',
    reason: 'ref-pending',
  })
  expect(mocks.settle).not.toHaveBeenCalled()
  expect(mocks.retire).not.toHaveBeenCalled()
})

it('does no provider observation when the sealed History digest changed', async () => {
  mocks.snapshot.mockResolvedValue({
    'main.tex': { data: { content: 'other' } },
  })
  expect(await recoverPersonalAppendAsOwner(authority)).toEqual({
    outcome: 'unresolved',
    reason: 'checkpoint-changed',
  })
  expect(mocks.observe).not.toHaveBeenCalled()
  expect(mocks.settle).not.toHaveBeenCalled()
})

it('requires the original owner, ownership epoch and exact local attempt', async () => {
  for (const change of [
    { ownerId: '5'.repeat(24) },
    { ownershipRevision: '123e4567-e89b-42d3-a456-426614174006' },
    { attemptId: '123e4567-e89b-42d3-a456-426614174008' },
  ]) {
    mocks.read.mockResolvedValue({
      phase: 'prepared',
      intent: { ...intent, ...change },
    })
    expect(await recoverPersonalAppendAsOwner(authority)).toEqual({
      outcome: 'unresolved',
      reason: 'attempt-changed',
    })
  }
  expect(mocks.retire).not.toHaveBeenCalled()
  expect(mocks.withCredential).not.toHaveBeenCalled()
})

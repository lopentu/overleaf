// @ts-check
import assert from 'node:assert/strict'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import api from '../../app/src/GitHubApiClient.mjs'
import HistoryManager from '../../app/src/HistoryManager.mjs'
import SyncStateManager from '../../app/src/SyncStateManager.mjs'
import { runPersonalAppend } from '../../app/src/GitHubPersonalAppendSync.mjs'

vi.mock('../../app/src/GitHubApiClient.mjs', () => ({
  default: {
    getPersonalAppendTarget: vi.fn(),
    readPersonalAppendTree: vi.fn(),
    appendPersonalCommit: vi.fn(),
  },
}))
vi.mock('../../app/src/HistoryManager.mjs', () => ({
  default: {
    getCheckpointSnapshot: vi.fn(),
    getCheckpointFileBytes: vi.fn(),
  },
}))
vi.mock('../../app/src/SyncStateManager.mjs', () => ({
  default: {
    preparePersonalAppend: vi.fn(),
    beginPersonalAppend: vi.fn(),
    verifyPersonalAppend: vi.fn(),
    finishPersonalAppend: vi.fn(),
    retirePreparedPersonalAppend: vi.fn(),
  },
}))

const baseline = {
  projectId: '1'.repeat(24),
  linkId: '2'.repeat(24),
  attemptId: '123e4567-e89b-42d3-a456-426614174000',
  actorId: '3'.repeat(24),
  ownerId: '4'.repeat(24),
  ownershipRevision: null,
  connectionGeneration: '123e4567-e89b-42d3-a456-426614174001',
  repoId: 71,
  repoFullName: 'sample/private-repository',
  defaultBranchName: 'main',
  repositoryNodeId: 'R_sample',
  expectedHead: '5'.repeat(40),
  expectedVersion: 7,
  intendedVersion: 8,
}
const priorTree = '6b4d9612602e59ca4a15aa6c93f7a68ec1dced68'
const expectedTree = 'ffe1e8d7f112c97c4ba16c2160bb1c82e1aba039'
const nextCommit = '6'.repeat(40)
const assertOwned = vi.fn(async (/** @type {number} */ minimumMs) => minimumMs)
const append = vi.mocked(api.appendPersonalCommit)
const store = vi.mocked(SyncStateManager)
const history = vi.mocked(HistoryManager)
const events = /** @type {string[]} */ ([])

function run() {
  return runPersonalAppend({
    baseline,
    token: 'synthetic-oauth',
    message: { headline: 'Apply lab edits' },
    assertOwned,
  })
}

beforeEach(() => {
  vi.resetAllMocks()
  events.length = 0
  assertOwned.mockResolvedValue(Number.MAX_SAFE_INTEGER)
  vi.mocked(api.getPersonalAppendTarget).mockResolvedValue({
    repoId: 71,
    repoFullName: baseline.repoFullName,
    defaultBranchName: 'main',
    repositoryNodeId: 'R_sample',
    refId: 'REF_sample',
    headOid: baseline.expectedHead,
    headTreeOid: priorTree,
  })
  vi.mocked(api.readPersonalAppendTree).mockResolvedValue({
    sha: priorTree,
    truncated: false,
    tree: [
      {
        path: 'main.tex',
        mode: '100644',
        type: 'blob',
        sha: 'ee2363a4dfc456efa66b2e71979a1f8f8f07a208',
      },
    ],
  })
  history.getCheckpointSnapshot.mockImplementation(async (_, version) => ({
    'main.tex': { data: { content: version === 7 ? 'before' : 'after' } },
  }))
  history.getCheckpointFileBytes.mockResolvedValue(Buffer.from('after'))
  store.preparePersonalAppend.mockImplementation(async () => {
    events.push('prepare')
    return true
  })
  store.beginPersonalAppend.mockImplementation(async () => {
    events.push('begin')
    return true
  })
  store.verifyPersonalAppend.mockImplementation(async () => {
    events.push('verify')
    return true
  })
  store.finishPersonalAppend.mockImplementation(async () => {
    events.push('finish')
    return true
  })
  store.retirePreparedPersonalAppend.mockResolvedValue(true)
})

describe('Personal GitHub append orchestration', () => {
  it('seals the exact result tree and confirms one bounded dispatch before settlement', async () => {
    append.mockImplementation(async (_, __, ___, beforeDispatch) => {
      events.push('preflight')
      await beforeDispatch()
      events.push('post')
      return { commitOid: nextCommit }
    })
    assert.equal(await run(), true)
    expect(events).toEqual([
      'prepare',
      'preflight',
      'begin',
      'post',
      'verify',
      'finish',
    ])
    const [intent] = store.preparePersonalAppend.mock.calls[0]
    expect(intent).toMatchObject({
      ...baseline,
      refNodeId: 'REF_sample',
      expectedTreeOid: expectedTree,
      snapshotDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    })
    expect(append.mock.calls[0][2]).toEqual({
      expectedHeadOid: baseline.expectedHead,
      expectedTreeOid: expectedTree,
      clientMutationId: baseline.attemptId,
      message: { headline: 'Apply lab edits' },
      additions: [{ path: 'main.tex', bytes: Buffer.from('after') }],
      deletions: [],
    })
    expect(store.finishPersonalAppend).toHaveBeenCalledExactlyOnceWith(
      intent,
      nextCommit,
      expect.any(Function)
    )
    expect(store.retirePreparedPersonalAppend).not.toHaveBeenCalled()
  })

  it('retires a prepared attempt if provider preflight fails before dispatch admission', async () => {
    append.mockRejectedValue(new Error('provider preflight unavailable'))
    await assert.rejects(run(), /preflight unavailable/)
    expect(store.retirePreparedPersonalAppend).toHaveBeenCalledOnce()
    expect(store.beginPersonalAppend).not.toHaveBeenCalled()
    expect(store.finishPersonalAppend).not.toHaveBeenCalled()
  })

  it('leaves an ambiguous dispatched attempt pending without a second write', async () => {
    append.mockImplementation(async (_, __, ___, beforeDispatch) => {
      await beforeDispatch()
      throw new Error('ambiguous provider write')
    })
    await assert.rejects(run(), /ambiguous provider write/)
    expect(append).toHaveBeenCalledOnce()
    expect(store.beginPersonalAppend).toHaveBeenCalledOnce()
    expect(store.retirePreparedPersonalAppend).not.toHaveBeenCalled()
    expect(store.verifyPersonalAppend).not.toHaveBeenCalled()
  })

  it('retires a prepared attempt when the lease is too short for a complete dispatch', async () => {
    assertOwned.mockImplementation(async minimumMs => {
      if (minimumMs > 7_000)
        throw new Error('too little lease time for the request')
      return 7_000
    })
    store.beginPersonalAppend.mockImplementation((intent, authorize) =>
      authorize(intent)
    )
    append.mockImplementation(async (_, __, ___, beforeDispatch) => {
      await beforeDispatch()
      events.push('post')
      return { commitOid: nextCommit }
    })

    await assert.rejects(run(), /too little lease time/)
    expect(events).not.toContain('post')
    expect(store.retirePreparedPersonalAppend).toHaveBeenCalledOnce()
    expect(store.verifyPersonalAppend).not.toHaveBeenCalled()
  })

  it('stops an admitted write when the dispatch-time lease is lost', async () => {
    store.beginPersonalAppend.mockImplementation(async () => {
      assertOwned.mockRejectedValue(new Error('lost acting credential lease'))
      return true
    })
    append.mockImplementation(async (_, __, ___, beforeDispatch) => {
      await beforeDispatch()
      events.push('post')
      return { commitOid: nextCommit }
    })
    await assert.rejects(run(), /lost acting credential lease/)
    expect(events).not.toContain('post')
    expect(store.retirePreparedPersonalAppend).not.toHaveBeenCalled()
    expect(store.verifyPersonalAppend).not.toHaveBeenCalled()
  })

  it('returns without a provider call for identical History snapshots', async () => {
    history.getCheckpointSnapshot.mockResolvedValue({
      'main.tex': { data: { content: 'same' } },
    })
    assert.equal(await run(), false)
    expect(api.getPersonalAppendTarget).not.toHaveBeenCalled()
    expect(store.preparePersonalAppend).not.toHaveBeenCalled()
  })
})

// @ts-check
import assert from 'node:assert/strict'
import { beforeEach, expect, it, vi } from 'vitest'
import { runDelegatedMixedUnderLease } from '../../app/src/GitHubDelegatedMixedSync.mjs'

const mocks = vi.hoisted(() => ({
  settings: {
    githubSync: {
      projectDelegationEnabled: true,
      projectDelegationWritesEnabled: true,
      projectDelegationMixedWritesEnabled: false,
    },
  },
  read: vi.fn(),
  files: vi.fn(),
  getDiff: vi.fn(),
  localBytes: vi.fn(),
  targets: vi.fn(),
  plan: vi.fn(),
  admit: vi.fn(),
  holds: vi.fn(),
  armed: vi.fn(),
  commit: vi.fn(),
  seal: vi.fn(),
  apply: vi.fn(),
  local: vi.fn(),
  claim: vi.fn(),
  ref: vi.fn(),
  verify: vi.fn(),
  finish: vi.fn(),
}))
vi.mock('@overleaf/settings', () => ({ default: mocks.settings }))
vi.mock('../../app/src/GitHubAppSnapshotReader.mjs', async importOriginal => ({
  ...(await importOriginal()),
  createGitHubAppSnapshotReader: () => mocks.read,
}))
vi.mock('../../app/src/GitHubDelegatedChangePlan.mjs', () => ({
  readDelegatedFileCheckpoints: mocks.files,
}))
vi.mock('../../app/src/GitHubDelegatedMixedPlan.mjs', () => ({
  planDelegatedMixedDocuments: mocks.plan,
}))
vi.mock('../../app/src/GitMerge.mjs', () => ({
  captureImportTargets: mocks.targets,
}))
vi.mock('../../app/src/HistoryManager.mjs', () => ({
  default: {
    getCheckpointFileTreeDiff: mocks.getDiff,
    getCheckpointFileBytes: mocks.localBytes,
  },
}))
vi.mock('../../app/src/GitHubDelegatedMixedJournal.mjs', () => ({
  admitMixedOperation: mocks.admit,
  matchesMixedJournal: mocks.holds,
  matchesMixedPublication: mocks.armed,
  sealMixedCommit: mocks.seal,
  claimMixedRefDispatch: mocks.claim,
  verifyMixedOutcome: mocks.verify,
  finishMixedOperationUnderLease: mocks.finish,
}))
vi.mock('../../app/src/GitHubDelegatedMixedLocal.mjs', () => ({
  applyMixedLocalDocuments: mocks.apply,
  observeMixedLocalCheckpoint: mocks.local,
}))
vi.mock('../../app/src/GitHubDelegatedCommit.mjs', () => ({
  writeDelegatedFastForwardCommit: mocks.commit,
}))
vi.mock('../../app/src/GitHubDelegatedRefUpdate.mjs', () => ({
  updateDelegatedRefUnderLease: mocks.ref,
}))

const scope = {
  repoId: 77,
  installationId: 313,
  defaultBranchName: 'main',
  repoFullName: 'fixture/source',
  revision: '0ea8cd7e-3ede-45c7-907a-87fa598d07d5',
}
const refs = {
  original: '1'.repeat(40),
  parent: '2'.repeat(40),
  result: '3'.repeat(40),
  other: '4'.repeat(40),
  parentTree: '5'.repeat(40),
  resultTree: '6'.repeat(40),
}
const binding = {
  projectId: 'a'.repeat(24),
  editorId: 'b'.repeat(24),
  linkId: 'c'.repeat(24),
  expectedRevision: scope.revision,
}
const checkpoint = {
  historyVersion: 10,
  historyDigest: '7'.repeat(64),
  documents: [],
}
const plan = {
  remoteTreeSha: refs.parentTree,
  resultTreeSha: refs.resultTree,
  checkpoint: {
    projectId: binding.projectId,
    remoteCommit: refs.parent,
    baseVersion: 5,
    currentVersion: 9,
  },
  incoming: [],
  outgoing: [],
}
const done = {
  mergeStatus: 'clean',
  repoFullName: scope.repoFullName,
  unmergedBranchName: null,
}
/** @type {Parameters<typeof runDelegatedMixedUnderLease>} */
const args = /** @type {any} */ ([
  {},
  scope,
  { binding, reauthorize: async () => scope },
  {
    link: {
      delegation: {
        ownerId: 'f'.repeat(24),
        ownershipRevision: null,
        connectionGeneration: '3aec54b7-9acb-4d4d-a692-d2f133742792',
      },
    },
    current: {},
    previous: {},
    baseVersion: 5,
    currentVersion: 9,
    message: 'synthetic',
    read: { snapshot: {}, treeHeads: {} },
    authorizeCheckpoint: async () => {},
  },
])

/** @param {string} sha */
function remote(sha) {
  return {
    snapshot: { baseCommit: refs.parent, remoteCommit: sha },
    treeHeads: {
      base: refs.parentTree,
      remote: sha === refs.result ? refs.resultTree : refs.parentTree,
    },
  }
}
beforeEach(() => {
  vi.resetAllMocks()
  mocks.settings.githubSync.projectDelegationMixedWritesEnabled = true
  mocks.files.mockReturnValue({
    kind: 'verified',
    base: new Map(),
    current: new Map(),
    remote: new Map(),
  })
  mocks.plan.mockResolvedValue(plan)
  mocks.admit.mockResolvedValue({ plan })
  mocks.holds.mockResolvedValue(true)
  mocks.armed.mockResolvedValue(true)
  mocks.commit.mockResolvedValue(refs.result)
  mocks.seal.mockResolvedValue(true)
  mocks.apply.mockResolvedValue({ outcome: 'local-verified', ...checkpoint })
  mocks.local.mockResolvedValue(checkpoint)
  mocks.claim.mockResolvedValue(true)
  mocks.ref.mockImplementation(async (_, __, ___, ___request, record) => {
    await record({ attemptId: 'synthetic-ref-claim' })
    await ___.reauthorize()
    return { outcome: 'confirmed', attemptId: 'synthetic-ref-claim' }
  })
  mocks.read.mockResolvedValue(remote(refs.result))
  mocks.verify.mockResolvedValue(true)
  mocks.finish.mockResolvedValue(true)
})

it('is opt-in and performs durable admission, local proof, one publication and a verified checkout', async () => {
  mocks.settings.githubSync.projectDelegationMixedWritesEnabled = false
  expect(await runDelegatedMixedUnderLease(...args)).toBeNull()
  expect(mocks.admit).not.toHaveBeenCalled()
  mocks.settings.githubSync.projectDelegationMixedWritesEnabled = true
  expect(await runDelegatedMixedUnderLease(...args)).toEqual(done)
  expect(mocks.commit.mock.calls[0][3]).toMatchObject({
    parentCommit: refs.parent,
    expectedParentTree: refs.parentTree,
    expectedResultTree: refs.resultTree,
  })
  expect(mocks.ref).toHaveBeenCalledOnce()
  expect(mocks.ref.mock.calls[0][3]).toMatchObject({
    expectedHead: refs.parent,
    intendedHead: refs.result,
  })
  expect(mocks.armed).toHaveBeenCalledOnce()
  expect(mocks.claim.mock.invocationCallOrder[0]).toBeGreaterThan(
    mocks.apply.mock.invocationCallOrder[0]
  )
  expect(mocks.verify.mock.invocationCallOrder[0]).toBeGreaterThan(
    mocks.claim.mock.invocationCallOrder[0]
  )
  expect(mocks.finish).toHaveBeenCalledOnce()
})

it('leaves an uncertain publication pending when fresh read-back sees the old ref or diverged History', async () => {
  mocks.ref.mockImplementation(async (_, __, ___, ___request, record) => {
    await record({ attemptId: 'synthetic-ref-claim' })
    return { outcome: 'uncertain', attemptId: 'synthetic-ref-claim' }
  })
  mocks.read.mockResolvedValue(remote(refs.parent))
  await assert.rejects(runDelegatedMixedUnderLease(...args), /needs review/)
  expect(mocks.ref).toHaveBeenCalledOnce()
  expect(mocks.finish).not.toHaveBeenCalled()
  mocks.read.mockResolvedValue(remote(refs.result))
  mocks.local.mockResolvedValueOnce(checkpoint).mockResolvedValueOnce(null)
  await assert.rejects(runDelegatedMixedUnderLease(...args), /needs review/)
  expect(mocks.ref).toHaveBeenCalledTimes(2)
  expect(mocks.finish).not.toHaveBeenCalled()
})

it('never sends a ref request when local application or its final pre-publication read fails', async () => {
  mocks.apply.mockResolvedValueOnce({ outcome: 'unresolved' })
  await assert.rejects(runDelegatedMixedUnderLease(...args), /needs review/)
  expect(mocks.ref).not.toHaveBeenCalled()
  mocks.local.mockResolvedValueOnce(null)
  await assert.rejects(runDelegatedMixedUnderLease(...args), /needs review/)
  expect(mocks.claim).not.toHaveBeenCalled()
  expect(mocks.finish).not.toHaveBeenCalled()
})

it('settles an uncertain acknowledgement only after independent intended Git and local read-back', async () => {
  mocks.ref.mockImplementation(async (_, __, approved, ___request, record) => {
    await record({ attemptId: 'synthetic-ref-claim' })
    await approved.reauthorize()
    return { outcome: 'uncertain', attemptId: 'synthetic-ref-claim' }
  })
  expect(await runDelegatedMixedUnderLease(...args)).toEqual(done)
  expect(mocks.ref).toHaveBeenCalledOnce()
  expect(mocks.read).toHaveBeenCalledTimes(2)
  expect(mocks.finish).toHaveBeenCalledOnce()
})

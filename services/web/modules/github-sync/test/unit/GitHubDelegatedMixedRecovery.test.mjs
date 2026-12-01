// @ts-check
import assert from 'node:assert/strict'
import { beforeEach, expect, it, vi } from 'vitest'
import { recoverMixedOperationAsOwner } from '../../app/src/GitHubDelegatedMixedRecovery.mjs'

const mocks = vi.hoisted(() => ({
  authorized: vi.fn(),
  load: vi.fn(),
  held: vi.fn(),
  observe: vi.fn(),
  local: vi.fn(),
  settle: vi.fn(),
  connection: vi.fn(),
}))
vi.mock('../../app/src/GitHubProjectDelegation.mjs', () => ({
  default: { runAuthorizedOwnerRecovery: mocks.authorized },
}))
vi.mock('../../app/src/TokenManager.mjs', () => ({
  default: { getConnectionGeneration: mocks.connection },
}))
vi.mock('../../app/src/GitHubAppSnapshotReader.mjs', () => ({
  createGitHubAppSnapshotReader: () => mocks.observe,
}))
vi.mock('../../app/src/GitHubDelegatedMixedJournal.mjs', () => ({
  loadOwnerMixedPublication: mocks.load,
  matchesOwnerMixedPublication: mocks.held,
  settleMixedOperation: mocks.settle,
}))
vi.mock('../../app/src/GitHubDelegatedMixedLocal.mjs', () => ({
  observeMixedRecoveryCheckpoint: mocks.local,
}))

const authority = {
  projectId: '1'.repeat(24),
  ownerId: '2'.repeat(24),
  linkId: '3'.repeat(24),
  expectedRevision: '0ea8cd7e-3ede-45c7-907a-87fa598d07d5',
}
const attemptId = 'c7a26045-dc2d-416e-b892-61e8f084ff79'
const publicationId = '3aec54b7-9acb-4d4d-a692-d2f133742792'
const parentCommit = '4'.repeat(40)
const commit = '5'.repeat(40)
const treeSha = '6'.repeat(40)
const local = {
  historyVersion: 12,
  historyDigest: '7'.repeat(64),
  documents: [{ path: 'synthetic.tex', docId: '4'.repeat(24), version: 8 }],
}
const intent = {
  plan: { checkpoint: { remoteCommit: parentCommit }, resultTreeSha: treeSha },
}
const gitProof = { commit, parentCommit, treeSha }
const input = { ...authority, attemptId }
const scope = {
  repoId: 23,
  repoFullName: 'fixture/repo',
  defaultBranchName: 'main',
  installationId: 34,
  revision: 'c7a26045-dc2d-416e-b892-61e8f084ff79',
}
Object.assign(intent, { scope })
const link = { _id: authority.linkId }
const lease = { assertHeldFor: vi.fn() }
const original = {
  ownershipRevision: null,
  project: lease,
  owner: lease,
  reauthorize: async () => link,
}
const expectedScope = { ...scope, revision: authority.expectedRevision }
const client = { verifyRepositoryInstallation: vi.fn(), mintToken: vi.fn() }
const revisionFixture = () => 'c077921e-7cfb-4ee3-99db-ad9669522d3b'
const visible = {
  snapshot: { remoteCommit: commit },
  treeHeads: { remote: treeSha },
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.authorized.mockImplementation(async (_, operation) =>
    operation(link, original)
  )
  mocks.load.mockResolvedValue({ intent, gitProof, publicationId })
  mocks.connection.mockResolvedValue(revisionFixture())
  mocks.held.mockResolvedValue(true)
  mocks.observe.mockResolvedValue(visible)
  mocks.local.mockImplementation(async (_, stillHeld) =>
    (await stillHeld()) ? local : null
  )
  mocks.settle.mockResolvedValue(true)
})

it('accepts only the same current owner lease and settles an exact observed publication without replay', async () => {
  expect(await recoverMixedOperationAsOwner(client, input)).toEqual({
    outcome: 'settled',
  })
  expect(mocks.authorized).toHaveBeenCalledExactlyOnceWith(
    {
      projectId: authority.projectId,
      ownerId: authority.ownerId,
      expectedRevision: authority.expectedRevision,
    },
    expect.any(Function)
  )
  const leases = mocks.load.mock.calls[0][1]
  expect(leases.binding).toEqual(authority)
  expect(await leases.reauthorize()).toEqual({
    link,
    ownershipRevision: null,
    connectionGeneration: revisionFixture(),
  })
  expect(mocks.connection).toHaveBeenCalledExactlyOnceWith(authority.ownerId)
  expect(mocks.observe.mock.calls).toEqual([
    [expectedScope, parentCommit],
    [expectedScope, parentCommit],
  ])
  expect(mocks.settle).toHaveBeenCalledExactlyOnceWith(
    intent,
    gitProof,
    { ...local, remoteHead: commit, remoteTreeSha: treeSha },
    leases,
    publicationId,
    expect.any(Number)
  )
})

it.each([
  'old',
  'moved-after-local',
  'wrong-tree',
  'wrong-local',
  'epoch-race',
  'unarmed',
])('leaves %s pending', async reason => {
  if (reason === 'old')
    mocks.observe.mockResolvedValue({
      ...visible,
      snapshot: { remoteCommit: parentCommit },
    })
  if (reason === 'moved-after-local')
    mocks.observe.mockResolvedValueOnce(visible).mockResolvedValueOnce({
      ...visible,
      snapshot: { remoteCommit: '9'.repeat(40) },
    })
  if (reason === 'wrong-tree')
    mocks.observe.mockResolvedValue({
      ...visible,
      treeHeads: { remote: '9'.repeat(40) },
    })
  if (reason === 'wrong-local') mocks.local.mockResolvedValue(null)
  if (reason === 'epoch-race')
    mocks.held.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  if (reason === 'unarmed') mocks.load.mockResolvedValue(null)
  expect((await recoverMixedOperationAsOwner(client, input)).outcome).toBe(
    'unresolved'
  )
  expect(mocks.settle).not.toHaveBeenCalled()
  if (reason === 'unarmed') expect(mocks.observe).not.toHaveBeenCalled()
})

it('denies a nonowner or stale owner grant before examining any pending proof', async () => {
  mocks.authorized.mockRejectedValueOnce(new Error('owner scope denied'))
  await assert.rejects(
    recoverMixedOperationAsOwner(client, input),
    /owner scope denied/
  )
  expect(mocks.load).not.toHaveBeenCalled()
  expect(mocks.observe).not.toHaveBeenCalled()
})

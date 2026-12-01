// @ts-check
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { beforeEach, expect, it, vi } from 'vitest'

import { runDelegatedCleanSync } from '../../app/src/GitHubDelegatedCleanSync.mjs'
import { runDelegatedCleanOutgoing } from '../../app/src/GitHubDelegatedOutgoing.mjs'

const mock = vi.hoisted(() => ({
  settings: { githubSync: { projectDelegationEnabled: true } },
  lock: vi.fn(),
  reauthorize: vi.fn(),
  projectProof: vi.fn(),
  ownerProof: vi.fn(),
  link: vi.fn(),
  receipt: vi.fn(),
  claim: vi.fn(),
  checkpoint: vi.fn(),
  finish: vi.fn(),
  matches: vi.fn(),
  latest: vi.fn(),
  flush: vi.fn(),
  diff: vi.fn(),
  paths: vi.fn(),
  blob: vi.fn(),
  verify: vi.fn(),
  mint: vi.fn(),
  head: vi.fn(),
  http: vi.fn(),
}))

vi.mock('@overleaf/settings', () => ({ default: mock.settings }))
vi.mock('node:perf_hooks', () => ({ performance: { now: () => 1000 } }))
vi.mock('@overleaf/fetch-utils', () => ({ fetchJsonWithResponse: mock.http }))
vi.mock(
  '../../../../app/src/Features/Integrations/ProviderHttpsAgent.mjs',
  () => ({
    withProviderHttpsAgent: (
      /** @type {string} */ _provider,
      /** @type {string} */ _url,
      /** @type {unknown} */ options
    ) => options,
  })
)
vi.mock('../../app/src/GitHubProjectDelegation.mjs', () => ({
  default: { runAuthorizedMutation: mock.lock },
}))
vi.mock('../../app/src/SyncStateManager.mjs', () => ({
  default: {
    getProjectState: mock.link,
    getRefUpdateLedger: mock.receipt,
    matchesDelegatedPullState: mock.matches,
    claimRefUpdate: mock.claim,
    commitOutgoingCheckpoint: mock.checkpoint,
    finishRefUpdate: mock.finish,
  },
}))
vi.mock('../../app/src/GitHubApiClient.mjs', () => ({
  default: { getBranchHead: mock.head },
}))
vi.mock('../../app/src/HistoryManager.mjs', () => ({
  default: {
    latestVersion: mock.latest,
    getProjectFileTreeDiff: mock.diff,
    getPathsAtVersion: mock.paths,
    getProjectFileBuffer: mock.blob,
  },
}))
vi.mock(
  '../../../../app/src/Features/DocumentUpdater/DocumentUpdaterHandler.mjs',
  () => ({ default: { promises: { flushProjectToMongo: mock.flush } } })
)

const projectId = 'a'.repeat(24)
const editorId = 'b'.repeat(24)
const linkId = 'c'.repeat(24)
const revision = 'd90d91a7-be2b-4963-b52a-b35367d394b6'
const oldCommit = '1'.repeat(40)
const baseTree = '2'.repeat(40)
const newTree = '3'.repeat(40)
const newCommit = '4'.repeat(40)
const advanced = '5'.repeat(40)
const verified = {
  repoId: 42,
  repoFullName: 'test/synthetic',
  defaultBranchName: 'release/main',
  installationId: 744,
  repositoryNodeId: 'R_kgDOSyntheticOnly',
}
const ref = 'refs/heads/release/main'
const scope = { ...verified, revision }
const recoveryAuthority = {
  ownerId: 'd'.repeat(24),
  ownershipRevision: null,
  connectionGeneration: '41d95b24-f0b5-495f-9d78-6ebc09b6a78b',
  installationId: verified.installationId,
}
const baseline = {
  _id: linkId,
  repoId: verified.repoId,
  repoFullName: verified.repoFullName,
  defaultBranchName: verified.defaultBranchName,
  delegationRevision: revision,
  delegation: recoveryAuthority,
  mergeStatus: 'clean',
  lastSyncCommit: oldCommit,
  lastSyncVersion: 17,
}
const request = {
  projectId,
  editorId,
  linkId,
  expectedRevision: revision,
  currentVersion: 19,
  message: 'Synthetic update',
}
const app = { verifyRepositoryInstallation: mock.verify, mintToken: mock.mint }
const text = Buffer.from('synthetic text')
const blobSha = createHash('sha1')
  .update(`blob ${text.length}\0`)
  .update(text)
  .digest('hex')
const binding = {
  projectId,
  editorId,
  linkId,
  expectedRevision: revision,
  repoId: verified.repoId,
  ref,
  repoFullName: verified.repoFullName,
  expectedHead: oldCommit,
  intendedHead: newCommit,
  expectedVersion: 17,
  intendedVersion: 19,
  recoveryAuthority,
}

/** @param {number} status @param {unknown} json */
function response(status, json) {
  return { response: { status }, json }
}

function queueOutgoingObjects() {
  mock.http
    .mockResolvedValueOnce(
      response(200, { sha: oldCommit, tree: { sha: baseTree } })
    )
    .mockResolvedValueOnce(response(201, { sha: blobSha }))
    .mockResolvedValueOnce(response(201, { sha: newTree }))
    .mockResolvedValueOnce(
      response(201, {
        sha: newCommit,
        tree: { sha: newTree },
        parents: [{ sha: oldCommit }],
      })
    )
}

/** @param {string} oid */
function observedRef(oid) {
  const branch = { name: verified.defaultBranchName, prefix: 'refs/heads/' }
  return response(200, {
    data: {
      node: {
        id: verified.repositoryNodeId,
        nameWithOwner: verified.repoFullName,
        defaultBranchRef: branch,
        ref: { ...branch, target: { oid } },
      },
    },
  })
}

function queueOutgoingResponses() {
  queueOutgoingObjects()
  mock.http
    .mockImplementationOnce((_, options) =>
      response(200, {
        data: {
          updateRefs: {
            clientMutationId: options.json.variables.input.clientMutationId,
          },
        },
      })
    )
    .mockResolvedValueOnce(observedRef(newCommit))
}

beforeEach(() => {
  vi.resetAllMocks()
  mock.settings.githubSync.projectDelegationEnabled = true
  mock.lock.mockImplementation(async (binding, operation) =>
    operation(scope, {
      project: { assertHeldFor: mock.projectProof },
      owner: { assertHeldFor: mock.ownerProof },
      reauthorize: mock.reauthorize,
      binding,
    })
  )
  mock.reauthorize.mockResolvedValue(scope)
  mock.projectProof.mockResolvedValue(40_000)
  mock.ownerProof.mockResolvedValue(40_000)
  mock.link.mockResolvedValue(baseline)
  mock.matches.mockResolvedValue(true)
  mock.latest.mockResolvedValue(19)
  mock.diff.mockResolvedValue([{ operation: 'edited', pathname: 'main.tex' }])
  mock.paths.mockResolvedValue({ paths: ['main.tex'] })
  mock.blob.mockResolvedValue(text.toString('base64'))
  mock.verify.mockResolvedValue(verified)
  mock.mint.mockResolvedValue({
    repositoryId: verified.repoId,
    contents: 'write',
    expiresAt: Date.now() + 60_000,
    getAccessToken: () => 'synthetic-token',
  })
  mock.head.mockResolvedValue(oldCommit)
  mock.checkpoint.mockResolvedValue(true)
  queueOutgoingResponses()
})

it('captures the local history version on the server and dispatches it through the real App read and outgoing workers', async () => {
  mock.mint.mockResolvedValueOnce({
    repositoryId: verified.repoId,
    contents: 'read',
    expiresAt: Date.now() + 60_000,
    getAccessToken: () => 'fixture-read-token',
  })
  mock.http.mockReset()
  mock.http
    .mockResolvedValueOnce(
      response(200, {
        name: verified.defaultBranchName,
        commit: { sha: oldCommit },
      })
    )
    .mockResolvedValueOnce(
      response(200, { sha: oldCommit, tree: { sha: baseTree } })
    )
    .mockResolvedValueOnce(
      response(200, { sha: baseTree, truncated: false, tree: [] })
    )
  queueOutgoingResponses()
  expect(
    await runDelegatedCleanSync(app, {
      mode: 'delegated',
      projectId,
      editorId,
      expectedRevision: revision,
      message: request.message,
    })
  ).toEqual({
    mergeStatus: 'clean',
    repoFullName: verified.repoFullName,
    unmergedBranchName: null,
  })
  expect(mock.lock).toHaveBeenCalledExactlyOnceWith(
    { projectId, editorId, linkId, expectedRevision: revision },
    expect.any(Function)
  )
  expect(mock.latest).toHaveBeenCalledExactlyOnceWith(projectId)
  expect(mock.diff).toHaveBeenCalledExactlyOnceWith(projectId, 17, 19)
  expect(mock.checkpoint).toHaveBeenCalledExactlyOnceWith({
    ...binding,
    attemptId: expect.any(String),
  })
  expect(
    mock.http.mock.calls.slice(0, 3).map(([, options]) => options.method)
  ).toEqual(['GET', 'GET', 'GET'])
  expect(mock.http.mock.calls.at(-1)?.[1]).toMatchObject({
    method: 'POST',
    json: {
      operationName: 'ReadDelegatedRef',
      variables: { repositoryId: verified.repositoryNodeId, ref },
    },
  })
})

it('uses one held scope for immutable writes and the ledger-backed ref, then confirms the exact checkpoint before settlement', async () => {
  expect(await runDelegatedCleanOutgoing(app, request)).toEqual({
    mergeStatus: 'clean',
    repoFullName: verified.repoFullName,
    unmergedBranchName: null,
  })
  expect(mock.lock).toHaveBeenCalledExactlyOnceWith(
    { projectId, editorId, linkId, expectedRevision: revision },
    expect.any(Function)
  )
  const intent = { ...binding, attemptId: expect.any(String) }
  expect(mock.claim).toHaveBeenCalledExactlyOnceWith(intent)
  expect(mock.checkpoint).toHaveBeenCalledExactlyOnceWith(intent)
  expect(mock.finish).toHaveBeenCalledExactlyOnceWith(intent, 'confirmed')
  expect(mock.claim.mock.invocationCallOrder[0]).toBeLessThan(
    mock.http.mock.invocationCallOrder[4]
  )
  expect(mock.http.mock.invocationCallOrder[5]).toBeLessThan(
    mock.checkpoint.mock.invocationCallOrder[0]
  )
  expect(mock.checkpoint.mock.invocationCallOrder[0]).toBeLessThan(
    mock.finish.mock.invocationCallOrder[0]
  )
  expect(mock.http.mock.calls[4][1]).toMatchObject({
    method: 'POST',
    json: {
      operationName: 'UpdateDelegatedRef',
      variables: {
        input: {
          repositoryId: verified.repositoryNodeId,
          refUpdates: [
            {
              name: ref,
              beforeOid: oldCommit,
              afterOid: newCommit,
              force: false,
            },
          ],
        },
      },
    },
  })
})

it('stops an initially advanced ref before reading, posting or checkpointing content', async () => {
  mock.head.mockResolvedValueOnce(advanced)
  await assert.rejects(runDelegatedCleanOutgoing(app, request), /head changed/)
  expect(mock.blob).not.toHaveBeenCalled()
  expect(mock.http).not.toHaveBeenCalled()
  expect(mock.claim).not.toHaveBeenCalled()
  expect(mock.checkpoint).not.toHaveBeenCalled()
})

it('refuses an outgoing plan which touches workflows before reading bytes or contacting GitHub', async () => {
  const path = '.github/workflows/setup.yml'
  mock.diff.mockResolvedValue([
    { operation: 'renamed', pathname: path, newPathname: 'main.tex' },
  ])
  mock.paths.mockResolvedValueOnce({ paths: [path] })
  await assert.rejects(runDelegatedCleanOutgoing(app, request), /workflows/)
  expect(mock.verify).not.toHaveBeenCalled()
  expect(mock.blob).not.toHaveBeenCalled()
  expect(mock.http).not.toHaveBeenCalled()
  expect(mock.claim).not.toHaveBeenCalled()
})

it('refuses a pending pull or unresolved outgoing intent before planning', async () => {
  mock.link.mockResolvedValueOnce({
    ...baseline,
    pendingPull: { attemptId: 'other' },
  })
  await assert.rejects(runDelegatedCleanOutgoing(app, request), /checkpoint/)
  expect(mock.receipt).not.toHaveBeenCalled()
  mock.receipt.mockResolvedValueOnce({ pending: { attemptId: 'other' } })
  await assert.rejects(
    runDelegatedCleanOutgoing(app, { ...request, currentVersion: 17 }),
    /requires settlement/
  )
  expect(mock.receipt).toHaveBeenCalledExactlyOnceWith(verified.repoId, ref)
  expect(mock.diff).not.toHaveBeenCalled()
  expect(mock.verify).not.toHaveBeenCalled()
})

it('avoids checkpoint and provider work when disabled, divergent or the persisted version is unchanged', async () => {
  mock.settings.githubSync.projectDelegationEnabled = false
  await assert.rejects(runDelegatedCleanOutgoing(app, request), /unavailable/)
  expect(mock.lock).not.toHaveBeenCalled()
  mock.settings.githubSync.projectDelegationEnabled = true
  mock.link.mockResolvedValueOnce({ ...baseline, mergeStatus: 'diverged' })
  await assert.rejects(runDelegatedCleanOutgoing(app, request), /checkpoint/)
  expect(
    await runDelegatedCleanOutgoing(app, { ...request, currentVersion: 17 })
  ).toBeNull()
  expect(mock.diff).not.toHaveBeenCalled()
  expect(mock.claim).not.toHaveBeenCalled()
  expect(mock.http).not.toHaveBeenCalled()
  expect(mock.checkpoint).not.toHaveBeenCalled()
})

it('settles only the safely undispatched intent when the head advances after its durable claim', async () => {
  mock.head
    .mockResolvedValueOnce(oldCommit)
    .mockResolvedValueOnce(oldCommit)
    .mockResolvedValueOnce(advanced)
  await assert.rejects(runDelegatedCleanOutgoing(app, request), /not updated/)
  expect(mock.claim).toHaveBeenCalledOnce()
  expect(mock.finish).toHaveBeenCalledExactlyOnceWith(
    mock.claim.mock.calls[0][0],
    'not-dispatched'
  )
  expect(mock.http).toHaveBeenCalledTimes(4)
  expect(mock.checkpoint).not.toHaveBeenCalled()
})

it('does not dispatch a ref or release an ambiguous pending-claim acknowledgement', async () => {
  mock.claim.mockRejectedValueOnce(
    new Error('synthetic lost majority acknowledgement')
  )
  await assert.rejects(runDelegatedCleanOutgoing(app, request), /not updated/)
  expect(mock.http).toHaveBeenCalledTimes(4)
  expect(mock.checkpoint).not.toHaveBeenCalled()
  expect(mock.finish).not.toHaveBeenCalled()
})

it('retains the exact intent after an ambiguous ref response', async () => {
  mock.http.mockReset()
  queueOutgoingObjects()
  mock.http
    .mockRejectedValueOnce(new Error('synthetic uncertain ref acknowledgement'))
    .mockResolvedValueOnce(observedRef(oldCommit))
  await assert.rejects(
    runDelegatedCleanOutgoing(app, request),
    /requires settlement/
  )
  expect(mock.claim).toHaveBeenCalledExactlyOnceWith({
    ...binding,
    attemptId: expect.any(String),
  })
  expect(mock.http).toHaveBeenCalledTimes(6)
  expect(mock.checkpoint).not.toHaveBeenCalled()
  expect(mock.finish).not.toHaveBeenCalled()
})

it('retains the exact intent after a confirmed remote ref and a failed local checkpoint CAS', async () => {
  mock.checkpoint.mockResolvedValueOnce(false)
  await assert.rejects(
    runDelegatedCleanOutgoing(app, request),
    /requires local settlement/
  )
  expect(mock.http).toHaveBeenCalledTimes(6)
  expect(mock.checkpoint).toHaveBeenCalledExactlyOnceWith(
    mock.claim.mock.calls[0][0]
  )
  expect(mock.finish).not.toHaveBeenCalled()
})

it('retains the exact intent when the checkpoint acknowledgment is lost', async () => {
  mock.checkpoint.mockRejectedValueOnce(
    new Error('synthetic local acknowledgement lost')
  )
  await assert.rejects(
    runDelegatedCleanOutgoing(app, request),
    /requires local settlement/
  )
  expect(mock.checkpoint).toHaveBeenCalledOnce()
  expect(mock.finish).not.toHaveBeenCalled()
})

it('keeps the exact pending intent if authority expires after ref confirmation', async () => {
  mock.ownerProof.mockImplementation(async minimum =>
    minimum === 5_000 ? 3000 : 40_000
  )
  await assert.rejects(
    runDelegatedCleanOutgoing(app, request),
    /requires local settlement/
  )
  expect(mock.http).toHaveBeenCalledTimes(6)
  expect(mock.claim).toHaveBeenCalledOnce()
  expect(mock.checkpoint).not.toHaveBeenCalled()
  expect(mock.finish).not.toHaveBeenCalled()
})

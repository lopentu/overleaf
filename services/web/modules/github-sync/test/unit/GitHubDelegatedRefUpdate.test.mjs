// @ts-check
import assert from 'node:assert/strict'
import { beforeEach, expect, it, vi } from 'vitest'
import {
  updateDelegatedRef,
  updateDelegatedRefUnderLease,
} from '../../app/src/GitHubDelegatedRefUpdate.mjs'

const mocks = vi.hoisted(() => ({
  settings: { githubSync: { projectDelegationEnabled: false } },
  now: 1000,
  readAuthorized: vi.fn(),
  mutateAuthorized: vi.fn(),
  reauthorize: vi.fn(),
  projectProof: vi.fn(),
  ownerProof: vi.fn(),
  verify: vi.fn(),
  mint: vi.fn(),
  branch: vi.fn(),
  prepare: vi.fn(),
  fetch: vi.fn(),
  pending: vi.fn(),
  observedHead: '',
  observedNodeId: '',
}))
vi.mock('@overleaf/settings', () => ({ default: mocks.settings }))
vi.mock('node:perf_hooks', () => ({ performance: { now: () => mocks.now } }))
vi.mock('../../app/src/GitHubProjectDelegation.mjs', () => ({
  default: {
    runAuthorized: mocks.readAuthorized,
    runAuthorizedMutation: mocks.mutateAuthorized,
  },
}))
vi.mock('../../app/src/GitHubApiClient.mjs', () => ({
  default: { getBranchHead: mocks.branch },
}))
vi.mock('@overleaf/fetch-utils', () => ({ fetchJsonWithResponse: mocks.fetch }))
vi.mock(
  '../../../../app/src/Features/Integrations/ProviderHttpsAgent.mjs',
  () => ({
    withProviderHttpsAgent: mocks.prepare,
  })
)

const request = {
  projectId: 'a'.repeat(24),
  editorId: 'b'.repeat(24),
  linkId: 'c'.repeat(24),
  expectedRevision: '0ea8cd7e-3ede-45c7-907a-87fa598d07d5',
  expectedHead: '1'.repeat(40),
  intendedHead: '2'.repeat(40),
}
const verified = {
  repoId: 42,
  repoFullName: 'lab/synthetic',
  defaultBranchName: 'release/main',
  installationId: 23,
  repositoryNodeId: 'R_kgDOSyntheticOnly',
}
const scope = { ...verified, revision: request.expectedRevision }
const token = 'synthetic-scoped-app-token'
const client = {
  verifyRepositoryInstallation: mocks.verify,
  mintToken: mocks.mint,
}
const ref = 'refs/heads/release/main'

beforeEach(() => {
  vi.resetAllMocks()
  mocks.now = 1000
  mocks.settings.githubSync.projectDelegationEnabled = true
  mocks.verify.mockResolvedValue(verified)
  mocks.mint.mockResolvedValue({
    repositoryId: verified.repoId,
    contents: 'write',
    expiresAt: Date.now() + 60_000,
    getAccessToken: () => token,
  })
  mocks.readAuthorized.mockImplementation((_, job) => job(scope))
  mocks.reauthorize.mockResolvedValue(scope)
  mocks.mutateAuthorized.mockImplementation((binding, job) =>
    job(scope, {
      project: { assertHeldFor: mocks.projectProof },
      owner: { assertHeldFor: mocks.ownerProof },
      reauthorize: mocks.reauthorize,
      binding,
    })
  )
  mocks.projectProof.mockResolvedValue(40_000)
  mocks.ownerProof.mockResolvedValue(35_000)
  mocks.branch.mockResolvedValue(request.expectedHead)
  mocks.prepare.mockImplementation((_, __, options) => options)
  mocks.observedHead = request.intendedHead
  mocks.observedNodeId = verified.repositoryNodeId
  mocks.fetch.mockImplementation((_, options) => {
    if (options.json.operationName === 'UpdateDelegatedRef') {
      return {
        response: { status: 200 },
        json: {
          data: {
            updateRefs: {
              clientMutationId: options.json.variables.input.clientMutationId,
            },
          },
        },
      }
    }
    return {
      response: { status: 200 },
      json: {
        data: {
          node: {
            id: mocks.observedNodeId,
            nameWithOwner: verified.repoFullName,
            defaultBranchRef: {
              name: verified.defaultBranchName,
              prefix: 'refs/heads/',
            },
            ref: {
              name: verified.defaultBranchName,
              prefix: 'refs/heads/',
              target: { oid: mocks.observedHead },
            },
          },
        },
      },
    }
  })
})

it('fails before acquiring credentials with the feature disabled', async () => {
  mocks.settings.githubSync.projectDelegationEnabled = false
  await assert.rejects(
    updateDelegatedRef(client, request, mocks.pending),
    /unavailable/
  )
  expect(mocks.readAuthorized).not.toHaveBeenCalled()
  expect(mocks.mint).not.toHaveBeenCalled()
  expect(mocks.fetch).not.toHaveBeenCalled()
})

it('uses one atomic expected-head update and verifies the exact ref before confirming', async () => {
  const fetch = mocks.fetch.getMockImplementation()
  assert.ok(fetch)
  mocks.fetch.mockImplementationOnce((url, options) => {
    expect(mocks.pending).toHaveBeenCalledTimes(1)
    expect(mocks.projectProof).toHaveBeenCalledTimes(1)
    expect(mocks.ownerProof).toHaveBeenCalledTimes(1)
    return fetch(url, options)
  })
  const result = await updateDelegatedRef(client, request, mocks.pending)
  expect(result).toEqual({
    outcome: 'confirmed',
    attemptId: expect.any(String),
  })
  expect(mocks.pending).toHaveBeenCalledExactlyOnceWith({
    ...request,
    repoId: verified.repoId,
    ref,
    attemptId: result.attemptId,
  })
  expect(mocks.mint).toHaveBeenCalledExactlyOnceWith({
    installationId: 23,
    repositoryId: 42,
    contents: 'write',
  })
  const origin = 'https://api.github.com/graphql'
  expect(mocks.fetch).toHaveBeenNthCalledWith(
    1,
    origin,
    expect.objectContaining({
      method: 'POST',
      redirect: 'error',
      signal: expect.any(AbortSignal),
      headers: expect.objectContaining({ Authorization: `Bearer ${token}` }),
      json: expect.objectContaining({
        operationName: 'UpdateDelegatedRef',
        query: expect.stringContaining('updateRefs'),
        variables: {
          input: {
            repositoryId: verified.repositoryNodeId,
            clientMutationId: result.attemptId,
            refUpdates: [
              {
                name: ref,
                beforeOid: request.expectedHead,
                afterOid: request.intendedHead,
                force: false,
              },
            ],
          },
        },
      }),
    })
  )
  expect(mocks.fetch).toHaveBeenNthCalledWith(
    2,
    origin,
    expect.objectContaining({
      method: 'POST',
      redirect: 'error',
      headers: expect.objectContaining({ Authorization: `Bearer ${token}` }),
      json: expect.objectContaining({
        operationName: 'ReadDelegatedRef',
        variables: { repositoryId: verified.repositoryNodeId, ref },
      }),
    })
  )
  expect(mocks.fetch).toHaveBeenCalledTimes(2)
})

it('refuses an absent node ID and either all-zero OID before recording or dispatching', async () => {
  mocks.verify.mockResolvedValueOnce({
    ...verified,
    repositoryNodeId: undefined,
  })
  await assert.rejects(
    updateDelegatedRef(client, request, mocks.pending),
    /node ID/
  )
  for (const input of [
    { ...request, expectedHead: '0'.repeat(40) },
    { ...request, intendedHead: '0'.repeat(40) },
  ]) {
    await assert.rejects(
      updateDelegatedRef(client, input, mocks.pending),
      /Invalid delegated/
    )
  }
  expect(mocks.pending).not.toHaveBeenCalled()
  expect(mocks.fetch).not.toHaveBeenCalled()
})

it('declines if awaiting the other lease consumes the earlier deadline', async () => {
  mocks.projectProof.mockResolvedValueOnce(14_000)
  mocks.ownerProof.mockImplementationOnce(async () => {
    mocks.now = 8000
    return 35_000
  })
  const result = await updateDelegatedRef(client, request, mocks.pending)
  expect(result.outcome).toBe('not-dispatched')
  expect(mocks.fetch).not.toHaveBeenCalled()
})

it('does not dispatch with a rejected lease, stale authority, or unacknowledged intent', async () => {
  mocks.ownerProof.mockRejectedValueOnce(new Error('synthetic short lease'))
  expect(
    (await updateDelegatedRef(client, request, mocks.pending)).outcome
  ).toBe('not-dispatched')
  mocks.mutateAuthorized.mockRejectedValueOnce(
    new Error('synthetic stale revision or editor')
  )
  await assert.rejects(
    updateDelegatedRef(client, request, mocks.pending),
    /stale revision/
  )
  mocks.pending.mockRejectedValueOnce(
    new Error('synthetic unknown insert acknowledgement')
  )
  expect(
    (await updateDelegatedRef(client, request, mocks.pending)).outcome
  ).toBe('not-dispatched')
  expect(mocks.fetch).not.toHaveBeenCalled()
})

it('does not start a write when authority is lost after recording the attempt', async () => {
  mocks.reauthorize.mockRejectedValueOnce(new Error('synthetic editor removed'))
  const result = await updateDelegatedRef(client, request, mocks.pending)
  expect(result).toEqual({
    outcome: 'not-dispatched',
    attemptId: mocks.pending.mock.calls[0][0].attemptId,
  })
  expect(mocks.fetch).not.toHaveBeenCalled()
})

it('does not record or update after the expected provider head changes', async () => {
  mocks.branch.mockResolvedValueOnce('3'.repeat(40))
  await assert.rejects(
    updateDelegatedRef(client, request, mocks.pending),
    /head changed/
  )
  expect(mocks.pending).not.toHaveBeenCalled()
  expect(mocks.fetch).not.toHaveBeenCalled()
})

it('settles an ambiguous mutation only when a fresh exact read proves the outcome', async () => {
  mocks.fetch.mockRejectedValueOnce(new Error('synthetic lost acknowledgement'))
  expect(
    (await updateDelegatedRef(client, request, mocks.pending)).outcome
  ).toBe('confirmed')
  expect(mocks.fetch).toHaveBeenCalledTimes(2)

  mocks.observedNodeId = 'R_wrongRepository'
  expect(
    (await updateDelegatedRef(client, request, mocks.pending)).outcome
  ).toBe('uncertain')
  expect(mocks.fetch).toHaveBeenCalledTimes(4)
})

it('keeps a late stale-head refusal pending and performs one read without a fallback mutation', async () => {
  mocks.observedHead = '3'.repeat(40)
  mocks.fetch.mockResolvedValueOnce({
    response: { status: 200 },
    json: { errors: [{ message: 'synthetic beforeOid mismatch' }] },
  })
  const result = await updateDelegatedRef(client, request, mocks.pending)
  expect(result).toEqual({
    outcome: 'uncertain',
    attemptId: mocks.pending.mock.calls[0][0].attemptId,
  })
  expect(
    mocks.fetch.mock.calls.map(([, opts]) => opts.json.operationName)
  ).toEqual(['UpdateDelegatedRef', 'ReadDelegatedRef'])
})

it('keeps a dispatched attempt uncertain if lease release fails after the provider response', async () => {
  const run = mocks.mutateAuthorized.getMockImplementation()
  assert.ok(run)
  mocks.mutateAuthorized.mockImplementationOnce(async (...args) => {
    await run(...args)
    throw new Error('synthetic release failed')
  })
  const result = await updateDelegatedRef(client, request, mocks.pending)
  expect(result).toEqual({
    outcome: 'uncertain',
    attemptId: mocks.pending.mock.calls[0][0].attemptId,
  })
  expect(mocks.fetch).toHaveBeenCalledTimes(2)
})

it('refuses a held lease bound to a different project, link, editor or grant before checking GitHub', async () => {
  const input = {
    ...request,
    repoFullName: verified.repoFullName,
    expectedVersion: 1,
    intendedVersion: 2,
  }
  for (const wrong of [
    { projectId: 'd'.repeat(24) },
    { linkId: 'd'.repeat(24) },
    { editorId: 'd'.repeat(24) },
    { expectedRevision: '29d907d6-044f-4edf-87d6-b116b855c7bd' },
  ]) {
    await assert.rejects(
      updateDelegatedRefUnderLease(
        client,
        scope,
        {
          project: { assertHeldFor: mocks.projectProof },
          owner: { assertHeldFor: mocks.ownerProof },
          reauthorize: mocks.reauthorize,
          binding: { ...request, ...wrong },
        },
        input,
        mocks.pending
      ),
      /link changed/
    )
  }
  expect(mocks.verify).not.toHaveBeenCalled()
  expect(mocks.pending).not.toHaveBeenCalled()
  expect(mocks.fetch).not.toHaveBeenCalled()
})

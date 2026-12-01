// @ts-check
import assert from 'node:assert/strict'
import OError from '@overleaf/o-error'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const provider = 'https://api.github.com/repos/test-account/disposable'
const repo = 'test-account/disposable'
const token = 'synthetic-provider-token'
const source = 'a'.repeat(40)
const head = 'b'.repeat(40)

/** @type {Awaited<ReturnType<typeof setup>>} */
let test

async function setup() {
  const fetchJson = vi.fn()
  const fetchStringWithResponse = vi.fn()
  class RequestFailedError extends OError {
    /** @param {number} status @param {string} body */
    constructor(status, body) {
      super('synthetic provider error', { status, body })
      this.response = { status }
      this.body = body
    }
  }
  vi.doMock('@overleaf/fetch-utils', () => ({
    fetchJson,
    fetchJsonWithResponse: vi.fn(),
    fetchNothing: vi.fn(),
    fetchStream: vi.fn(),
    fetchStringWithResponse,
    RequestFailedError,
  }))
  const api = (await import('../../app/src/GitHubApiClient.mjs')).default
  return { api, fetchJson, fetchStringWithResponse, RequestFailedError }
}

beforeEach(async () => {
  test = await setup()
})

describe('GitHub merge response and export visibility', () => {
  it('only verifies a guarded ref update at the same immutable repository node and branch', async () => {
    const identity = {
      id: 42,
      node_id: 'R_synthetic',
      full_name: repo,
      default_branch: 'main',
      archived: false,
      disabled: false,
    }
    test.fetchJson.mockResolvedValueOnce(identity)
    const target = await test.api.getPersonalRefTarget(token, repo, 'main')
    assert.ok(target)
    expect(target).toEqual({
      repoId: 42,
      repositoryNodeId: 'R_synthetic',
      repoFullName: repo,
      defaultBranchName: 'main',
    })
    test.fetchJson.mockImplementationOnce(async (_, options) => ({
      data: {
        updateRefs: {
          clientMutationId: options.json.variables.input.clientMutationId,
        },
      },
    }))
    test.fetchJson.mockResolvedValueOnce({
      data: {
        node: {
          id: 'R_other',
          nameWithOwner: repo,
          defaultBranchRef: { prefix: 'refs/heads/', name: 'main' },
          ref: { prefix: 'refs/heads/', name: 'main', target: { oid: head } },
        },
      },
    })
    await assert.rejects(
      test.api.updatePersonalRef(token, target, 'main', source, head),
      /outcome could not be verified/
    )
    const [, dispatch] = test.fetchJson.mock.calls[1]
    expect(dispatch.redirect).toBe('error')
    expect(dispatch.json.variables.input).toMatchObject({
      repositoryId: 'R_synthetic',
      refUpdates: [
        {
          name: 'refs/heads/main',
          beforeOid: source,
          afterOid: head,
          force: false,
        },
      ],
    })
    expect(test.fetchJson.mock.calls[2][1].json.variables.repositoryId).toBe(
      'R_synthetic'
    )
    expect(test.fetchJson).toHaveBeenCalledTimes(3)
  })

  it.each([409, 422])(
    'treats GraphQL transport status %s as an uncertain ref update',
    async status => {
      const target = {
        repoId: 42,
        repositoryNodeId: 'R_synthetic',
        repoFullName: repo,
        defaultBranchName: 'main',
      }
      test.fetchJson.mockRejectedValueOnce(
        new test.RequestFailedError(status, 'synthetic transport response')
      )
      await assert.rejects(
        test.api.updatePersonalRef(token, target, 'main', source, head),
        /ref outcome could not be verified/
      )
      expect(
        test.fetchJson.mock.calls.map(
          ([, request]) => request.json.operationName
        )
      ).toEqual(['UpdatePersonalRef'])
    }
  )

  it('classifies a readback conflict as an uncertain dispatched ref update', async () => {
    const target = {
      repoId: 42,
      repositoryNodeId: 'R_synthetic',
      repoFullName: repo,
      defaultBranchName: 'main',
    }
    test.fetchJson.mockImplementationOnce(async (_, options) => ({
      data: {
        updateRefs: {
          clientMutationId: options.json.variables.input.clientMutationId,
        },
      },
    }))
    test.fetchJson.mockRejectedValueOnce(
      new test.RequestFailedError(409, 'synthetic readback conflict')
    )
    await assert.rejects(
      test.api.updatePersonalRef(token, target, 'main', source, head),
      /ref outcome could not be verified/
    )
    expect(
      test.fetchJson.mock.calls.map(([, request]) => request.json.operationName)
    ).toEqual(['UpdatePersonalRef', 'ReadPersonalRef'])
  })

  it('verifies an immutable-node personal merge before returning its commit', async () => {
    const target = {
      repoId: 42,
      repositoryNodeId: 'R_synthetic',
      repoFullName: repo,
      defaultBranchName: 'main',
    }
    test.fetchJson.mockImplementationOnce(async (_, options) => ({
      data: {
        mergeBranch: {
          clientMutationId: options.json.variables.input.clientMutationId,
          mergeCommit: { oid: head },
        },
      },
    }))
    test.fetchJson.mockResolvedValueOnce({
      data: {
        node: {
          id: target.repositoryNodeId,
          nameWithOwner: repo,
          defaultBranchRef: { prefix: 'refs/heads/', name: 'main' },
          ref: { prefix: 'refs/heads/', name: 'main', target: { oid: head } },
        },
      },
    })
    expect(await test.api.mergePersonalRef(token, target, 'main', source)).toBe(
      head
    )
    expect(test.fetchJson.mock.calls[0][1].json.variables.input).toMatchObject({
      repositoryId: target.repositoryNodeId,
      base: 'main',
      head: source,
    })
    expect(test.fetchJson).toHaveBeenCalledTimes(2)
  })

  it('keeps delegated preview requests on the exact ref with no redirects', async () => {
    const branch = 'release/main'
    const delegatedPreview = { delegatedPreview: true }
    test.fetchJson.mockResolvedValueOnce({ commits: [], status: 'diverged' })
    test.fetchJson.mockResolvedValueOnce({ object: { sha: head } })
    test.fetchJson.mockResolvedValueOnce({ object: { sha: head } })

    await test.api.listNewCommitsWithStatus(
      token,
      repo,
      branch,
      source,
      delegatedPreview
    )
    await test.api.getBranchHead(token, repo, branch, delegatedPreview)
    await test.api.getBranchHead(token, repo, branch)
    const options = expect.objectContaining({
      redirect: 'error',
      signal: expect.any(AbortSignal),
      headers: expect.objectContaining({ Authorization: `Bearer ${token}` }),
    })
    expect(test.fetchJson).toHaveBeenNthCalledWith(
      1,
      provider + '/compare/' + source + '...release%2Fmain',
      options
    )
    expect(test.fetchJson).toHaveBeenNthCalledWith(
      2,
      provider + '/git/ref/heads/release%2Fmain',
      options
    )
    expect(test.fetchJson.mock.calls[2][1].redirect).toBeUndefined()
  })

  it('requires valid Git object IDs on delegated preview reads', async () => {
    const delegatedPreview = { delegatedPreview: true }
    await assert.rejects(
      test.api.listNewCommitsWithStatus(
        token,
        repo,
        'main',
        '../branch',
        delegatedPreview
      ),
      /Invalid GitHub preview baseline/
    )
    expect(test.fetchJson).not.toHaveBeenCalled()
    test.fetchJson.mockResolvedValueOnce({ object: { sha: [head] } })
    await assert.rejects(
      test.api.getBranchHead(token, repo, 'main', delegatedPreview),
      /Invalid GitHub branch reference/
    )
  })

  it('binds a read-only import to its exact identity without following redirects', async () => {
    const identity = {
      id: 42,
      full_name: repo,
      default_branch: 'main',
      archived: false,
      disabled: false,
      permissions: { push: false },
    }
    test.fetchJson.mockResolvedValueOnce(identity)
    assert.equal(await test.api.getRepositoryImportId(token, repo, 'main'), 42)
    expect(test.fetchJson).toHaveBeenCalledExactlyOnceWith(
      provider,
      expect.objectContaining({
        redirect: 'error',
        signal: expect.any(AbortSignal),
        headers: expect.objectContaining({ Authorization: `Bearer ${token}` }),
      })
    )
    for (const metadata of [
      { ...identity, id: Number.MAX_SAFE_INTEGER + 1 },
      { ...identity, full_name: 'test-account/replacement' },
      { ...identity, default_branch: 'renamed-main' },
      { ...identity, archived: true },
    ]) {
      test.fetchJson.mockResolvedValueOnce(metadata)
      assert.equal(
        await test.api.getRepositoryImportId(token, repo, 'main'),
        null
      )
    }
    assert.equal(
      await test.api.getRepositoryImportId(token, 'test-account/..', 'main'),
      null
    )
    expect(test.fetchJson).toHaveBeenCalledTimes(5)
  })

  it('proves personal push permission only for the exact linked repository and branch', async () => {
    const linked = { repoId: 42, repoFullName: repo, defaultBranchName: 'main' }
    const writable = {
      id: 42,
      full_name: repo,
      default_branch: 'main',
      archived: false,
      disabled: false,
      permissions: { push: true },
    }
    test.fetchJson.mockResolvedValueOnce(writable)
    assert.equal(
      await test.api.hasRepositoryWritePermission(token, linked),
      true
    )
    for (const metadata of [
      { ...writable, permissions: { push: false } },
      { ...writable, permissions: undefined },
      { ...writable, id: 43 },
      { ...writable, full_name: 'test-account/replacement' },
      { ...writable, default_branch: 'renamed-main' },
    ]) {
      test.fetchJson.mockResolvedValueOnce(metadata)
      assert.equal(
        await test.api.hasRepositoryWritePermission(token, linked),
        false
      )
    }
    expect(test.fetchJson).toHaveBeenLastCalledWith(
      provider,
      expect.objectContaining({
        redirect: 'error',
        signal: expect.any(AbortSignal),
        headers: expect.objectContaining({ Authorization: `Bearer ${token}` }),
      })
    )
  })

  it('confirms the archive commit with a bounded, nonredirecting branch read before re-reading the identity', async () => {
    const branch = 'release/main'
    test.fetchJson.mockResolvedValueOnce({ object: { sha: head } })
    assert.equal(
      await test.api.getRepositoryImportId(token, repo, branch, source),
      null
    )
    expect(test.fetchJson).toHaveBeenCalledExactlyOnceWith(
      provider + '/git/ref/heads/release%2Fmain',
      expect.objectContaining({
        redirect: 'error',
        signal: expect.any(AbortSignal),
      })
    )

    test.fetchJson
      .mockResolvedValueOnce({ object: { sha: source } })
      .mockResolvedValueOnce({
        id: 42,
        full_name: repo,
        default_branch: branch,
        archived: false,
        disabled: false,
      })
    assert.equal(
      await test.api.getRepositoryImportId(token, repo, branch, source),
      42
    )
    expect(test.fetchJson).toHaveBeenLastCalledWith(
      provider,
      expect.objectContaining({
        redirect: 'error',
        signal: expect.any(AbortSignal),
      })
    )
  })

  it('requires matching current numeric identities, an exact anchor and current personal push access for a legacy link', async () => {
    const metadata = {
      id: 42,
      full_name: repo,
      default_branch: 'main',
      archived: false,
      disabled: false,
      permissions: { push: true },
    }
    test.fetchJson
      .mockResolvedValueOnce(metadata)
      .mockResolvedValueOnce({ object: { sha: source } })
      .mockResolvedValueOnce(metadata)
    assert.equal(
      await test.api.verifyLegacyRepositoryBinding(token, repo, 'main', source),
      42
    )
    expect(test.fetchJson).toHaveBeenNthCalledWith(
      2,
      provider + '/git/ref/heads/main',
      expect.objectContaining({ redirect: 'error' })
    )

    test.fetchJson
      .mockResolvedValueOnce(metadata)
      .mockResolvedValueOnce({ object: { sha: head } })
    assert.equal(
      await test.api.verifyLegacyRepositoryBinding(token, repo, 'main', source),
      null
    )
    test.fetchJson.mockResolvedValueOnce({
      ...metadata,
      permissions: { push: false },
    })
    assert.equal(
      await test.api.verifyLegacyRepositoryBinding(token, repo, 'main', source),
      null
    )
    test.fetchJson
      .mockResolvedValueOnce(metadata)
      .mockResolvedValueOnce({ object: { sha: source } })
      .mockResolvedValueOnce({ ...metadata, id: 99 })
    assert.equal(
      await test.api.verifyLegacyRepositoryBinding(token, repo, 'main', source),
      null
    )
    expect(
      test.fetchJson.mock.calls.every(
        ([, options]) => options.redirect === 'error'
      )
    ).toBe(true)
  })

  it('reads the current base after a successful empty response', async () => {
    test.fetchStringWithResponse.mockResolvedValue({
      response: { status: 204 },
      body: '',
    })
    test.fetchJson
      .mockResolvedValueOnce({ object: { sha: head } })
      .mockResolvedValueOnce({ status: 'ahead' })
    expect(await test.api.mergeBranch(token, repo, 'main', source)).toBe(head)
    expect(test.fetchStringWithResponse).toHaveBeenCalledExactlyOnceWith(
      provider + '/merges',
      expect.objectContaining({ json: { base: 'main', head: source } })
    )
    expect(test.fetchJson).toHaveBeenNthCalledWith(
      1,
      provider + '/git/ref/heads/main',
      expect.any(Object)
    )
    expect(test.fetchJson).toHaveBeenNthCalledWith(
      2,
      provider + '/compare/' + source + '...' + head,
      expect.any(Object)
    )
  })

  it('reads the resulting SHA from a successful merge', async () => {
    test.fetchStringWithResponse.mockResolvedValue({
      response: { status: 201 },
      body: JSON.stringify({ sha: head }),
    })
    expect(await test.api.mergeBranch(token, repo, 'main', source)).toBe(head)
    expect(test.fetchJson).not.toHaveBeenCalled()
  })

  it('retains the provider status without passing raw response text to callers', async () => {
    const error = new test.RequestFailedError(
      422,
      'synthetic private response text'
    )
    test.fetchStringWithResponse.mockRejectedValue(error)
    await assert.rejects(
      test.api.mergeBranch(token, repo, 'main', source),
      received => {
        assert.deepEqual(OError.getFullInfo(received), { status: 422 })
        return true
      }
    )
  })

  it('rejects truncated GitHub trees before comparing project files', async () => {
    test.fetchJson.mockResolvedValue({ truncated: true, tree: [] })
    await assert.rejects(test.api.listBlobsAtCommit(token, repo, head), {
      name: 'ProviderRequestError',
    })
  })

  it('only makes a new repository public for a literal boolean true', async () => {
    test.fetchJson.mockResolvedValue({
      full_name: repo,
      default_branch: 'main',
    })
    const opts = { name: 'example', description: '', org: '' }
    const invalidFlag = /** @type {boolean} */ (
      /** @type {unknown} */ ('false')
    )
    await test.api.createRepo(token, { ...opts, isPublic: invalidFlag })
    await test.api.createRepo(token, { ...opts, isPublic: true })
    expect(test.fetchJson).toHaveBeenNthCalledWith(
      1,
      'https://api.github.com/user/repos',
      expect.objectContaining({
        json: expect.objectContaining({ private: true }),
      })
    )
    expect(test.fetchJson).toHaveBeenNthCalledWith(
      2,
      'https://api.github.com/user/repos',
      expect.objectContaining({
        json: expect.objectContaining({ private: false }),
      })
    )
  })
})

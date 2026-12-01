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

describe('guarded personal GitHub append', () => {
  const repository = {
    repoId: 42,
    repositoryNodeId: 'R_synthetic',
    repoFullName: repo,
    defaultBranchName: 'main',
  }
  const sourceTree = '1'.repeat(40)
  const resultTree = '2'.repeat(40)
  const wrongTree = '3'.repeat(40)
  const target = {
    ...repository,
    refId: 'REF_synthetic',
    headOid: source,
    headTreeOid: sourceTree,
  }
  const append = {
    expectedHeadOid: source,
    expectedTreeOid: resultTree,
    clientMutationId: 'synthetic-attempt',
    message: { headline: 'Sync project', body: 'Multiline\nbody' },
    additions: [{ path: 'assets/fig.bin', bytes: Buffer.from([0, 128, 255]) }],
    deletions: [{ path: 'assets/old.bin' }],
  }

  /** @param {string} oid @param {string[]} [parents] @param {string} [treeOid] */
  function commit(
    oid,
    parents = [],
    treeOid = oid === source ? sourceTree : resultTree
  ) {
    return {
      oid,
      tree: { oid: treeOid },
      parents: {
        totalCount: parents.length,
        nodes: parents.map(oid => ({ oid })),
      },
    }
  }

  /** @param {ReturnType<typeof commit>} object @param {string} [id] */
  function ref(object, id = target.refId) {
    return {
      id,
      prefix: 'refs/heads/',
      name: repository.defaultBranchName,
      repository: { id: repository.repositoryNodeId },
      target: object,
    }
  }

  /** @param {ReturnType<typeof ref>} branch @param {Record<string, unknown>} [overrides] */
  function read(branch, overrides = {}) {
    return {
      data: {
        node: {
          id: repository.repositoryNodeId,
          nameWithOwner: repo,
          isArchived: false,
          isDisabled: false,
          viewerPermission: 'WRITE',
          defaultBranchRef: { id: branch.id },
          ref: branch,
          ...overrides,
        },
      },
    }
  }

  /** @param {ReturnType<typeof commit>} object @param {ReturnType<typeof ref>} [branch] */
  function written(object, branch = ref(object)) {
    return {
      data: {
        createCommitOnBranch: {
          clientMutationId: append.clientMutationId,
          commit: object,
          ref: branch,
        },
      },
    }
  }

  const initial = read(ref(commit(source)))
  const appended = commit(head, [source])
  const recovery = {
    ...repository,
    refId: target.refId,
    expectedHeadOid: source,
    expectedTreeOid: resultTree,
  }
  const uncertain = {
    message: 'GitHub personal append outcome could not be verified',
    info: { providerMutation: 'uncertain', status: 502 },
  }
  const authorize = () => Promise.resolve(performance.now() + 60_000)

  it('reads the qualified default ref ID and tree inside the verified repository node', async () => {
    test.fetchJson.mockResolvedValueOnce(initial)
    expect(await test.api.getPersonalAppendTarget(token, repository)).toEqual(
      target
    )
    expect(test.fetchJson.mock.calls[0][1].json.variables).toEqual({
      repositoryId: repository.repositoryNodeId,
      ref: 'refs/heads/main',
    })
    expect(test.fetchJson.mock.calls[0][1].json.query).toContain('tree { oid }')
  })

  it.each(['READ', 'TRIAGE', 'MODERATE', 'TRIAGE_PLUS', 'WRITE'])(
    'observes the exact outcome in one bounded read with GitHub %s access',
    async viewerPermission => {
      test.fetchJson.mockResolvedValueOnce(
        read(ref(appended), { viewerPermission })
      )
      const timeout = vi.spyOn(AbortSignal, 'timeout')
      try {
        expect(
          await test.api.observePersonalAppendCommit(token, recovery)
        ).toBe(head)
        const [url, options] = test.fetchJson.mock.calls[0]
        expect(url).toBe('https://api.github.com/graphql')
        expect(options).toMatchObject({
          method: 'POST',
          redirect: 'error',
          size: 64 * 1024,
          signal: expect.any(AbortSignal),
          json: {
            operationName: 'ReadPersonalAppendRef',
            query: expect.stringMatching(/^query ReadPersonalAppendRef/),
            variables: {
              repositoryId: repository.repositoryNodeId,
              ref: 'refs/heads/main',
            },
          },
        })
        expect(timeout).toHaveBeenCalledExactlyOnceWith(10_000)
        expect(test.fetchJson).toHaveBeenCalledTimes(1)
      } finally {
        timeout.mockRestore()
      }
    }
  )

  it('keeps write authority required for normal append preflight', async () => {
    test.fetchJson.mockResolvedValue(
      read(ref(appended), { viewerPermission: 'READ' })
    )
    await assert.rejects(test.api.getPersonalAppendTarget(token, repository), {
      message: 'GitHub personal append target could not be verified',
    })
    expect(test.fetchJson).toHaveBeenCalledTimes(1)
  })

  it('requires the original confirmed commit OID when one was recorded', async () => {
    test.fetchJson.mockResolvedValue(read(ref(appended)))
    expect(
      await test.api.observePersonalAppendCommit(token, {
        ...recovery,
        confirmedCommitOid: head,
      })
    ).toBe(head)
    expect(
      await test.api.observePersonalAppendCommit(token, {
        ...recovery,
        confirmedCommitOid: 'f'.repeat(40),
      })
    ).toBeNull()
    expect(
      test.fetchJson.mock.calls.map(([, opts]) => opts.json.operationName)
    ).toEqual(['ReadPersonalAppendRef', 'ReadPersonalAppendRef'])
  })

  it.each([
    ['the old head', initial],
    [
      'a third head with a different parent',
      read(ref(commit('e'.repeat(40), [head]))),
    ],
    [
      'a third head with a different tree',
      read(ref(commit('e'.repeat(40), [source], sourceTree))),
    ],
    ['multiple parents', read(ref(commit(head, [source, 'e'.repeat(40)])))],
    [
      'incomplete parent evidence',
      read(
        ref({
          ...appended,
          parents: { totalCount: 1, nodes: [] },
        })
      ),
    ],
    ['a replaced repository node', read(ref(appended), { id: 'R_other' })],
    [
      'a renamed repository',
      read(ref(appended), { nameWithOwner: 'test-account/other' }),
    ],
    [
      'a changed default ref',
      read(ref(appended), { defaultBranchRef: { id: 'REF_other' } }),
    ],
    ['a replaced ref', read(ref(appended, 'REF_other'))],
    [
      'a foreign ref repository',
      read({ ...ref(appended), repository: { id: 'R_other' } }),
    ],
    ['a different branch name', read({ ...ref(appended), name: 'other' })],
    ['no read permission', read(ref(appended), { viewerPermission: null })],
    [
      'a partial reply with an error',
      { ...read(ref(appended)), errors: [{ message: 'synthetic error' }] },
    ],
  ])('returns inconclusive for %s after one read', async (_, reply) => {
    test.fetchJson.mockResolvedValueOnce(reply)
    expect(
      await test.api.observePersonalAppendCommit(token, recovery)
    ).toBeNull()
    expect(test.fetchJson).toHaveBeenCalledTimes(1)
    expect(test.fetchJson.mock.calls[0][1].json.operationName).toBe(
      'ReadPersonalAppendRef'
    )
  })

  it('closes a rejected read and malformed local recovery evidence without retries', async () => {
    test.fetchJson.mockRejectedValueOnce(
      new Error('synthetic denied transport')
    )
    expect(
      await test.api.observePersonalAppendCommit(token, recovery)
    ).toBeNull()
    expect(
      await test.api.observePersonalAppendCommit(token, {
        ...recovery,
        refId: '',
        expectedTreeOid: '0'.repeat(40),
      })
    ).toBeNull()
    expect(test.fetchJson).toHaveBeenCalledTimes(1)
  })

  it('reads pinned tree metadata on the canonical route with bounded GET', async () => {
    const payload = { sha: sourceTree, truncated: false, tree: [] }
    test.fetchJson.mockResolvedValueOnce(payload)
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    try {
      assert.strictEqual(
        await test.api.readPersonalAppendTree(token, {
          ...target,
          repoFullName: 'TEST-ACCOUNT/Disposable',
        }),
        payload
      )
      expect(test.fetchJson).toHaveBeenCalledExactlyOnceWith(
        `${provider}/git/trees/${sourceTree}?recursive=1`,
        expect.objectContaining({
          method: 'GET',
          redirect: 'error',
          size: 4 * 1024 * 1024,
          signal: expect.any(AbortSignal),
          headers: expect.objectContaining({
            Authorization: `Bearer ${token}`,
          }),
        })
      )
      expect(timeout).toHaveBeenCalledWith(10_000)
    } finally {
      timeout.mockRestore()
    }
  })

  it.each([
    { repoFullName: 'test-account/../disposable' },
    { repoId: 0 },
    { repositoryNodeId: 'invalid id' },
    { refId: '' },
    { headOid: '0'.repeat(40) },
    { headTreeOid: 'main' },
    { headTreeOid: '0'.repeat(40) },
    { headTreeOid: '1'.repeat(64) },
  ])(
    'rejects invalid pinned tree identity %j before fetching',
    async fields => {
      await assert.rejects(
        test.api.readPersonalAppendTree(token, { ...target, ...fields }),
        { message: 'GitHub personal append tree target could not be verified' }
      )
      expect(test.fetchJson).not.toHaveBeenCalled()
    }
  )

  it('sanitizes failures on the bounded tree read', async () => {
    test.fetchJson.mockRejectedValueOnce(
      new test.RequestFailedError(500, 'private synthetic response')
    )
    await assert.rejects(test.api.readPersonalAppendTree(token, target), {
      message: 'GitHub request failed',
      info: { status: 500 },
    })
    expect(test.fetchJson).toHaveBeenCalledTimes(1)
  })

  it('writes exact binary bytes and deletes by ID with one pinned parent and exact ref and tree readback', async () => {
    const beforeDispatch = vi.fn(authorize)
    test.fetchJson
      .mockResolvedValueOnce(initial)
      .mockImplementationOnce(async () => {
        expect(beforeDispatch).toHaveBeenCalledTimes(1)
        return written(appended)
      })
      .mockResolvedValueOnce(read(ref(appended)))

    assert.deepEqual(
      await test.api.appendPersonalCommit(
        token,
        target,
        append,
        beforeDispatch
      ),
      {
        commitOid: head,
      }
    )
    expect(test.fetchJson.mock.calls[1][0]).toBe(
      'https://api.github.com/graphql'
    )
    expect(test.fetchJson.mock.calls[1][1]).toMatchObject({
      redirect: 'error',
      signal: expect.any(AbortSignal),
      headers: { Authorization: `Bearer ${token}` },
      json: {
        operationName: 'AppendPersonalCommit',
        variables: {
          input: {
            branch: { id: target.refId },
            expectedHeadOid: source,
            clientMutationId: append.clientMutationId,
            message: append.message,
            fileChanges: {
              additions: [{ path: 'assets/fig.bin', contents: 'AID/' }],
              deletions: append.deletions,
            },
          },
        },
      },
    })
    expect(test.fetchJson.mock.calls[1][1].json.variables.input.branch).toEqual(
      {
        id: target.refId,
      }
    )
    expect(
      test.fetchJson.mock.calls[1][1].json.variables.input
    ).not.toHaveProperty('expectedTreeOid')
    expect(test.fetchJson.mock.calls[1][1].json.query).toContain('tree { oid }')
    expect(test.fetchJson.mock.calls[2][1].json.variables).toEqual({
      repositoryId: repository.repositoryNodeId,
      ref: 'refs/heads/main',
    })
    expect(test.fetchJson).toHaveBeenCalledTimes(3)
  })

  it('waits for fresh provider state before checking authority and preserves refusal without dispatch', async () => {
    const freshRead = Promise.withResolvers()
    test.fetchJson.mockReturnValueOnce(freshRead.promise)
    const denial = new OError('Synthetic append authorization denied', {
      status: 403,
    })
    const beforeDispatch = vi.fn(async () => {
      throw denial
    })
    const result = assert.rejects(
      test.api.appendPersonalCommit(token, target, append, beforeDispatch),
      error => error === denial
    )

    expect(test.fetchJson).toHaveBeenCalledTimes(1)
    expect(beforeDispatch).not.toHaveBeenCalled()
    freshRead.resolve(initial)
    await result
    expect(beforeDispatch).toHaveBeenCalledTimes(1)
    expect(
      test.fetchJson.mock.calls.map(([, options]) => options.json.operationName)
    ).toEqual(['ReadPersonalAppendRef'])
  })

  it.each([
    ['expired', -1],
    ['shorter than the full provider timeout', 9_999],
    ['positive infinity', Infinity],
    ['negative infinity', -Infinity],
    ['not a number', NaN],
  ])('does not dispatch with a deadline that is %s', async (_, remainingMs) => {
    test.fetchJson
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(written(appended))
      .mockResolvedValueOnce(read(ref(appended)))
    const beforeDispatch = vi.fn(async () => performance.now() + remainingMs)

    await assert.rejects(
      test.api.appendPersonalCommit(token, target, append, beforeDispatch),
      {
        message: 'GitHub personal append authority expired before dispatch',
        info: { providerMutation: 'not-dispatched', status: 409 },
      }
    )
    expect(beforeDispatch).toHaveBeenCalledTimes(1)
    expect(test.fetchJson).toHaveBeenCalledTimes(1)
  })

  it.each([
    [
      'different default ref',
      read(ref(commit(source)), { defaultBranchRef: { id: 'REF_wrong' } }),
    ],
    [
      'read-only OAuth',
      read(ref(commit(source)), { viewerPermission: 'READ' }),
    ],
    ['advanced head', read(ref(commit(head)))],
    [
      'changed base tree at the same head',
      read(ref(commit(source, [], wrongTree))),
    ],
    ['different ref ID', read(ref(commit(source), 'REF_other'))],
    ['different repository node', read(ref(commit(source)), { id: 'R_other' })],
  ])('declines to dispatch with %s on preflight', async (_, reply) => {
    const beforeDispatch = vi.fn(authorize)
    test.fetchJson.mockResolvedValueOnce(reply)
    await assert.rejects(
      test.api.appendPersonalCommit(token, target, append, beforeDispatch),
      {
        message: 'GitHub personal append target could not be verified',
        info: { providerMutation: 'not-dispatched', status: 502 },
      }
    )
    expect(beforeDispatch).not.toHaveBeenCalled()
    expect(test.fetchJson).toHaveBeenCalledTimes(1)
  })

  it.each([
    [
      'a file over 512 KiB',
      { additions: [{ path: 'large', bytes: Buffer.alloc(512 * 1024 + 1) }] },
    ],
    [
      'over 1 MiB of contents',
      {
        additions: Array.from({ length: 3 }, (_, index) => ({
          path: `file-${index}`,
          bytes: Buffer.alloc(512 * 1024),
        })),
      },
    ],
    [
      'over 32 paths',
      {
        deletions: Array.from({ length: 33 }, (_, index) => ({
          path: `file-${index}`,
        })),
      },
    ],
    ['the same path twice', { deletions: [{ path: 'assets/fig.bin' }] }],
    ['unsafe path', { deletions: [{ path: 'safe/../elsewhere' }] }],
    ['an empty plan', { additions: [], deletions: [] }],
    ['an invalid expected tree OID', { expectedTreeOid: 'bad-tree' }],
    [
      'a different expected tree hash length',
      { expectedTreeOid: '2'.repeat(64) },
    ],
  ])('rejects %s before sending a request', async (_, fields) => {
    const beforeDispatch = vi.fn(authorize)
    await assert.rejects(
      test.api.appendPersonalCommit(
        token,
        target,
        { ...append, ...fields },
        beforeDispatch
      ),
      {
        message: 'Invalid GitHub personal append plan',
        info: { providerMutation: 'not-dispatched', status: 400 },
      }
    )
    expect(beforeDispatch).not.toHaveBeenCalled()
    expect(test.fetchJson).not.toHaveBeenCalled()
  })

  it.each([
    ['a wrong sole parent', written(commit(head, ['c'.repeat(40)]))],
    ['an extra parent', written(commit(head, [source, 'c'.repeat(40)]))],
    [
      'a different commit tree',
      written(commit(head, [source], wrongTree), ref(appended)),
    ],
    [
      'a different ref target tree',
      written(appended, ref(commit(head, [source], wrongTree))),
    ],
    ['a different branch ID', written(appended, ref(appended, 'REF_other'))],
    [
      'a different repository ID',
      written(appended, { ...ref(appended), repository: { id: 'R_other' } }),
    ],
    ['a null mutation payload', { data: { createCommitOnBranch: null } }],
    [
      'a GraphQL error with data',
      {
        ...written(appended),
        errors: [{ message: 'private synthetic provider text' }],
      },
    ],
  ])('keeps %s in the reply uncertain without retry', async (_, reply) => {
    test.fetchJson.mockResolvedValueOnce(initial).mockResolvedValueOnce(reply)
    await assert.rejects(
      test.api.appendPersonalCommit(token, target, append, authorize),
      uncertain
    )
    expect(test.fetchJson).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['a wrong sole parent', read(ref(commit(head, ['c'.repeat(40)])))],
    ['a different tree', read(ref(commit(head, [source], wrongTree)))],
    ['a different ref ID', read(ref(appended, 'REF_other'))],
    ['a different repository node', read(ref(appended), { id: 'R_other' })],
    ['the prior head', initial],
  ])(
    'keeps %s on independent readback uncertain without retry',
    async (_, reply) => {
      test.fetchJson
        .mockResolvedValueOnce(initial)
        .mockResolvedValueOnce(written(appended))
        .mockResolvedValueOnce(reply)
      await assert.rejects(
        test.api.appendPersonalCommit(token, target, append, authorize),
        uncertain
      )
      expect(test.fetchJson).toHaveBeenCalledTimes(3)
    }
  )

  it.each([403, 409, 422])(
    'keeps GraphQL HTTP %s after dispatch uncertain without retry',
    async status => {
      test.fetchJson
        .mockResolvedValueOnce(initial)
        .mockRejectedValueOnce(
          new test.RequestFailedError(status, 'private synthetic response')
        )
      await assert.rejects(
        test.api.appendPersonalCommit(token, target, append, authorize),
        uncertain
      )
      expect(test.fetchJson).toHaveBeenCalledTimes(2)
    }
  )

  it('keeps a lost response after dispatch uncertain without retry', async () => {
    test.fetchJson
      .mockResolvedValueOnce(initial)
      .mockRejectedValueOnce(new Error('private synthetic transport failure'))
    await assert.rejects(
      test.api.appendPersonalCommit(token, target, append, authorize),
      uncertain
    )
    expect(test.fetchJson).toHaveBeenCalledTimes(2)
  })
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

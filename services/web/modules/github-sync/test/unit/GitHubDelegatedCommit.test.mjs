// @ts-check
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { beforeEach, expect, it, vi } from 'vitest'

import {
  DelegatedGitObjectWriteError,
  writeDelegatedFastForwardCommit,
} from '../../app/src/GitHubDelegatedCommit.mjs'
import { planGitExportChanges } from '../../app/src/GitHubExportPlan.mjs'

const mock = vi.hoisted(() => ({
  enabled: { projectDelegationEnabled: true },
  proxy: /** @type {string | undefined} */ (undefined),
  now: 1000,
  verify: vi.fn(),
  mint: vi.fn(),
  branchHead: vi.fn(),
  readBlob: vi.fn(),
  listPaths: vi.fn(),
  diff: vi.fn(),
  reauthorize: vi.fn(),
  project: vi.fn(),
  owner: vi.fn(),
  prepare: vi.fn(),
  fetch: vi.fn(),
}))
vi.mock('@overleaf/settings', () => ({
  default: {
    githubSync: mock.enabled,
    get providerHttpsProxy() {
      return mock.proxy
    },
  },
}))
vi.mock('node:perf_hooks', () => ({ performance: { now: () => mock.now } }))
vi.mock('@overleaf/fetch-utils', () => ({ fetchJsonWithResponse: mock.fetch }))
vi.mock('../../app/src/GitHubApiClient.mjs', () => ({
  default: { getBranchHead: mock.branchHead },
}))
vi.mock('../../app/src/HistoryManager.mjs', () => ({
  default: {
    getProjectFileTreeDiff: mock.diff,
    getPathsAtVersion: mock.listPaths,
    getProjectFileBuffer: mock.readBlob,
  },
}))
vi.mock(
  '../../../../app/src/Features/Integrations/ProviderHttpsAgent.mjs',
  () => ({ withProviderHttpsAgent: mock.prepare })
)

const repo = {
  repoId: 23,
  installationId: 42,
  repoFullName: 'lab/synthetic',
  defaultBranchName: 'release/main',
}
const scope = { ...repo, revision: '224121fb-6457-4915-afce-d77bdde548cf' }
const parentCommit = '1'.repeat(40)
const baseTree = '2'.repeat(40)
const newTree = '3'.repeat(40)
const newCommit = '4'.repeat(40)
const body = Buffer.from('synthetic content')
const blobSha = createHash('sha1')
  .update(`blob ${body.length}\0`)
  .update(body)
  .digest('hex')
const plan = {
  parentCommit,
  message: 'Synthetic update',
  upsertPaths: ['chapter/file.tex'],
  deletePaths: ['old.tex'],
  readBlob: mock.readBlob,
}
const leases = {
  project: { assertHeldFor: mock.project },
  owner: { assertHeldFor: mock.owner },
  reauthorize: mock.reauthorize,
}
const client = {
  verifyRepositoryInstallation: mock.verify,
  mintToken: mock.mint,
}
const origin = 'https://api.github.com/repos/lab/synthetic/git/'

/** @param {number} status @param {unknown} json */
function response(status, json) {
  return { response: { status }, json }
}

beforeEach(() => {
  vi.resetAllMocks()
  mock.enabled.projectDelegationEnabled = true
  mock.proxy = undefined
  mock.now = 1000
  mock.verify.mockResolvedValue(repo)
  mock.mint.mockResolvedValue({
    repositoryId: repo.repoId,
    contents: 'write',
    expiresAt: Date.now() + 60_000,
    getAccessToken: () => 'synthetic-scoped-app-token',
  })
  mock.branchHead.mockResolvedValue(parentCommit)
  mock.readBlob.mockResolvedValue(body.toString('base64'))
  mock.reauthorize.mockResolvedValue(scope)
  mock.project.mockResolvedValue(45_000)
  mock.owner.mockResolvedValue(40_000)
  mock.prepare.mockImplementation((_, __, options) => options)
  mock.fetch
    .mockResolvedValueOnce(
      response(200, { sha: parentCommit, tree: { sha: baseTree } })
    )
    .mockResolvedValueOnce(response(201, { sha: blobSha }))
    .mockResolvedValueOnce(response(201, { sha: newTree }))
    .mockResolvedValueOnce(
      response(201, {
        sha: newCommit,
        tree: { sha: newTree },
        parents: [{ sha: parentCommit }],
      })
    )
})

it('creates only the checked blob, bounded base tree overlay and single-parent commit', async () => {
  const result = await writeDelegatedFastForwardCommit(
    client,
    scope,
    leases,
    plan
  )
  expect(result).toBe(newCommit)
  expect(mock.verify).toHaveBeenCalledExactlyOnceWith({
    repoId: repo.repoId,
    repoFullName: repo.repoFullName,
    defaultBranchName: repo.defaultBranchName,
  })
  expect(mock.mint).toHaveBeenCalledExactlyOnceWith({
    repositoryId: repo.repoId,
    installationId: repo.installationId,
    contents: 'write',
  })
  expect(mock.branchHead).toHaveBeenCalledExactlyOnceWith(
    'synthetic-scoped-app-token',
    repo.repoFullName,
    repo.defaultBranchName,
    { delegatedPreview: true }
  )
  expect(mock.fetch.mock.calls.map(([url]) => url)).toEqual(
    [`commits/${parentCommit}`, 'blobs', 'trees', 'commits'].map(
      path => origin + path
    )
  )
  const operations = mock.fetch.mock.calls
    .slice(1)
    .map(([, options]) => options)
  expect(
    operations.map(options => JSON.parse(options.body.toString()))
  ).toEqual([
    { content: body.toString('base64'), encoding: 'base64' },
    {
      base_tree: baseTree,
      tree: [
        { path: 'old.tex', sha: null, type: 'blob', mode: '100644' },
        {
          path: 'chapter/file.tex',
          sha: blobSha,
          type: 'blob',
          mode: '100644',
        },
      ],
    },
    { tree: newTree, parents: [parentCommit], message: plan.message },
  ])
  for (const [, options] of mock.fetch.mock.calls) {
    expect(options).toMatchObject({
      redirect: 'error',
      signal: expect.any(AbortSignal),
      headers: expect.objectContaining({
        Authorization: 'Bearer synthetic-scoped-app-token',
      }),
    })
  }
  expect(mock.reauthorize).toHaveBeenCalledTimes(3)
  expect(mock.project.mock.calls).toEqual([[10_250], [10_250], [10_250]])
  expect(mock.owner.mock.calls).toEqual([[10_250], [10_250], [10_250]])
})

it('uses the same request deadline for the configured HTTPS proxy and each write', async () => {
  const { withProviderHttpsAgent } =
    /** @type {typeof import('../../../../app/src/Features/Integrations/ProviderHttpsAgent.mjs')} */ (
      await vi.importActual(
        '../../../../app/src/Features/Integrations/ProviderHttpsAgent.mjs'
      )
    )
  mock.proxy = 'http://127.0.0.1:18443'
  mock.prepare.mockImplementation(withProviderHttpsAgent)

  assert.equal(
    await writeDelegatedFastForwardCommit(client, scope, leases, plan),
    newCommit
  )

  for (const [index, [, options]] of mock.fetch.mock.calls.entries()) {
    const [, , prepared] = mock.prepare.mock.calls[index]
    expect(options.signal).toBeInstanceOf(AbortSignal)
    expect(options.signal).toBe(prepared.signal)
    expect(options.agent).toBeTypeOf('function')
  }
  expect(mock.fetch).toHaveBeenCalledTimes(4)
})

it('prepares both sides of a history rename and refuses a workflow move before opening content', async () => {
  const workflow = '.github/workflows/build.yml'
  mock.diff.mockResolvedValue([
    { operation: 'renamed', pathname: workflow, newPathname: 'notes.yml' },
  ])
  mock.listPaths
    .mockResolvedValueOnce({ paths: [workflow] })
    .mockResolvedValueOnce({ paths: ['notes.yml'] })
  const paths = await planGitExportChanges('synthetic-project', 1, 2)
  expect(paths).toMatchObject({
    upsertPaths: ['notes.yml'],
    deletePaths: [workflow],
  })
  await assert.rejects(
    writeDelegatedFastForwardCommit(client, scope, leases, {
      parentCommit,
      message: plan.message,
      ...paths,
    }),
    /workflows/
  )
  expect(mock.readBlob).not.toHaveBeenCalled()
  expect(mock.verify).not.toHaveBeenCalled()
})

it.each([
  '.github/workflows/build.yml',
  '.GITHUB/WORKFLOWS',
  '.github',
  'a/../.github/workflows/main.yml',
])(
  'refuses workflow-affecting path %s before any history content or provider request',
  async path => {
    await assert.rejects(
      writeDelegatedFastForwardCommit(client, scope, leases, {
        ...plan,
        deletePaths: [path],
      }),
      /workflows|invalid/i
    )
    expect(mock.readBlob).not.toHaveBeenCalled()
    expect(mock.verify).not.toHaveBeenCalled()
    expect(mock.mint).not.toHaveBeenCalled()
    expect(mock.fetch).not.toHaveBeenCalled()
  }
)

it('keeps disabled mode and empty plans inert', async () => {
  mock.enabled.projectDelegationEnabled = false
  await assert.rejects(
    writeDelegatedFastForwardCommit(client, scope, leases, plan),
    /unavailable/
  )
  mock.enabled.projectDelegationEnabled = true
  expect(
    await writeDelegatedFastForwardCommit(client, scope, leases, {
      ...plan,
      upsertPaths: [],
      deletePaths: [],
    })
  ).toBeNull()
  expect(mock.verify).not.toHaveBeenCalled()
  expect(mock.readBlob).not.toHaveBeenCalled()
  expect(mock.fetch).not.toHaveBeenCalled()
})

it('refuses overlapping entries before uploads, including ancestor collisions around a lexically intervening path', async () => {
  await assert.rejects(
    writeDelegatedFastForwardCommit(client, scope, leases, {
      ...plan,
      upsertPaths: ['a', 'a.txt'],
      deletePaths: ['a/b'],
    }),
    /paths/
  )
  expect(mock.verify).not.toHaveBeenCalled()
  expect(mock.readBlob).not.toHaveBeenCalled()
  expect(mock.fetch).not.toHaveBeenCalled()
})

it('denies a different verified repository, token repository or remote branch head', async () => {
  mock.verify.mockResolvedValueOnce({ ...repo, repoId: 99 })
  await assert.rejects(
    writeDelegatedFastForwardCommit(client, scope, leases, plan),
    /installation or branch changed/
  )
  expect(mock.mint).not.toHaveBeenCalled()
  mock.mint.mockResolvedValueOnce({ contents: 'write', repositoryId: 99 })
  await assert.rejects(
    writeDelegatedFastForwardCommit(client, scope, leases, plan),
    /grant changed/
  )
  expect(mock.branchHead).not.toHaveBeenCalled()
  mock.branchHead.mockResolvedValueOnce('5'.repeat(40))
  await assert.rejects(
    writeDelegatedFastForwardCommit(client, scope, leases, plan),
    /head changed/
  )
  expect(mock.readBlob).not.toHaveBeenCalled()
  expect(mock.fetch).not.toHaveBeenCalled()
})

it('verifies the exact parent tree before ever opening a changed file', async () => {
  mock.fetch
    .mockReset()
    .mockResolvedValueOnce(
      response(200, { sha: newCommit, tree: { sha: baseTree } })
    )
  await assert.rejects(
    writeDelegatedFastForwardCommit(client, scope, leases, plan),
    /parent tree/
  )
  expect(mock.readBlob).not.toHaveBeenCalled()
  expect(mock.reauthorize).not.toHaveBeenCalled()
  expect(mock.fetch).toHaveBeenCalledExactlyOnceWith(
    origin + `commits/${parentCommit}`,
    expect.objectContaining({ method: 'GET', redirect: 'error' })
  )
})

it('halts a tree POST when the exact editor revision is lost after a confirmed blob', async () => {
  mock.reauthorize.mockResolvedValueOnce(scope).mockResolvedValueOnce({
    ...scope,
    revision: '244af6db-d949-497a-927c-02d321ca1545',
  })
  await assert.rejects(
    writeDelegatedFastForwardCommit(client, scope, leases, plan),
    error =>
      error instanceof DelegatedGitObjectWriteError &&
      error.operation === 'trees' &&
      error.outcome === 'not-dispatched'
  )
  expect(mock.fetch.mock.calls.map(([url]) => url)).toEqual([
    origin + `commits/${parentCommit}`,
    origin + 'blobs',
  ])
  expect(mock.reauthorize).toHaveBeenCalledTimes(2)
})

it('declines an expired dispatch budget after waiting for both leases', async () => {
  mock.project.mockResolvedValueOnce(14_000)
  mock.owner.mockImplementationOnce(async () => {
    mock.now = 8000
    return 40_000
  })
  await assert.rejects(
    writeDelegatedFastForwardCommit(client, scope, leases, plan),
    error =>
      error instanceof DelegatedGitObjectWriteError &&
      error.operation === 'blobs' &&
      error.outcome === 'not-dispatched'
  )
  expect(mock.fetch).toHaveBeenCalledTimes(1)
})

it('waits for the first upload to settle and halts all later stages after an uncertain transport result', async () => {
  /** @type {PromiseWithResolvers<void>} */
  const entered = Promise.withResolvers()
  const responseGate = Promise.withResolvers()
  mock.fetch
    .mockReset()
    .mockResolvedValueOnce(
      response(200, { sha: parentCommit, tree: { sha: baseTree } })
    )
    .mockImplementationOnce(() => {
      entered.resolve()
      return responseGate.promise
    })
  const request = writeDelegatedFastForwardCommit(client, scope, leases, {
    ...plan,
    upsertPaths: ['first.tex', 'second.tex'],
  })
  const outcome = assert.rejects(
    request,
    error =>
      error instanceof DelegatedGitObjectWriteError &&
      error.operation === 'blobs' &&
      error.outcome === 'uncertain' &&
      !error.message.includes('opaque response/body')
  )
  await entered.promise
  expect(mock.readBlob).toHaveBeenCalledExactlyOnceWith('first.tex')
  expect(mock.fetch).toHaveBeenCalledTimes(2)
  responseGate.reject(new Error('opaque response/body'))
  await outcome
  expect(mock.readBlob).toHaveBeenCalledExactlyOnceWith('first.tex')
  expect(mock.fetch).toHaveBeenCalledTimes(2)
})

it('requires the returned blob digest and exact commit ancestry', async () => {
  mock.fetch
    .mockReset()
    .mockResolvedValueOnce(
      response(200, { sha: parentCommit, tree: { sha: baseTree } })
    )
    .mockResolvedValueOnce(response(201, { sha: '0'.repeat(40) }))
  await assert.rejects(
    writeDelegatedFastForwardCommit(client, scope, leases, plan),
    {
      operation: 'blobs',
      outcome: 'uncertain',
    }
  )
  expect(mock.fetch).toHaveBeenCalledTimes(2)
  mock.fetch
    .mockReset()
    .mockResolvedValueOnce(
      response(200, { sha: parentCommit, tree: { sha: baseTree } })
    )
    .mockResolvedValueOnce(response(201, { sha: blobSha }))
    .mockResolvedValueOnce(response(201, { sha: newTree }))
    .mockResolvedValueOnce(
      response(201, {
        sha: newCommit,
        tree: { sha: newTree },
        parents: [{ sha: '9'.repeat(40) }],
      })
    )
  await assert.rejects(
    writeDelegatedFastForwardCommit(client, scope, leases, plan),
    {
      operation: 'commits',
      outcome: 'uncertain',
    }
  )
  expect(mock.fetch).toHaveBeenCalledTimes(4)
})

it('refuses a mismatched mixed parent tree before any immutable writes', async () => {
  await assert.rejects(
    writeDelegatedFastForwardCommit(client, scope, leases, {
      ...plan,
      expectedParentTree: '0'.repeat(40),
      expectedResultTree: newTree,
    }),
    /parent tree changed/
  )
  expect(mock.fetch.mock.calls.map(([url]) => url)).toEqual([
    origin + 'commits/' + parentCommit,
  ])
  expect(mock.readBlob).not.toHaveBeenCalled()
})

it('refuses to create a commit if a mixed result tree differs from the plan', async () => {
  await assert.rejects(
    writeDelegatedFastForwardCommit(client, scope, leases, {
      ...plan,
      expectedParentTree: baseTree,
      expectedResultTree: '0'.repeat(40),
    }),
    { operation: 'trees', outcome: 'uncertain' }
  )
  expect(mock.fetch.mock.calls.map(([url]) => url)).toEqual([
    origin + 'commits/' + parentCommit,
    origin + 'blobs',
    origin + 'trees',
  ])
})

// @ts-check
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { beforeEach, expect, it, vi } from 'vitest'

import {
  createGitHubAppBranchReader,
  createGitHubAppSnapshotReader,
} from '../../app/src/GitHubAppSnapshotReader.mjs'

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  proxy: vi.fn(),
  verify: vi.fn(),
  mint: vi.fn(),
  settings: { projectDelegationEnabled: true },
}))
vi.mock('@overleaf/settings', () => ({
  default: { githubSync: mocks.settings },
}))
vi.mock('@overleaf/fetch-utils', () => ({ fetchJsonWithResponse: mocks.fetch }))
vi.mock(
  '../../../../app/src/Features/Integrations/ProviderHttpsAgent.mjs',
  () => ({ withProviderHttpsAgent: mocks.proxy })
)

const repositoryLink = {
  repoId: 23,
  repoFullName: 'Lab/Example',
  defaultBranchName: 'release/main',
}
const installation = { ...repositoryLink, installationId: 42 }
const scope = {
  ...installation,
  revision: '224121fb-6457-4915-afce-d77bdde548cf',
}
const baseCommit = 'a'.repeat(40)
const head = 'b'.repeat(40)
const baseTree = 'c'.repeat(40)
const headTree = 'd'.repeat(40)
const directory = {
  path: 'chapters',
  type: 'tree',
  mode: '040000',
  sha: 'e'.repeat(40),
}
const remoteDirectory = { ...directory, sha: '1'.repeat(40) }
const blob = Buffer.from('Synthetic updated document')
const blobHash = createHash('sha1')
  .update(`blob ${blob.length}\0`)
  .update(blob)
  .digest('hex')
const previous = {
  path: 'chapters/main.tex',
  type: 'blob',
  mode: '100644',
  sha: 'f'.repeat(40),
}
const updated = { ...previous, sha: blobHash }
const remoteBlob = { ...updated, size: blob.length }
const origin = 'https://api.github.com/repos/lab/example/'
const token = 'synthetic-scoped-app-token'
const grant = {
  repositoryId: repositoryLink.repoId,
  contents: 'read',
  getAccessToken: () => token,
}
const comparison = {
  status: 'ahead',
  ahead_by: 1,
  behind_by: 0,
  base_commit: { sha: baseCommit },
  merge_base_commit: { sha: baseCommit },
}
const expectedTrees = [
  { sha: baseTree, truncated: false, tree: [directory, previous] },
  { sha: headTree, truncated: false, tree: [remoteDirectory, remoteBlob] },
]

/** @param {unknown} value @param {number} [status] */
function reply(value, status = 200) {
  return { response: { status }, json: value }
}

function configureReader() {
  return createGitHubAppSnapshotReader({
    verifyRepositoryInstallation: mocks.verify,
    mintToken: mocks.mint,
  })
}

/** @param {unknown} [compare] @param {unknown} [currentTree] */
function mockSnapshot(compare = comparison, currentTree = expectedTrees[1]) {
  mocks.fetch.mockImplementation(async url => {
    switch (url) {
      case origin + 'branches/release%2Fmain':
        return reply({ name: 'release/main', commit: { sha: head } })
      case origin + `compare/${baseCommit}...${head}?per_page=1`:
        return reply(compare)
      case origin + 'git/commits/' + baseCommit:
        return reply({ sha: baseCommit, tree: { sha: baseTree } })
      case origin + 'git/commits/' + head:
        return reply({ sha: head, tree: { sha: headTree } })
      case origin + `git/trees/${baseTree}?recursive=1`:
        return reply(expectedTrees[0])
      case origin + `git/trees/${headTree}?recursive=1`:
        return reply(currentTree)
      case origin + 'git/blobs/' + blobHash: {
        const encoded = blob.toString('base64')
        return reply({
          sha: blobHash,
          encoding: 'base64',
          size: blob.length,
          content: encoded.slice(0, 16) + '\n' + encoded.slice(16) + '\n',
        })
      }
      default:
        assert.fail('Unexpected synthetic GitHub URL')
    }
  })
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.settings.projectDelegationEnabled = true
  mocks.verify.mockResolvedValue(installation)
  mocks.mint.mockResolvedValue({ ...grant, expiresAt: Date.now() + 600_000 })
  mocks.proxy.mockImplementation((_, __, options) => options)
  mockSnapshot()
})

it('reads an immutable snapshot through one repository-scoped App grant', async () => {
  const { snapshot, treeHeads, readBlob } = await configureReader()(
    scope,
    baseCommit
  )
  expect(mocks.verify).toHaveBeenCalledExactlyOnceWith(repositoryLink)
  expect(mocks.mint).toHaveBeenCalledExactlyOnceWith({
    repositoryId: installation.repoId,
    installationId: installation.installationId,
    contents: 'read',
  })
  expect(treeHeads).toEqual({ base: baseTree, remote: headTree })
  expect(snapshot).toEqual({
    baseCommit,
    remoteCommit: head,
    fastForward: true,
    base: [directory, previous],
    remote: [remoteDirectory, updated],
  })
  expect(await readBlob(snapshot.remote[1], 1024)).toEqual(blob)
  expect(mocks.fetch.mock.calls.map(([url]) => url).sort()).toEqual(
    [
      'branches/release%2Fmain',
      `compare/${baseCommit}...${head}?per_page=1`,
      'git/commits/' + baseCommit,
      'git/commits/' + head,
      `git/trees/${baseTree}?recursive=1`,
      `git/trees/${headTree}?recursive=1`,
      'git/blobs/' + blobHash,
    ]
      .map(path => origin + path)
      .sort()
  )
  for (const [url, options] of mocks.fetch.mock.calls) {
    expect(mocks.proxy).toHaveBeenCalledWith('github', url, options)
    expect(options).toMatchObject({
      method: 'GET',
      redirect: 'error',
      signal: expect.any(AbortSignal),
      headers: { Authorization: 'Bearer ' + token },
    })
    expect(options.size).toBeGreaterThan(0)
    expect(options.size).toBeLessThanOrEqual(4 * 1024 * 1024)
  }
})

it('rejects a changed installation or broader grant before content requests', async () => {
  mocks.verify.mockResolvedValueOnce({ ...installation, installationId: 43 })
  await assert.rejects(configureReader()(scope, baseCommit), /installation/)
  expect(mocks.mint).not.toHaveBeenCalled()
  mocks.mint.mockResolvedValueOnce({ ...grant, contents: 'write' })
  await assert.rejects(configureReader()(scope, baseCommit), /grant/)
  expect(mocks.fetch).not.toHaveBeenCalled()
})

it('stops before content requests when the branch is not the authorized branch', async () => {
  mocks.fetch.mockResolvedValueOnce(
    reply({ name: 'main', commit: { sha: head } })
  )
  await assert.rejects(configureReader()(scope, baseCommit), /branch/)
  expect(mocks.fetch).toHaveBeenCalledTimes(1)
})

it('requires the approved prior checkpoint to be the fast-forward merge base', async () => {
  mockSnapshot({ ...comparison, merge_base_commit: { sha: '0'.repeat(40) } })
  await assert.rejects(configureReader()(scope, baseCommit), /fast-forward/)
  expect(mocks.fetch).toHaveBeenCalledTimes(2)
})

it.each([
  ['wrong tree SHA', { ...expectedTrees[1], sha: baseTree }],
  ['truncated', { ...expectedTrees[1], truncated: true }],
  ['missing parent', { ...expectedTrees[1], tree: [remoteBlob] }],
  [
    'duplicate',
    { ...expectedTrees[1], tree: [directory, remoteBlob, remoteBlob] },
  ],
  [
    'oversized',
    {
      ...expectedTrees[1],
      tree: Array.from({ length: 10_001 }, () => remoteBlob),
    },
  ],
])('rejects an incomplete snapshot tree (%s)', async (_, tree) => {
  mockSnapshot(comparison, tree)
  await assert.rejects(configureReader()(scope, baseCommit), /tree/)
})

it('limits blob access to the exact entries and byte budget of the remote snapshot', async () => {
  const { snapshot, readBlob } = await configureReader()(scope, baseCommit)
  const entry = snapshot.remote[1]
  await assert.rejects(readBlob({ ...entry, sha: baseCommit }, 512), /blob/)
  await assert.rejects(readBlob(entry, blob.length - 1), /blob/)
  expect(mocks.fetch).toHaveBeenCalledTimes(6)
  mocks.fetch.mockResolvedValueOnce(
    reply({
      sha: blobHash,
      encoding: 'base64',
      size: blob.length,
      content: Buffer.alloc(blob.length).toString('base64'),
    })
  )
  await assert.rejects(readBlob(entry, 512), /blob/)
})

it('does not follow or expose redirected provider responses', async () => {
  mocks.fetch.mockRejectedValueOnce(new Error('synthetic private response'))
  await assert.rejects(configureReader()(scope, baseCommit), {
    message: 'GitHub snapshot request failed',
    info: { status: 502 },
  })
  expect(mocks.fetch).toHaveBeenCalledTimes(1)
})

it('loads the same pinned tree once when the remote head is already current', async () => {
  mocks.fetch.mockResolvedValueOnce(
    reply({ name: scope.defaultBranchName, commit: { sha: baseCommit } })
  )
  const { snapshot } = await configureReader()(scope, baseCommit)
  expect(snapshot.remoteCommit).toBe(baseCommit)
  expect(snapshot.remote).toEqual(snapshot.base)
  expect(mocks.fetch).toHaveBeenCalledTimes(3)
})

it('re-observes the exact already-approved branch with a fresh scoped provider read', async () => {
  const { readHead } = await configureReader()(scope, baseCommit)
  mocks.fetch.mockClear()
  mocks.verify.mockClear()
  mocks.mint.mockClear()
  const newHead = '9'.repeat(40)
  mocks.fetch.mockResolvedValueOnce(
    reply({ name: 'release/main', commit: { sha: newHead } })
  )
  expect(await readHead()).toBe(newHead)
  expect(mocks.verify).toHaveBeenCalledExactlyOnceWith(repositoryLink)
  expect(mocks.mint).toHaveBeenCalledExactlyOnceWith({
    repositoryId: repositoryLink.repoId,
    installationId: installation.installationId,
    contents: 'read',
  })
  expect(mocks.fetch).toHaveBeenCalledExactlyOnceWith(
    origin + 'branches/release%2Fmain',
    expect.objectContaining({
      method: 'GET',
      redirect: 'error',
      signal: expect.any(AbortSignal),
    })
  )
})

it('rejects a missing branch or changed approved installation during direct observation', async () => {
  const observe = createGitHubAppBranchReader({
    verifyRepositoryInstallation: mocks.verify,
    mintToken: mocks.mint,
  })
  mocks.fetch.mockResolvedValueOnce(reply({}, 404))
  await assert.rejects(observe(scope), /snapshot request failed/)
  mocks.fetch.mockClear()
  mocks.verify.mockResolvedValueOnce({
    ...installation,
    installationId: installation.installationId + 1,
  })
  await assert.rejects(observe(scope), /installation changed/)
  expect(mocks.fetch).not.toHaveBeenCalled()
})

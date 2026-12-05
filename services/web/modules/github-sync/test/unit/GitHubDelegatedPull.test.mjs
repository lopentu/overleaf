// @ts-check
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { Types } from 'mongoose'
import { beforeEach, expect, it, vi } from 'vitest'
import { runDelegatedCleanSync } from '../../app/src/GitHubDelegatedCleanSync.mjs'
import { applyDelegatedPull } from '../../app/src/GitHubDelegatedPull.mjs'
import { recoverDelegatedPull } from '../../app/src/GitHubDelegatedPullRecovery.mjs'

const mocks = vi.hoisted(() => ({
  settings: {
    githubSync: {
      projectDelegationEnabled: true,
      projectDelegationWritesEnabled: false,
      projectDelegationMixedWritesEnabled: false,
      projectDelegationStructuralPullEnabled: false,
    },
  },
  state: vi.fn(),
  outgoing: vi.fn(),
  mixed: vi.fn(),
  claim: vi.fn(),
  matches: vi.fn(),
  finish: vi.fn(),
  authorized: vi.fn(),
  mutation: vi.fn(),
  ownerRecovery: vi.fn(),
  verify: vi.fn(),
  reader: vi.fn(),
  head: vi.fn(),
  provider: vi.fn(),
  targets: vi.fn(),
  snapshot: vi.fn(),
  checkpointSnapshot: vi.fn(),
  latest: vi.fn(),
  fileType: vi.fn(),
  stage: vi.fn(),
  apply: vi.fn(),
  flush: vi.fn(),
  remove: vi.fn(),
  updateOne: vi.fn(),
  personalMerge: vi.fn(),
}))

vi.mock('@overleaf/settings', () => ({ default: mocks.settings }))
vi.mock('@overleaf/fetch-utils', () => ({
  fetchJsonWithResponse: mocks.provider,
}))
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
vi.mock('node:fs/promises', () => ({ default: { unlink: mocks.remove } }))
vi.mock('../../app/src/GitMerge.mjs', () => ({
  doGitMerge: mocks.personalMerge,
  captureImportTargets: mocks.targets,
  getEntryHash: (
    /** @type {{data?:{hash?:string, content?:string}}} */ entry
  ) =>
    entry?.data?.hash ??
    (typeof entry?.data?.content === 'string'
      ? blobHash(entry.data.content)
      : null),
  validateFileName: () => null,
}))
vi.mock('../../app/src/GitHubDelegatedMixedSync.mjs', () => ({
  runDelegatedMixedUnderLease: mocks.mixed,
}))
vi.mock('../../app/src/GitHubSyncHandler.mjs', () => ({ default: {} }))
vi.mock('../../app/src/TokenManager.mjs', () => ({ default: {} }))
vi.mock('../../../../app/src/Features/Project/ProjectGetter.mjs', () => ({
  default: {
    promises: { getProject: async () => ({ owner_ref: recovery.ownerId }) },
  },
}))
vi.mock('../../app/src/GitHubProjectDelegation.mjs', () => ({
  default: {
    runAuthorized: mocks.authorized,
    runAuthorizedMutation: mocks.mutation,
    runAuthorizedOwnerRecovery: mocks.ownerRecovery,
  },
}))
vi.mock('../../app/src/GitHubAppSnapshotReader.mjs', async importOriginal => ({
  ...(await importOriginal()),
  createGitHubAppSnapshotReader: mocks.reader,
  createGitHubAppBranchReader: () => mocks.head,
}))
vi.mock('../../app/src/HistoryManager.mjs', () => ({
  default: {
    getProjectSnapshot: mocks.snapshot,
    getCheckpointSnapshot: mocks.checkpointSnapshot,
    latestVersion: mocks.latest,
  },
}))
vi.mock('../../app/src/SyncStateManager.mjs', () => ({
  default: {
    getProjectState: mocks.state,
    getRefUpdateLedger: mocks.outgoing,
    claimDelegatedPull: mocks.claim,
    matchesDelegatedPullState: mocks.matches,
    verifyDelegatedPull: mocks.verify,
    finishDelegatedPull: mocks.finish,
  },
}))
vi.mock('../../app/models/githubSyncProjectStates.mjs', () => ({
  GitHubSyncProjectStates: { updateOne: mocks.updateOne },
  GitHubSyncExportClaims: {},
  GitHubSyncRefUpdateLedgers: {},
}))
vi.mock('../../../../app/src/infrastructure/Mongoose.mjs', async () => ({
  default: (await import('mongoose')).default,
}))
vi.mock(
  '../../../../app/src/Features/DocumentUpdater/DocumentUpdaterHandler.mjs',
  () => ({
    default: { promises: { flushProjectToMongo: mocks.flush } },
  })
)
vi.mock(
  '../../../../app/src/Features/ThirdPartyDataStore/UpdateMerger.mjs',
  () => ({
    default: {
      promises: { _mergeUpdate: mocks.apply, writeUpdateToDisk: mocks.stage },
    },
  })
)
vi.mock('../../../../app/src/Features/Uploads/FileTypeManager.mjs', () => ({
  default: { promises: { getType: mocks.fileType } },
}))

const authority = {
  projectId: 'a'.repeat(24),
  editorId: 'b'.repeat(24),
  linkId: 'c'.repeat(24),
  expectedRevision: '0ea8cd7e-3ede-45c7-907a-87fa598d07d5',
}
const scope = {
  repoId: 42,
  repoFullName: 'lab/source',
  defaultBranchName: 'main',
  installationId: 43,
  revision: authority.expectedRevision,
}
const baseline = {
  _id: new Types.ObjectId(authority.linkId),
  repoId: scope.repoId,
  repoFullName: scope.repoFullName,
  defaultBranchName: scope.defaultBranchName,
  delegationRevision: scope.revision,
  mergeStatus: 'clean',
  lastSyncCommit: 'a'.repeat(40),
  lastSyncVersion: 4,
}
const remoteCommit = 'b'.repeat(40)
const oldBytes = 'Original'
const newBytes = 'Remote document'
const stableBytes = 'Unchanged'
function blobHash(/** @type {string} */ content) {
  const bytes = Buffer.from(content)
  return createHash('sha1')
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest('hex')
}
function leaf(/** @type {string} */ path, /** @type {string} */ content) {
  return {
    path,
    mode: '100644',
    type: 'blob',
    sha: blobHash(content),
  }
}
function localSnapshot(/** @type {string} */ body) {
  return {
    'main.tex': { data: { hash: blobHash(body) } },
    'second.tex': { data: { hash: blobHash(stableBytes) } },
  }
}
const base = [leaf('main.tex', oldBytes), leaf('second.tex', stableBytes)]
const remote = [leaf('main.tex', newBytes), leaf('second.tex', stableBytes)]
const snapshot = {
  baseCommit: baseline.lastSyncCommit,
  remoteCommit,
  fastForward: true,
  base,
  remote,
}
const read = vi.fn()
const readBlob = vi.fn()
const reauthorize = vi.fn()
const assertHeldFor = vi.fn()
const recovery = {
  projectId: authority.projectId,
  ownerId: 'f'.repeat(24),
  expectedRevision: scope.revision,
}
const app = { verifyRepositoryInstallation: vi.fn(), mintToken: vi.fn() }
const dispatch = {
  mode: 'delegated',
  projectId: authority.projectId,
  editorId: authority.editorId,
  expectedRevision: authority.expectedRevision,
  message: 'Fixture update',
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.settings.githubSync.projectDelegationEnabled = true
  mocks.settings.githubSync.projectDelegationWritesEnabled = false
  mocks.settings.githubSync.projectDelegationMixedWritesEnabled = false
  mocks.settings.githubSync.projectDelegationStructuralPullEnabled = false
  mocks.authorized.mockImplementation((request, operation) => operation(scope))
  mocks.mutation.mockImplementation((request, operation) =>
    operation(scope, {
      reauthorize,
      binding: request,
      project: { assertHeldFor },
      owner: { assertHeldFor },
    })
  )
  reauthorize.mockResolvedValue(scope)
  assertHeldFor.mockImplementation(
    async budget => performance.now() + budget + 30_000
  )
  mocks.state.mockResolvedValue(baseline)
  mocks.outgoing.mockResolvedValue(null)
  mocks.snapshot
    .mockResolvedValueOnce(localSnapshot(oldBytes))
    .mockResolvedValue(localSnapshot(newBytes))
  mocks.latest.mockResolvedValueOnce(4).mockResolvedValue(5)
  const liveTargets = new Map([
    ['/main.tex', { docId: 'd'.repeat(24), version: 9 }],
    ['/second.tex', { docId: 'e'.repeat(24), version: 6 }],
  ])
  mocks.targets.mockImplementation(async () => structuredClone(liveTargets))
  mocks.matches.mockResolvedValue(true)
  mocks.claim.mockImplementation(async (_, __, pendingPull) => {
    mocks.state.mockResolvedValue({
      ...baseline,
      pendingPull: structuredClone(pendingPull),
    })
    return true
  })
  mocks.verify.mockImplementation(async (_, __, pendingPull, verified) => {
    mocks.state.mockResolvedValue({
      ...baseline,
      pendingPull: { ...pendingPull, verified },
    })
    return true
  })
  mocks.ownerRecovery.mockImplementation(async (_, operation) => {
    const link = await mocks.state()
    return operation(link, {
      reauthorize: mocks.state,
      project: { assertHeldFor },
      owner: { assertHeldFor },
    })
  })
  mocks.finish.mockResolvedValue(true)
  mocks.fileType.mockResolvedValue({ binary: false, encoding: 'utf-8' })
  mocks.stage.mockResolvedValue('/tmp/synthetic-pull-stage')
  mocks.apply.mockImplementation(async (_, __, path, ____, _____, target) => {
    await target.authorizeWrite(30_000)
    liveTargets.set(path, { docId: target.docId, version: target.version + 1 })
  })
  read.mockResolvedValue({
    snapshot,
    readBlob,
    readHead: () => mocks.head(scope),
  })
  mocks.head.mockResolvedValue(remoteCommit)
  mocks.reader.mockReturnValue(read)
  readBlob.mockResolvedValue(Buffer.from(newBytes))
})

it('keeps an ordinary existing editable pull on the legacy path with structural support enabled', async () => {
  mocks.settings.githubSync.projectDelegationStructuralPullEnabled = true
  expect(await applyDelegatedPull(authority, read)).toEqual({
    lastSyncCommit: remoteCommit,
    lastSyncVersion: 5,
  })
  expect(mocks.claim).toHaveBeenCalledTimes(1)
  expect(mocks.verify).toHaveBeenCalledTimes(1)
  expect(mocks.finish).toHaveBeenCalledTimes(1)
})

it('recovers only a checkpoint sealed by the real pull worker', async () => {
  mocks.finish.mockResolvedValueOnce(false)
  await assert.rejects(applyDelegatedPull(authority, read), /needs review/)
  const { pendingPull } = await mocks.state()
  expect(pendingPull.recovery.snapshotDigest).toMatch(/^[0-9a-f]{64}$/)
  expect(pendingPull.verified.version).toBe(5)
  mocks.settings.githubSync.projectDelegationWritesEnabled = true
  const { default: DelegatedSync } =
    await import('../../app/src/GitHubDelegatedSync.mjs')
  DelegatedSync.configureInstallationClient(app)
  const { default: Controller } =
    await import('../../app/src/GitHubSyncController.mjs')
  const response = { status: vi.fn().mockReturnThis(), json: vi.fn() }
  await Controller.recoverDelegation(
    {
      params: { project_id: recovery.projectId },
      session: { user: { _id: recovery.ownerId } },
      body: {
        direction: 'incoming',
        attemptId: pendingPull.attemptId,
        expectedRevision: recovery.expectedRevision,
      },
    },
    response,
    assert.fail
  )
  expect(response.json).toHaveBeenCalledExactlyOnceWith({
    outcome: 'settled',
    lastSyncCommit: remoteCommit,
    lastSyncVersion: 5,
  })
  expect(mocks.ownerRecovery).toHaveBeenCalledTimes(1)
  expect(mocks.apply).toHaveBeenCalledTimes(1)
  expect(read).toHaveBeenCalledTimes(1)
})

it('preserves a prepared-only pull when application stopped before complete verification', async () => {
  mocks.apply.mockRejectedValueOnce(new Error('synthetic interrupted write'))
  await assert.rejects(applyDelegatedPull(authority, read), /needs review/)
  const { pendingPull } = await mocks.state()
  expect(
    await recoverDelegatedPull(
      {
        ...recovery,
        attemptId: pendingPull.attemptId,
      },
      mocks.head
    )
  ).toMatchObject({
    outcome: 'unresolved',
    reason: 'verification-missing',
  })
  expect(mocks.verify).not.toHaveBeenCalled()
  expect(mocks.finish).not.toHaveBeenCalled()
  expect(mocks.apply).toHaveBeenCalledTimes(1)
})

it.each(['content', 'document-version', 'history-version'])(
  'preserves a sealed pull whose live %s changed',
  async difference => {
    mocks.finish.mockResolvedValueOnce(false)
    await assert.rejects(applyDelegatedPull(authority, read), /needs review/)
    const { pendingPull } = await mocks.state()
    if (difference === 'content')
      mocks.snapshot.mockResolvedValue(localSnapshot(oldBytes))
    if (difference === 'document-version') {
      mocks.targets.mockResolvedValue(
        new Map([['/main.tex', { docId: 'd'.repeat(24), version: 800 }]])
      )
    }
    if (difference === 'history-version') mocks.latest.mockResolvedValue(800)
    expect(
      await recoverDelegatedPull(
        {
          ...recovery,
          attemptId: pendingPull.attemptId,
        },
        mocks.head
      )
    ).toMatchObject({
      outcome: 'unresolved',
    })
    expect(mocks.finish).toHaveBeenCalledTimes(1)
    expect(mocks.apply).toHaveBeenCalledTimes(1)
  }
)

it('dispatches the verified remote-only case through one held scope and the real pull worker', async () => {
  const { createGitHubAppSnapshotReader } =
    /** @type {typeof import('../../app/src/GitHubAppSnapshotReader.mjs')} */ (
      await vi.importActual('../../app/src/GitHubAppSnapshotReader.mjs')
    )
  mocks.reader.mockImplementationOnce(createGitHubAppSnapshotReader)
  app.verifyRepositoryInstallation.mockResolvedValue(scope)
  app.mintToken.mockResolvedValue({
    repositoryId: scope.repoId,
    contents: 'read',
    expiresAt: Date.now() + 60_000,
    getAccessToken: () => 'synthetic-app-read',
  })
  const baseTree = 'c'.repeat(40)
  const remoteTree = 'd'.repeat(40)
  const existingCommit = baseline.lastSyncCommit
  const origin = 'https://api.github.com/repos/lab/source/'
  /** @type {Map<string, unknown>} */
  const payloads = new Map([
    ['branches/main', { name: 'main', commit: { sha: remoteCommit } }],
    [
      `compare/${existingCommit}...${remoteCommit}?per_page=1`,
      {
        status: 'ahead',
        ahead_by: 1,
        behind_by: 0,
        base_commit: { sha: existingCommit },
        merge_base_commit: { sha: existingCommit },
      },
    ],
    [
      'git/commits/' + existingCommit,
      { sha: existingCommit, tree: { sha: baseTree } },
    ],
    [
      'git/commits/' + remoteCommit,
      { sha: remoteCommit, tree: { sha: remoteTree } },
    ],
    [
      `git/trees/${baseTree}?recursive=1`,
      { sha: baseTree, truncated: false, tree: base },
    ],
    [
      `git/trees/${remoteTree}?recursive=1`,
      {
        sha: remoteTree,
        truncated: false,
        tree: [{ ...remote[0], size: Buffer.byteLength(newBytes) }, remote[1]],
      },
    ],
    [
      'git/blobs/' + remote[0].sha,
      {
        sha: remote[0].sha,
        size: Buffer.byteLength(newBytes),
        encoding: 'base64',
        content: Buffer.from(newBytes).toString('base64'),
      },
    ],
  ])
  mocks.provider.mockImplementation(async url => {
    assert(url.startsWith(origin))
    const json = payloads.get(url.slice(origin.length))
    assert(json)
    return { response: { status: 200 }, json }
  })
  mocks.latest
    .mockReset()
    .mockResolvedValueOnce(4)
    .mockResolvedValueOnce(4)
    .mockResolvedValue(5)
  mocks.settings.githubSync.projectDelegationWritesEnabled = true
  const { default: DelegatedSync } =
    await import('../../app/src/GitHubDelegatedSync.mjs')
  DelegatedSync.configureInstallationClient(app)
  const { default: Controller } =
    await import('../../app/src/GitHubSyncController.mjs')
  const response = { status: vi.fn().mockReturnThis(), json: vi.fn() }
  await Controller.gitMerge(
    {
      params: { project_id: dispatch.projectId },
      session: { user: { _id: dispatch.editorId } },
      body: {
        mode: 'delegated',
        revision: dispatch.expectedRevision,
        message: dispatch.message,
      },
    },
    response,
    assert.fail
  )
  expect(response.json).toHaveBeenCalledExactlyOnceWith({
    mergeStatus: 'clean',
    repoFullName: scope.repoFullName,
    unmergedBranchName: null,
  })
  expect(mocks.mutation).toHaveBeenCalledExactlyOnceWith(
    authority,
    expect.any(Function)
  )
  expect(mocks.authorized).not.toHaveBeenCalled()
  expect(mocks.provider).toHaveBeenCalledTimes(payloads.size + 2)
  expect(
    mocks.provider.mock.calls.filter(
      ([url]) => url === origin + 'branches/main'
    )
  ).toHaveLength(3)
  expect(read).not.toHaveBeenCalled()
  expect(mocks.personalMerge).not.toHaveBeenCalled()
  expect(mocks.claim).toHaveBeenCalledTimes(1)
  expect(mocks.apply).toHaveBeenCalledTimes(1)
  expect(mocks.finish).toHaveBeenCalledTimes(1)
})

it('leaves local and remote edits untouched when both sides advanced', async () => {
  mocks.latest.mockReset().mockResolvedValue(5)
  mocks.checkpointSnapshot
    .mockResolvedValueOnce(localSnapshot(oldBytes))
    .mockResolvedValueOnce(localSnapshot('different local edit'))
  mocks.settings.githubSync.projectDelegationWritesEnabled = true
  const { default: DelegatedSync } =
    await import('../../app/src/GitHubDelegatedSync.mjs')
  DelegatedSync.configureInstallationClient(app)
  const { default: Controller } =
    await import('../../app/src/GitHubSyncController.mjs')
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() }
  await Controller.gitMerge(
    {
      params: { project_id: dispatch.projectId },
      session: { user: { _id: dispatch.editorId } },
      body: {
        mode: 'delegated',
        revision: dispatch.expectedRevision,
        message: dispatch.message,
      },
    },
    res,
    assert.fail
  )
  expect(res.status).toHaveBeenCalledExactlyOnceWith(409)
  expect(res.json).toHaveBeenCalledExactlyOnceWith({
    code: 'mixed-changes',
    message: expect.stringContaining('Review both sides'),
  })
  expect(mocks.mixed).not.toHaveBeenCalled()
  expect(mocks.checkpointSnapshot.mock.calls).toEqual([
    [authority.projectId, baseline.lastSyncVersion],
    [authority.projectId, 5],
  ])
  expect(mocks.mutation).toHaveBeenCalledTimes(1)
  expect(mocks.claim).not.toHaveBeenCalled()
  expect(mocks.stage).not.toHaveBeenCalled()
  expect(mocks.apply).not.toHaveBeenCalled()
  expect(mocks.finish).not.toHaveBeenCalled()
  expect(readBlob).not.toHaveBeenCalled()
})

it('routes only the separate opted-in two-sided case to the mixed worker under the held leases', async () => {
  mocks.latest.mockReset().mockResolvedValue(5)
  mocks.checkpointSnapshot
    .mockResolvedValueOnce(localSnapshot(oldBytes))
    .mockResolvedValueOnce(localSnapshot('local changes'))
  mocks.settings.githubSync.projectDelegationMixedWritesEnabled = true
  const success = {
    mergeStatus: 'clean',
    repoFullName: scope.repoFullName,
    unmergedBranchName: null,
  }
  mocks.mixed.mockResolvedValue(success)
  expect(await runDelegatedCleanSync(app, dispatch)).toEqual(success)
  expect(mocks.mixed).toHaveBeenCalledExactlyOnceWith(
    app,
    scope,
    expect.objectContaining({ binding: authority }),
    expect.objectContaining({
      baseVersion: baseline.lastSyncVersion,
      currentVersion: 5,
    })
  )
  expect(mocks.claim).not.toHaveBeenCalled()
})

it('denies classified evidence when the editor loses authority during the checkpoint reads', async () => {
  mocks.latest.mockReset().mockResolvedValue(5)
  mocks.checkpointSnapshot
    .mockResolvedValueOnce(localSnapshot(oldBytes))
    .mockImplementationOnce(async () => {
      reauthorize.mockRejectedValueOnce(new Error('synthetic revoked editor'))
      return localSnapshot('different local edit')
    })
  await assert.rejects(runDelegatedCleanSync(app, dispatch), /revoked editor/)
  expect(mocks.claim).not.toHaveBeenCalled()
  expect(mocks.apply).not.toHaveBeenCalled()
})

it('requires the verified journal to settle before opening another sync', async () => {
  mocks.state.mockResolvedValue({
    ...baseline,
    pendingPull: { attemptId: 'fixture' },
  })
  await assert.rejects(runDelegatedCleanSync(app, dispatch), /needs review/)
  expect(read).not.toHaveBeenCalled()
  expect(mocks.flush).not.toHaveBeenCalled()
  expect(mocks.claim).not.toHaveBeenCalled()
})

it('waits for a personal sync holding the same repository and ref', async () => {
  mocks.outgoing.mockResolvedValue({
    personal: { projectId: 'f'.repeat(24), attemptId: 'fixture' },
  })
  await assert.rejects(
    runDelegatedCleanSync(app, dispatch),
    /ref requires settlement/
  )
  expect(read).not.toHaveBeenCalled()
  expect(mocks.flush).not.toHaveBeenCalled()
  expect(mocks.claim).not.toHaveBeenCalled()
})

it('refuses to use delegated access for a manual conflict claim', async () => {
  await assert.rejects(
    runDelegatedCleanSync(app, { ...dispatch, claimConflictIsResolved: true }),
    /manual conflict/i
  )
  expect(mocks.mutation).not.toHaveBeenCalled()
  expect(read).not.toHaveBeenCalled()
})

it('returns clean on an exact local and remote checkpoint without journaling or writing', async () => {
  read.mockResolvedValue({
    snapshot: {
      ...snapshot,
      remoteCommit: baseline.lastSyncCommit,
      remote: base,
    },
    readBlob,
    readHead: () => mocks.head(scope),
  })
  expect(await runDelegatedCleanSync(app, dispatch)).toEqual({
    mergeStatus: 'clean',
    repoFullName: scope.repoFullName,
    unmergedBranchName: null,
  })
  expect(mocks.mutation).toHaveBeenCalledTimes(1)
  expect(mocks.claim).not.toHaveBeenCalled()
  expect(mocks.apply).not.toHaveBeenCalled()
})

it('applies only the verified editable document after journaling, then checkpoints exact state', async () => {
  expect(await applyDelegatedPull(authority, read)).toEqual({
    lastSyncCommit: remoteCommit,
    lastSyncVersion: 5,
  })
  const pull = mocks.claim.mock.calls[0][2]
  expect(pull).toMatchObject({ editorId: authority.editorId, remoteCommit })
  expect(mocks.claim.mock.invocationCallOrder[0]).toBeLessThan(
    mocks.apply.mock.invocationCallOrder[0]
  )
  expect(mocks.apply).toHaveBeenCalledExactlyOnceWith(
    authority.editorId,
    authority.projectId,
    '/main.tex',
    '/tmp/synthetic-pull-stage',
    'github',
    { docId: 'd'.repeat(24), version: 9, authorizeWrite: expect.any(Function) }
  )
  expect(mocks.matches).toHaveBeenCalledWith(
    authority.projectId,
    baseline,
    pull
  )
  expect(assertHeldFor).toHaveBeenCalledWith(30_250)
  expect(mocks.finish).toHaveBeenCalledExactlyOnceWith(
    authority.projectId,
    baseline,
    pull,
    5
  )
  expect(mocks.remove).toHaveBeenCalledExactlyOnceWith(
    '/tmp/synthetic-pull-stage'
  )
})

it('does not change anything when a later planned update would require a binary conversion', async () => {
  read.mockResolvedValue({
    snapshot: {
      ...snapshot,
      remote: [leaf('main.tex', newBytes), leaf('second.tex', newBytes)],
    },
    readBlob,
    readHead: () => mocks.head(scope),
  })
  mocks.fileType
    .mockResolvedValueOnce({ binary: false, encoding: 'utf-8' })
    .mockResolvedValueOnce({ binary: true, encoding: null })
  await assert.rejects(
    applyDelegatedPull(authority, read),
    /existing editable documents/
  )
  expect(mocks.claim).not.toHaveBeenCalled()
  expect(mocks.apply).not.toHaveBeenCalled()
  expect(mocks.flush).not.toHaveBeenCalled()
})

it('retains pending after a role revocation between documents and refuses to apply again', async () => {
  read.mockResolvedValue({
    snapshot: {
      ...snapshot,
      remote: [leaf('main.tex', newBytes), leaf('second.tex', newBytes)],
    },
    readBlob,
    readHead: () => mocks.head(scope),
  })
  const actualWrites = vi.fn()
  mocks.apply.mockImplementation(async (_, __, ___, ____, _____, target) => {
    await target.authorizeWrite(30_000)
    actualWrites()
    reauthorize.mockRejectedValueOnce(new Error('synthetic permission revoked'))
  })
  await assert.rejects(applyDelegatedPull(authority, read), /needs review/)
  expect(actualWrites).toHaveBeenCalledTimes(1)
  expect(mocks.finish).not.toHaveBeenCalled()
  await assert.rejects(applyDelegatedPull(authority, read), /needs review/)
  expect(read).toHaveBeenCalledTimes(1)
  expect(mocks.claim).toHaveBeenCalledTimes(1)
})

it('fails before staging on unsupported repository changes or an unresolved outgoing update', async () => {
  read.mockResolvedValueOnce({
    snapshot: { ...snapshot, remote: [remote[0]] },
    readBlob,
    readHead: () => mocks.head(scope),
  })
  await assert.rejects(
    applyDelegatedPull(authority, read),
    /existing editable documents/
  )
  mocks.outgoing.mockResolvedValueOnce({ pending: {} })
  await assert.rejects(applyDelegatedPull(authority, read), /needs review/)
  expect(readBlob).not.toHaveBeenCalled()
  expect(mocks.stage).not.toHaveBeenCalled()
  expect(mocks.claim).not.toHaveBeenCalled()

  mocks.latest.mockReset().mockResolvedValue(5)
  await assert.rejects(
    applyDelegatedPull(authority, read),
    /existing editable documents/
  )
  expect(mocks.claim).not.toHaveBeenCalled()
  expect(mocks.apply).not.toHaveBeenCalled()
})

it('finalizes only the matching pull and original binding in the atomic checkpoint store', async () => {
  const pull = {
    attemptId: randomUUID(),
    editorId: authority.editorId,
    remoteCommit,
    startedAt: new Date(),
    recovery: {
      linkId: authority.linkId,
      repoId: scope.repoId,
      repoFullName: scope.repoFullName,
      defaultBranchName: scope.defaultBranchName,
      baseCommit: baseline.lastSyncCommit,
      baseVersion: baseline.lastSyncVersion,
      snapshotDigest: '1'.repeat(64),
      documents: [{ path: 'main.tex', docId: 'd'.repeat(24) }],
    },
  }
  const verified = { version: 5, documentVersionsDigest: '2'.repeat(64) }
  /** @type {typeof import('../../app/src/SyncStateManager.mjs')} */
  const { default: store } = await vi.importActual(
    '../../app/src/SyncStateManager.mjs'
  )
  mocks.updateOne.mockResolvedValue({ modifiedCount: 1, acknowledged: true })
  assert.equal(
    await store.claimDelegatedPull(authority.projectId, baseline, pull),
    true
  )
  assert.equal(
    await store.finishDelegatedPull(authority.projectId, baseline, pull, 5),
    false
  )
  assert.equal(
    await store.verifyDelegatedPull(
      authority.projectId,
      baseline,
      pull,
      verified
    ),
    true
  )
  assert.equal(
    await store.finishDelegatedPull(
      authority.projectId,
      baseline,
      { ...pull, verified },
      5
    ),
    true
  )
  const [claimFilter, claim] = mocks.updateOne.mock.calls[0]
  expect(claimFilter.pendingPull).toEqual({ $exists: false })
  expect(claim).toEqual({ $set: { pendingPull: pull } })
  expect(mocks.updateOne.mock.calls[1][0]['pendingPull.verified']).toEqual({
    $exists: false,
  })
  expect(mocks.updateOne.mock.calls[1][1]).toEqual({
    $set: { 'pendingPull.verified': verified },
  })
  const [filter, update] = mocks.updateOne.mock.calls[2]
  expect(filter).toMatchObject({
    ...baseline,
    projectId: authority.projectId,
    'pendingPull.attemptId': pull.attemptId,
    'pendingPull.editorId': pull.editorId,
    'pendingPull.remoteCommit': remoteCommit,
    'pendingPull.startedAt': pull.startedAt,
    'pendingPull.recovery': pull.recovery,
    'pendingPull.verified': verified,
  })
  expect(update).toEqual({
    $set: { lastSyncCommit: remoteCommit, lastSyncVersion: 5 },
    $unset: { pendingPull: '' },
  })

  const { GitHubSyncProjectStates } =
    /** @type {typeof import('../../app/models/githubSyncProjectStates.mjs')} */ (
      await vi.importActual('../../app/models/githubSyncProjectStates.mjs')
    )
  const saved = new GitHubSyncProjectStates({
    ...baseline,
    projectId: authority.projectId,
    pendingPull: { ...pull, verified },
  }).toObject().pendingPull
  assert(saved)
  const castFilter = GitHubSyncProjectStates.findOne(filter).cast()
  assert.equal(
    JSON.stringify(castFilter['pendingPull.recovery']),
    JSON.stringify(saved.recovery)
  )
  assert.equal(
    JSON.stringify(castFilter['pendingPull.verified']),
    JSON.stringify(saved.verified)
  )
})

it.each(['moved', 'removed'])(
  'refuses a %s branch before any delegated local write or pending claim',
  async problem => {
    if (problem === 'removed')
      mocks.head.mockRejectedValueOnce(new Error('synthetic missing ref'))
    else mocks.head.mockResolvedValueOnce('0'.repeat(40))
    await assert.rejects(
      applyDelegatedPull(authority, read),
      /branch could not be verified/
    )
    expect(mocks.claim).not.toHaveBeenCalled()
    expect(mocks.apply).not.toHaveBeenCalled()
    expect(mocks.finish).not.toHaveBeenCalled()
  }
)

it('keeps the locally verified pull pending if the branch moves before the clean checkpoint', async () => {
  mocks.head
    .mockResolvedValueOnce(remoteCommit)
    .mockResolvedValueOnce('0'.repeat(40))
  await assert.rejects(applyDelegatedPull(authority, read), /needs review/)
  expect(mocks.apply).toHaveBeenCalledOnce()
  expect(mocks.verify).toHaveBeenCalledOnce()
  expect(mocks.finish).not.toHaveBeenCalled()
  expect((await mocks.state()).pendingPull.recovery.installationId).toBe(
    scope.installationId
  )
})

it.each(['old', 'removed', 'matching'])(
  'rechecks the approved %s ref in owner recovery of a sealed pull',
  async result => {
    mocks.finish.mockResolvedValueOnce(false)
    await assert.rejects(applyDelegatedPull(authority, read), /needs review/)
    const { pendingPull } = await mocks.state()
    mocks.head.mockClear()
    if (result === 'old')
      mocks.head.mockResolvedValueOnce(baseline.lastSyncCommit)
    if (result === 'removed')
      mocks.head.mockRejectedValueOnce(new Error('synthetic missing ref'))
    const recovered = await recoverDelegatedPull(
      { ...recovery, attemptId: pendingPull.attemptId },
      mocks.head
    )
    expect(mocks.head).toHaveBeenCalledExactlyOnceWith(scope)
    expect(recovered).toMatchObject({
      outcome: result === 'matching' ? 'settled' : 'unresolved',
    })
    expect(mocks.finish).toHaveBeenCalledTimes(result === 'matching' ? 2 : 1)
    expect(mocks.apply).toHaveBeenCalledOnce()
  }
)

it.each(['missing', 'unchanged', 'different'])(
  'requires an approved installation for a legacy sealed pull with %s grant evidence',
  async binding => {
    mocks.finish.mockResolvedValueOnce(false)
    await assert.rejects(applyDelegatedPull(authority, read), /needs review/)
    const { pendingPull } = await mocks.state()
    delete pendingPull.recovery.installationId
    const link = { ...baseline, pendingPull }
    mocks.state.mockResolvedValue(
      binding === 'missing'
        ? link
        : {
            ...link,
            delegation: {
              ...scope,
              repoId: binding === 'different' ? scope.repoId + 1 : scope.repoId,
            },
          }
    )
    mocks.head.mockClear()
    const result = await recoverDelegatedPull(
      { ...recovery, attemptId: pendingPull.attemptId },
      mocks.head
    )
    expect(result.outcome).toBe(
      binding === 'unchanged' ? 'settled' : 'unresolved'
    )
    expect(mocks.head).toHaveBeenCalledTimes(binding === 'unchanged' ? 1 : 0)
    expect(mocks.apply).toHaveBeenCalledOnce()
  }
)

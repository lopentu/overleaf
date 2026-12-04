// @ts-check
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { beforeEach, expect, it, vi } from 'vitest'
import { gitTreeSha } from '../../app/src/GitHubAppSnapshotReader.mjs'
import { applyDelegatedPull } from '../../app/src/GitHubDelegatedPull.mjs'
import { recoverDelegatedPull } from '../../app/src/GitHubDelegatedPullRecovery.mjs'
import { v5 as uuidv5 } from 'uuid'

const m = vi.hoisted(() => ({
  settings: {
    documentupdater: {
      enableRetirementQueue: true,
      enableRetirementWriterSeal: true,
    },
    githubSync: {
      projectDelegationEnabled: true,
      projectDelegationStructuralPullEnabled: false,
    },
  },
  state: vi.fn(),
  ref: vi.fn(),
  authorized: vi.fn(),
  mutation: vi.fn(),
  ownerRecovery: vi.fn(),
  claim: vi.fn(),
  advance: vi.fn(),
  matches: vi.fn(),
  matchesPrepared: vi.fn(),
  finish: vi.fn(),
  recoveryAdvance: vi.fn(),
  recoveryMatches: vi.fn(),
  recoveryFinish: vi.fn(),
  recoveryAbort: vi.fn(),
  latest: vi.fn(),
  checkpoint: vi.fn(),
  entities: vi.fn(),
  targets: vi.fn(),
  flush: vi.fn(),
  stage: vi.fn(),
  classify: vi.fn(),
  apply: vi.fn(),
  delete: vi.fn(),
  move: vi.fn(),
  retirement: vi.fn(),
  remove: vi.fn(),
}))

vi.mock('@overleaf/settings', () => ({ default: m.settings }))
vi.mock('node:fs/promises', () => ({ default: { unlink: m.remove } }))
vi.mock('../../app/src/SyncStateManager.mjs', () => ({
  default: {
    getProjectState: m.state,
    getRefUpdateLedger: m.ref,
    matchesDelegatedPullState: m.matchesPrepared,
    claimStructuralPull: m.claim,
    advanceStructuralPull: m.advance,
    matchesStructuralPullState: m.matches,
    finishStructuralPull: m.finish,
    advanceStructuralPullRecovery: m.recoveryAdvance,
    matchesStructuralPullRecoveryState: m.recoveryMatches,
    finishStructuralPullRecovery: m.recoveryFinish,
    abortPreparedStructuralPull: m.recoveryAbort,
  },
}))
vi.mock('../../app/src/GitHubProjectDelegation.mjs', () => ({
  default: {
    runAuthorized: m.authorized,
    runAuthorizedMutation: m.mutation,
    runAuthorizedOwnerRecovery: m.ownerRecovery,
  },
}))
vi.mock('../../app/src/HistoryManager.mjs', () => ({
  default: {
    getCheckpointSnapshot: m.checkpoint,
    getProjectSnapshot: m.checkpoint,
    latestVersion: m.latest,
  },
}))
vi.mock('../../app/src/GitMerge.mjs', () => ({
  captureImportTargets: m.targets,
  validateFileName: () => null,
  getEntryHash: (/** @type {{data?:{hash?:string,content?:string}}} */ entry) =>
    entry?.data?.hash ??
    (entry?.data?.content === undefined ? null : hash(entry.data.content)),
}))
vi.mock(
  '../../../../app/src/Features/Project/ProjectEntityHandler.mjs',
  () => ({
    default: {
      promises: { getAllEntities: m.entities },
    },
  })
)
vi.mock(
  '../../../../app/src/Features/DocumentUpdater/DocumentUpdaterHandler.mjs',
  () => ({
    default: {
      promises: { flushProjectToMongo: m.flush },
    },
  })
)
vi.mock(
  '../../../../app/src/Features/ThirdPartyDataStore/UpdateMerger.mjs',
  () => ({
    default: {
      promises: {
        writeUpdateToDisk: m.stage,
        _mergeUpdate: m.apply,
        deleteUpdate: m.delete,
        moveUpdate: m.move,
      },
    },
  })
)
vi.mock(
  '../../../../app/src/Features/Project/ProjectDocumentRetirement.mjs',
  () => ({ readDocumentRetirement: m.retirement })
)
vi.mock('../../../../app/src/Features/Uploads/FileTypeManager.mjs', () => ({
  default: {
    promises: { getType: m.classify },
  },
}))

const projectId = 'a'.repeat(24),
  editorId = 'b'.repeat(24),
  linkId = 'c'.repeat(24)
const ownerId = 'd'.repeat(24),
  rootId = 'e'.repeat(24),
  folderId = 'f'.repeat(24)
const stableDocId = '1'.repeat(24),
  candidateId = '2'.repeat(24),
  removedId = '3'.repeat(24)
const revision = '0ea8cd7e-3ede-45c7-907a-87fa598d07d5',
  generation = 'e74a66e1-ba2f-4f1b-b786-3d310d2c88d8'
const baseCommit = 'a'.repeat(40),
  remoteCommit = 'b'.repeat(40),
  baseVersion = 5
const scope = {
  repoId: 42,
  repoFullName: 'owner/repo',
  defaultBranchName: 'main',
  installationId: 43,
  revision,
}
const authority = { projectId, editorId, linkId, expectedRevision: revision }
const baseline = {
  _id: linkId,
  repoId: scope.repoId,
  repoFullName: scope.repoFullName,
  defaultBranchName: scope.defaultBranchName,
  delegationRevision: revision,
  mergeStatus: 'clean',
  lastSyncCommit: baseCommit,
  lastSyncVersion: baseVersion,
  delegation: {
    ...scope,
    ownerId,
    connectionGeneration: generation,
    ownershipRevision: null,
  },
}
const ownerRequest = { projectId, ownerId, expectedRevision: revision }
const stable = 'unchanged'
const binary = Buffer.from([0, 1, 2, 255])
/** @param {string|Buffer} contents */
function hash(contents) {
  const bytes = Buffer.from(contents)
  return createHash('sha1')
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest('hex')
}
/** @typedef {import('../../app/src/GitHubAppSnapshotReader.mjs').SnapshotTreeEntry} Entry */
/** @param {string} path @param {string|Buffer} contents @returns {Entry} */
function leaf(path, contents) {
  return { path, type: 'blob', mode: '100644', sha: hash(contents) }
}
/** @param {Entry[]} leaves */
function tree(leaves) {
  const entries = [...leaves]
  if (leaves.some(entry => entry.path.startsWith('figures/'))) {
    const sha = gitTreeSha(
      leaves
        .filter(entry => entry.path.startsWith('figures/'))
        .map(entry => ({ ...entry, path: entry.path.slice(8) })),
      false
    )
    if (!sha) throw new Error('fixture tree')
    entries.push({ path: 'figures', type: 'tree', mode: '040000', sha })
  }
  return entries
}
/** @typedef {{path:string,doc:{_id:string}}} LiveDoc */
/** @typedef {{path:string,file:{_id:string,rev:number,hash:string,linkedFileData?:unknown}}} LiveFile */
/** @typedef {{path:string,folder:{_id:string}}} LiveFolder */
/** @typedef {{docs:LiveDoc[],files:LiveFile[],folders:LiveFolder[]}} Entities */
/** @typedef {import('../../app/src/GitHubStructuralPullEvidence.mjs').StructuralPullJournal} Journal */
/** @typedef {{attemptId:string,editorId:string,remoteCommit:string,startedAt:Date,structural:Journal}} Pending */
/** @type {Pending|undefined} */
let pending
/** @type {Entities} */
let live
/** @type {Record<string,{data:{hash:string}}>} */
let history
let version = baseVersion
const head = vi.fn(),
  read = vi.fn(),
  readBlob = vi.fn(),
  reauthorize = vi.fn(),
  held = vi.fn()

/** @param {string} path @param {string|Buffer} contents @param {'add'|'delete'} operation */
function fixture(path, contents, operation) {
  const first = leaf('main.tex', stable)
  const second = leaf(path, contents)
  const base = tree(operation === 'add' ? [first] : [first, second])
  const remote = tree(operation === 'add' ? [first, second] : [first])
  const snapshot = { baseCommit, remoteCommit, fastForward: true, base, remote }
  const treeHeads = {
    base: gitTreeSha(base, true),
    remote: gitTreeSha(remote, true),
  }
  read.mockResolvedValue({ snapshot, treeHeads, readBlob, readHead: head })
  readBlob.mockResolvedValue(Buffer.from(contents))
  if (operation === 'delete') {
    live.files.push({
      path: '/' + path,
      file: { _id: removedId, rev: 4, hash: second.sha },
    })
    history[path] = { data: { hash: second.sha } }
  }
  return {
    path,
    contents,
    sha: second.sha,
    parentId: path.startsWith('figures/') ? folderId : rootId,
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  m.settings.githubSync.projectDelegationStructuralPullEnabled = true
  pending = undefined
  version = baseVersion
  live = {
    docs: [{ path: '/main.tex', doc: { _id: stableDocId } }],
    files: [],
    folders: [
      { path: '/', folder: { _id: rootId } },
      { path: '/figures', folder: { _id: folderId } },
    ],
  }
  history = { 'main.tex': { data: { hash: hash(stable) } } }
  m.state.mockImplementation(async () => ({
    ...baseline,
    ...(pending ? { pendingPull: structuredClone(pending) } : {}),
  }))
  m.ref.mockResolvedValue(null)
  m.authorized.mockImplementation(async (_, fn) => fn(scope))
  m.mutation.mockImplementation(async (request, fn) =>
    fn(scope, {
      binding: request,
      reauthorize,
      project: { assertHeldFor: held },
      owner: { assertHeldFor: held },
    })
  )
  m.ownerRecovery.mockImplementation(async (_, fn) =>
    fn(await m.state(), {
      ownershipRevision: null,
      reauthorize: m.state,
      project: { assertHeldFor: held },
      owner: { assertHeldFor: held },
    })
  )
  reauthorize.mockResolvedValue(scope)
  held.mockImplementation(async budget => performance.now() + budget + 30_000)
  m.matchesPrepared.mockResolvedValue(true)
  m.matches.mockResolvedValue(true)
  m.recoveryMatches.mockResolvedValue(true)
  m.latest.mockImplementation(async () => version)
  m.checkpoint.mockImplementation(async () => structuredClone(history))
  m.entities.mockImplementation(async () => structuredClone(live))
  m.targets.mockImplementation(
    async (_project, paths) =>
      new Map(
        paths.flatMap((/** @type {string} */ path) => {
          const doc = live.docs.find(row => row.path === '/' + path)
          const file = live.files.find(row => row.path === '/' + path)
          if (doc)
            return [
              [
                '/' + path,
                {
                  docId: doc.doc._id,
                  version: 12,
                  contentHash: history[path]?.data.hash,
                },
              ],
            ]
          if (file)
            return [['/' + path, { fileId: file.file._id, rev: file.file.rev }]]
          return []
        })
      )
  )
  m.classify.mockResolvedValue({ binary: true, encoding: null })
  m.stage.mockResolvedValue('/tmp/synthetic-structural-stage')
  m.remove.mockResolvedValue(undefined)
  m.claim.mockImplementation(async (_, __, journal, startedAt) => {
    pending = {
      attemptId: journal.intent.attemptId,
      editorId,
      remoteCommit,
      startedAt,
      structural: structuredClone(journal),
    }
    return true
  })
  const advance = async (
    /** @type {unknown} */ _,
    /** @type {unknown} */ __,
    /** @type {Journal} */ current,
    /** @type {Journal} */ next
  ) => {
    expect(pending?.structural).toEqual(current)
    if (!pending) return false
    pending.structural = structuredClone(next)
    return true
  }
  m.advance.mockImplementation(advance)
  m.recoveryAdvance.mockImplementation(advance)
  m.finish.mockImplementation(async () => {
    pending = undefined
    return true
  })
  m.recoveryFinish.mockImplementation(async () => {
    pending = undefined
    return true
  })
  m.recoveryAbort.mockImplementation(async () => {
    pending = undefined
    return true
  })
  head.mockResolvedValue(remoteCommit)
})

/** @param {ReturnType<typeof fixture>} spec @param {'file'|'doc'} entityType @param {boolean} [lostReply] */
function addEffect(spec, entityType, lostReply = false) {
  m.classify.mockResolvedValue({
    binary: entityType === 'file',
    encoding: entityType === 'file' ? null : 'utf-8',
  })
  m.apply.mockImplementation(async (_, __, path, ____, _____, guard) => {
    expect(guard).toMatchObject({ vacant: true, path, folderId: spec.parentId })
    await guard.authorizeStructureWrite(10_000, {
      action: 'add',
      path,
      entityType,
      entityId: candidateId,
      parentFolderId: spec.parentId,
      contentHash: spec.sha,
    })
    expect(pending?.structural.dispatches[0].candidate.entityId).toBe(
      candidateId
    )
    if (entityType === 'file')
      live.files.push({
        path,
        file: { _id: candidateId, rev: 2, hash: spec.sha },
      })
    else live.docs.push({ path, doc: { _id: candidateId } })
    history[spec.path] = { data: { hash: spec.sha } }
    version = 8
    if (lostReply) throw new Error('synthetic lost reply')
    return {
      projectId,
      entityType,
      entityId: candidateId,
      rev: 2,
      folderId: spec.parentId,
      contentHash: spec.sha,
    }
  })
}
/** @param {ReturnType<typeof fixture>} spec @param {boolean} [lostReply] */
function deleteEffect(spec, lostReply = false) {
  m.delete.mockImplementation(async (_, __, path, ____, guard) => {
    expect(guard).toMatchObject({
      path,
      fileId: removedId,
      rev: 4,
      contentHash: spec.sha,
    })
    await guard.authorizeStructureWrite(10_000, {
      action: 'delete-file',
      path,
      entityType: 'file',
      entityId: removedId,
      rev: 4,
      parentFolderId: spec.parentId,
      contentHash: spec.sha,
    })
    expect(pending?.structural.dispatches[0].candidate.entityId).toBe(removedId)
    live.files = live.files.filter(row => row.file._id !== removedId)
    delete history[spec.path]
    version = 9
    if (lostReply) throw new Error('synthetic lost reply')
    return removedId
  })
}

it.each(['file', 'doc'])(
  'applies guarded %s additions with real history version and exact dispatch before publication',
  async kind => {
    const spec = fixture(
      kind === 'file' ? 'figures/new.png' : 'new.tex',
      kind === 'file' ? binary : 'editable\n',
      'add'
    )
    addEffect(spec, kind === 'file' ? 'file' : 'doc')
    expect(await applyDelegatedPull(authority, read)).toEqual({
      lastSyncCommit: remoteCommit,
      lastSyncVersion: 8,
    })
    expect(m.apply).toHaveBeenCalledTimes(1)
    expect(m.advance).toHaveBeenCalledTimes(3)
    expect(m.finish).toHaveBeenCalledTimes(1)
    expect(m.remove).toHaveBeenCalledWith('/tmp/synthetic-structural-stage')
  }
)
it('deletes only an existing binary file through exact guarded identity', async () => {
  const spec = fixture('figures/old.png', binary, 'delete')
  deleteEffect(spec)
  expect(await applyDelegatedPull(authority, read)).toEqual({
    lastSyncCommit: remoteCommit,
    lastSyncVersion: 9,
  })
  expect(m.delete).toHaveBeenCalledTimes(1)
  expect(m.apply).not.toHaveBeenCalled()
  expect(m.stage).not.toHaveBeenCalled()
})
it('owner settles exact lost add reply without replay and refuses a same-content different entity', async () => {
  const spec = fixture('file.png', binary, 'add')
  addEffect(spec, 'file', true)
  await assert.rejects(applyDelegatedPull(authority, read), /needs review/)
  const attemptId = pending?.attemptId
  expect(attemptId).toBeTruthy()
  live.files[0].file._id = '4'.repeat(24)
  expect(
    await recoverDelegatedPull({ ...ownerRequest, attemptId }, head)
  ).toMatchObject({ outcome: 'unresolved' })
  expect(m.recoveryFinish).not.toHaveBeenCalled()
  live.files[0].file._id = candidateId
  const rotated = '353a7db6-9dda-4249-ba9e-4e72625ae1c1'
  m.state.mockImplementation(async () => ({
    ...baseline,
    delegationRevision: rotated,
    delegation: undefined,
    pendingPull: structuredClone(pending),
  }))
  expect(
    await recoverDelegatedPull(
      { ...ownerRequest, expectedRevision: rotated, attemptId },
      head
    )
  ).toEqual({
    outcome: 'settled',
    lastSyncCommit: remoteCommit,
    lastSyncVersion: 8,
  })
  expect(m.apply).toHaveBeenCalledTimes(1)
})
it('owner settles exact lost delete only when the old ID is absent globally', async () => {
  const spec = fixture('figures/old.png', binary, 'delete')
  deleteEffect(spec, true)
  await assert.rejects(applyDelegatedPull(authority, read), /needs review/)
  const attemptId = pending?.attemptId
  live.files.push({
    path: '/unrelated.png',
    file: { _id: removedId, hash: spec.sha, rev: 4 },
  })
  expect(
    await recoverDelegatedPull({ ...ownerRequest, attemptId }, head)
  ).toMatchObject({ outcome: 'unresolved' })
  live.files = []
  live.folders[1].folder._id = '4'.repeat(24)
  expect(
    await recoverDelegatedPull({ ...ownerRequest, attemptId }, head)
  ).toMatchObject({ outcome: 'unresolved' })
  live.folders[1].folder._id = folderId
  expect(
    await recoverDelegatedPull({ ...ownerRequest, attemptId }, head)
  ).toMatchObject({ outcome: 'settled', lastSyncVersion: 9 })
  expect(m.delete).toHaveBeenCalledTimes(1)
})
it('owner aborts only an unchanged never-dispatched claim', async () => {
  fixture('new.tex', 'text\n', 'add')
  m.classify.mockResolvedValue({ binary: false, encoding: 'utf-8' })
  m.apply.mockRejectedValue(new Error('before guarded dispatch'))
  await assert.rejects(applyDelegatedPull(authority, read), /needs review/)
  const attemptId = pending?.attemptId
  expect(pending?.structural.dispatches).toEqual([])
  expect(
    await recoverDelegatedPull({ ...ownerRequest, attemptId }, head)
  ).toMatchObject({
    outcome: 'settled',
    lastSyncCommit: baseCommit,
    lastSyncVersion: baseVersion,
  })
  expect(m.recoveryAbort).toHaveBeenCalledTimes(1)
  expect(m.recoveryFinish).not.toHaveBeenCalled()
})
it('refuses a missing existing parent, noncanonical text and gate-off without a claim', async () => {
  fixture('figures/new.tex', 'text\n', 'add')
  live.folders = live.folders.filter(row => row.path !== '/figures')
  await assert.rejects(applyDelegatedPull(authority, read))
  live.folders.push({ path: '/figures', folder: { _id: folderId } })
  fixture('figures/new.tex', 'text\r\n', 'add')
  m.classify.mockResolvedValue({ binary: false, encoding: 'utf-8' })
  await assert.rejects(applyDelegatedPull(authority, read))
  m.settings.githubSync.projectDelegationStructuralPullEnabled = false
  fixture('new.png', binary, 'add')
  await assert.rejects(applyDelegatedPull(authority, read))
  expect(m.claim).not.toHaveBeenCalled()
  expect(m.apply).not.toHaveBeenCalled()
})

it('refuses a stale or linked live binary before claiming deletion', async () => {
  const spec = fixture('old.png', binary, 'delete')
  live.files[0].file.hash = hash('different bytes')
  await assert.rejects(applyDelegatedPull(authority, read))
  live.files[0].file.hash = spec.sha
  live.files[0].file.linkedFileData = { synthetic: true }
  await assert.rejects(applyDelegatedPull(authority, read))
  expect(m.claim).not.toHaveBeenCalled()
  expect(m.delete).not.toHaveBeenCalled()
})
it('does not dispatch after the ref changes or grant is lost before the guard', async () => {
  const spec = fixture('new.png', binary, 'add')
  head.mockResolvedValueOnce(remoteCommit).mockResolvedValueOnce(baseCommit)
  await assert.rejects(applyDelegatedPull(authority, read), /needs review/)
  expect(m.apply).not.toHaveBeenCalled()
  expect(pending?.structural.dispatches).toEqual([])
  const firstAttempt = pending?.attemptId
  expect(
    await recoverDelegatedPull(
      { ...ownerRequest, attemptId: firstAttempt },
      head
    )
  ).toMatchObject({ outcome: 'settled', lastSyncCommit: baseCommit })
  head.mockResolvedValue(remoteCommit)
  m.apply.mockImplementation(async (_, __, path, ____, _____, guard) => {
    reauthorize.mockRejectedValue(new Error('synthetic revoked grant'))
    await guard.authorizeStructureWrite(10_000, {
      action: 'add',
      path,
      entityType: 'file',
      entityId: candidateId,
      parentFolderId: spec.parentId,
      contentHash: spec.sha,
    })
  })
  await assert.rejects(applyDelegatedPull(authority, read), /needs review/)
  expect(pending?.structural.dispatches).toEqual([])
  expect(m.advance).not.toHaveBeenCalled()
})

it('requires the actual staged canonical content hash before acknowledging add dispatch', async () => {
  const spec = fixture('new.png', binary, 'add')
  m.apply.mockImplementation(async (_, __, path, ____, _____, guard) => {
    await guard.authorizeStructureWrite(10_000, {
      action: 'add',
      path,
      entityType: 'file',
      entityId: candidateId,
      parentFolderId: spec.parentId,
      contentHash: hash('wrong staged bytes'),
    })
    throw new Error('should never reach publication')
  })
  await assert.rejects(applyDelegatedPull(authority, read), /needs review/)
  expect(pending?.structural.dispatches).toEqual([])
  expect(m.advance).not.toHaveBeenCalled()
  expect(live.files).toEqual([])
})

it('reflushes and proves complete baseline after provider staging before any claim', async () => {
  fixture('new.png', binary, 'add')
  m.stage.mockImplementation(async () => {
    history['main.tex'] = { data: { hash: hash('unrelated local change') } }
    version = baseVersion + 1
    return '/tmp/synthetic-structural-stage'
  })
  await assert.rejects(applyDelegatedPull(authority, read))
  expect(m.flush).toHaveBeenCalledTimes(2)
  expect(m.claim).not.toHaveBeenCalled()
  expect(m.apply).not.toHaveBeenCalled()
})

it('retires an exact editable document through one deterministic admitted and published ticket', async () => {
  const spec = fixture('figures/old.tex', 'retire me', 'delete')
  live.files = []
  live.docs.push({ path: '/figures/old.tex', doc: { _id: removedId } })
  const operationId = uuidv5(
    JSON.stringify([
      'overleaf/github/document-retirement/v1',
      projectId,
      scope.repoFullName,
      remoteCommit,
      '/figures/old.tex',
      removedId,
      12,
    ]),
    uuidv5.URL
  )
  m.delete.mockImplementation(async (_, __, path, ____, guard) => {
    expect(guard).toMatchObject({
      path,
      docId: removedId,
      version: 12,
      operationId,
    })
    for (const phase of ['admission', 'publication']) {
      await guard.authorizeStructureWrite(10000, {
        action: 'delete-doc',
        phase,
        path,
        entityType: 'doc',
        entityId: removedId,
        parentFolderId: spec.parentId,
        version: 12,
        operationId,
      })
      expect(pending?.structural.dispatches).toHaveLength(1)
      expect(pending?.structural.dispatches[0].ticketId).toBe(operationId)
    }
    live.docs = live.docs.filter(row => row.doc._id !== removedId)
    delete history[spec.path]
    version = 9
    m.retirement.mockResolvedValue({
      status: 'committed',
      retirement: {
        projectId,
        docId: removedId,
        operationId,
        version: 12,
        folderId: spec.parentId,
        path: '/figures/old.tex',
        userId: editorId,
        requiresDelegatedAuthority: true,
        completedAt: new Date(),
      },
    })
    throw new Error('synthetic lost retirement reply')
  })
  await assert.rejects(applyDelegatedPull(authority, read), /needs review/)
  const attemptId = pending?.attemptId
  m.retirement.mockResolvedValueOnce({ status: 'unknown' })
  expect(
    await recoverDelegatedPull({ ...ownerRequest, attemptId }, head)
  ).toMatchObject({ outcome: 'unresolved' })
  expect(
    await recoverDelegatedPull({ ...ownerRequest, attemptId }, head)
  ).toMatchObject({ outcome: 'settled', lastSyncVersion: 9 })
  expect(m.delete).toHaveBeenCalledTimes(1)
})

/** @param {string} from @param {string} to @param {'document'|'file'} kind */
function moveFixture(from, to, kind) {
  const contents = kind === 'document' ? 'move document' : binary
  const base = tree([leaf('main.tex', stable), leaf(from, contents)])
  const remote = tree([leaf('main.tex', stable), leaf(to, contents)])
  read.mockResolvedValue({
    snapshot: { baseCommit, remoteCommit, fastForward: true, base, remote },
    treeHeads: {
      base: gitTreeSha(base, true),
      remote: gitTreeSha(remote, true),
    },
    readBlob,
    readHead: head,
  })
  if (kind === 'document')
    live.docs.push({ path: '/' + from, doc: { _id: removedId } })
  else
    live.files.push({
      path: '/' + from,
      file: { _id: removedId, rev: 4, hash: hash(contents) },
    })
  history[from] = { data: { hash: hash(contents) } }
  return {
    from,
    to,
    sha: hash(contents),
    kind,
    sourceParent: from.startsWith('figures/') ? folderId : rootId,
    parent: to.startsWith('figures/') ? folderId : rootId,
  }
}

it.each([
  ['old.png', 'new.png', 'file'],
  ['old.tex', 'figures/new.tex', 'document'],
])(
  'preserves entity identity in guarded move %s → %s (%s)',
  async (from, to, kind) => {
    const spec = moveFixture(
      from,
      to,
      kind === 'document' ? 'document' : 'file'
    )
    const entityType = kind === 'document' ? 'doc' : 'file'
    m.move.mockImplementation(async (_, __, ____, guard) => {
      expect(guard).toMatchObject({
        sourcePath: '/' + from,
        path: '/' + to,
        entityId: removedId,
        entityType,
        sourceParentFolderId: spec.sourceParent,
        parentFolderId: spec.parent,
        versionOrRev: kind === 'document' ? 12 : 4,
        contentHash: spec.sha,
      })
      await guard.authorizeStructureWrite(10000, {
        action: 'move',
        sourcePath: guard.sourcePath,
        path: guard.path,
        entityType,
        entityId: removedId,
        sourceParentFolderId: spec.sourceParent,
        parentFolderId: spec.parent,
        versionOrRev: guard.versionOrRev,
        contentHash: spec.sha,
      })
      expect(pending?.structural.dispatches[0].candidate.entityId).toBe(
        removedId
      )
      if (kind === 'document') {
        const doc = live.docs.find(row => row.doc._id === removedId)
        if (!doc) throw new Error('fixture doc missing')
        doc.path = '/' + to
      } else live.files[0].path = '/' + to
      delete history[from]
      history[to] = { data: { hash: spec.sha } }
      version = 10
      if (kind === 'document') throw new Error('synthetic move reply lost')
    })
    if (kind === 'document') {
      await assert.rejects(applyDelegatedPull(authority, read), /needs review/)
      const attemptId = pending?.attemptId
      live.folders[0].folder._id = '4'.repeat(24)
      expect(
        await recoverDelegatedPull({ ...ownerRequest, attemptId }, head)
      ).toMatchObject({ outcome: 'unresolved' })
      live.folders[0].folder._id = rootId
      expect(
        await recoverDelegatedPull({ ...ownerRequest, attemptId }, head)
      ).toEqual({
        outcome: 'settled',
        lastSyncCommit: remoteCommit,
        lastSyncVersion: 10,
      })
    } else
      expect(await applyDelegatedPull(authority, read)).toEqual({
        lastSyncCommit: remoteCommit,
        lastSyncVersion: 10,
      })
    expect(m.move).toHaveBeenCalledTimes(1)
    expect(m.apply).not.toHaveBeenCalled()
    expect(m.delete).not.toHaveBeenCalled()
  }
)

it('refuses editable retirement publication before its exact durable admission', async () => {
  const spec = fixture('old.tex', 'retire me', 'delete')
  live.files = []
  live.docs.push({ path: '/old.tex', doc: { _id: removedId } })
  m.delete.mockImplementation(async (_, __, path, ____, guard) => {
    await guard.authorizeStructureWrite(10000, {
      action: 'delete-doc',
      phase: 'publication',
      path,
      entityType: 'doc',
      entityId: removedId,
      parentFolderId: spec.parentId,
      version: 12,
      operationId: guard.operationId,
    })
    throw new Error('should not reach unadmitted publication')
  })
  await assert.rejects(applyDelegatedPull(authority, read), /needs review/)
  expect(pending?.structural.dispatches).toEqual([])
  expect(m.advance).not.toHaveBeenCalled()
  expect(live.docs.some(doc => doc.doc._id === removedId)).toBe(true)
})

it('replaces an existing binary via actual new ID/old rev/hash and settles only exact lost reply', async () => {
  const path = 'figures/image.png',
    oldBytes = Buffer.from([0, 1, 2]),
    newBytes = Buffer.from([0, 255, 9])
  const oldSha = hash(oldBytes),
    newSha = hash(newBytes)
  const base = tree([leaf('main.tex', stable), leaf(path, oldBytes)])
  const remote = tree([leaf('main.tex', stable), leaf(path, newBytes)])
  read.mockResolvedValue({
    snapshot: { baseCommit, remoteCommit, fastForward: true, base, remote },
    treeHeads: {
      base: gitTreeSha(base, true),
      remote: gitTreeSha(remote, true),
    },
    readBlob,
    readHead: head,
  })
  readBlob.mockResolvedValue(newBytes)
  live.files.push({
    path: '/' + path,
    file: { _id: removedId, rev: 4, hash: oldSha },
  })
  history[path] = { data: { hash: oldSha } }
  m.apply.mockImplementation(async (_, __, absolute, ___, ____, guard) => {
    expect(guard).toMatchObject({
      replace: true,
      path: absolute,
      fileId: removedId,
      parentFolderId: folderId,
      rev: 4,
      oldContentHash: oldSha,
      newContentHash: newSha,
    })
    await guard.authorizeStructureWrite(10000, {
      action: 'replace-file',
      entityType: 'file',
      path: absolute,
      replacedId: removedId,
      entityId: candidateId,
      parentFolderId: folderId,
      rev: 4,
      oldContentHash: oldSha,
      newContentHash: newSha,
    })
    expect(pending?.structural.dispatches[0].candidate).toMatchObject({
      action: 'replace',
      entityId: candidateId,
      replacedId: removedId,
      priorVersionOrRev: 4,
      contentHash: newSha,
    })
    live.files = [
      { path: absolute, file: { _id: candidateId, rev: 5, hash: newSha } },
    ]
    history[path] = { data: { hash: newSha } }
    version = 11
    throw new Error('synthetic lost replacement reply')
  })
  await assert.rejects(applyDelegatedPull(authority, read), /needs review/)
  const attemptId = pending?.attemptId
  live.files[0].file.rev = 6
  expect(
    await recoverDelegatedPull({ ...ownerRequest, attemptId }, head)
  ).toMatchObject({ outcome: 'unresolved' })
  live.files[0].file.rev = 5
  expect(
    await recoverDelegatedPull({ ...ownerRequest, attemptId }, head)
  ).toEqual({
    outcome: 'settled',
    lastSyncCommit: remoteCommit,
    lastSyncVersion: 11,
  })
  expect(m.apply).toHaveBeenCalledTimes(1)
  expect(m.delete).not.toHaveBeenCalled()
})

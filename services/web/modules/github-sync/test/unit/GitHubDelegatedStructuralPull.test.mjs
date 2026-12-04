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
      projectDelegationWritesEnabled: true,
      projectDelegationStructuralPullEnabled: false,
    },
  },
  state: vi.fn(),
  ref: vi.fn(),
  authorized: vi.fn(),
  mutation: vi.fn(),
  ownerRecovery: vi.fn(),
  ownerResume: vi.fn(),
  resumeAdvance: vi.fn(),
  resumeAppend: vi.fn(),
  resumeMatches: vi.fn(),
  resumeFinish: vi.fn(),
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
  createFolder: vi.fn(),
  project: vi.fn(),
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
    advanceStructuralPullOwnerResume: m.resumeAdvance,
    appendStructuralPullOwnerResume: m.resumeAppend,
    matchesStructuralPullOwnerResumeState: m.resumeMatches,
    finishStructuralPullOwnerResume: m.resumeFinish,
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
    runAuthorizedOwnerStructuralResume: m.ownerResume,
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
      getAllEntitiesFromProject: () => structuredClone(live),
    },
  })
)
vi.mock('../../../../app/src/Features/Project/ProjectGetter.mjs', () => ({
  default: { promises: { getProject: m.project } },
}))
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
        createGuardedFolder: m.createFolder,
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
  const dirs = new Set()
  for (const entry of leaves) {
    for (
      let slash = entry.path.lastIndexOf('/');
      slash > 0;
      slash = entry.path.lastIndexOf('/', slash - 1)
    )
      dirs.add(entry.path.slice(0, slash))
  }
  const entries = [
    ...leaves,
    ...[...dirs].map(path => ({
      path,
      type: /** @type {const} */ ('tree'),
      mode: '040000',
      sha: '0'.repeat(40),
    })),
  ]
  for (const entry of entries) {
    if (entry.type !== 'tree') continue
    const prefix = entry.path + '/'
    const sha = gitTreeSha(
      entries
        .filter(child => child.path.startsWith(prefix))
        .map(child => ({ ...child, path: child.path.slice(prefix.length) })),
      false
    )
    if (!sha) throw new Error('fixture tree')
    entry.sha = sha
  }
  return entries
}
/** @typedef {{path:string,doc:{_id:string,version?:number}}} LiveDoc */
/** @typedef {{path:string,file:{_id:string,rev:number,hash:string,linkedFileData?:unknown}}} LiveFile */
/** @typedef {{path:string,folder:{_id:string}}} LiveFolder */
/** @typedef {{docs:LiveDoc[],files:LiveFile[],folders:LiveFolder[]}} Entities */
/** @typedef {import('../../app/src/GitHubStructuralPullJournal.mjs').StoredStructuralPullJournal} Journal */
/** @typedef {{attemptId:string,editorId:string,remoteCommit:string,startedAt:Date,structural:Journal}} Pending */
/** @type {Pending|undefined} */
let pending
/** @type {Entities} */
let live
/** @type {Record<string,{data:{hash:string}}>} */
let history
let version = baseVersion
let structureVersion = 20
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
  structureVersion = 20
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
  m.ownerResume.mockImplementation(async (request, fn) =>
    fn(scope, {
      binding: request,
      reauthorize,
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
  m.project.mockImplementation(async () => ({
    version: structureVersion,
    rootFolder: [],
  }))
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
                  version: doc.doc.version ?? 12,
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
  m.resumeAdvance.mockImplementation(advance)
  m.resumeAppend.mockImplementation(advance)
  m.resumeMatches.mockResolvedValue(true)
  m.resumeFinish.mockImplementation(async () => {
    pending = undefined
    return true
  })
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
      structureVersionBefore: structureVersion,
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
    structureVersion++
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
      structureVersionBefore: structureVersion,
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
    structureVersion++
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
it('refuses an existing case-alias parent, noncanonical text and gate-off without a claim', async () => {
  fixture('figures/new.tex', 'text\n', 'add')
  live.folders[1].path = '/Figures'
  await assert.rejects(applyDelegatedPull(authority, read))
  live.folders[1].path = '/figures'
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
      structureVersionBefore: structureVersion,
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
      structureVersionBefore: structureVersion,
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
    version = baseVersion
    structureVersion = 20 + 1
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
        structureVersionBefore: structureVersion,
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
    structureVersion++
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
        structureVersionBefore: structureVersion,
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
      structureVersion++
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
      structureVersionBefore: structureVersion,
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
      structureVersionBefore: structureVersion,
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
    structureVersion++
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

it('schedules canonical existing-doc edit, explicit folder creation, then a dependent nested add with exact prefix proofs', async () => {
  const path = 'newdir/deep/new.tex',
    newBody = 'new doc\n',
    updated = 'edited main\n'
  const base = tree([leaf('main.tex', stable)])
  const remote = tree([leaf('main.tex', updated), leaf(path, newBody)])
  read.mockResolvedValue({
    snapshot: { baseCommit, remoteCommit, fastForward: true, base, remote },
    treeHeads: {
      base: gitTreeSha(base, true),
      remote: gitTreeSha(remote, true),
    },
    readBlob,
    readHead: head,
  })
  readBlob.mockImplementation(async (/** @type {Entry} */ entry) =>
    Buffer.from(entry.path === 'main.tex' ? updated : newBody)
  )
  m.classify.mockResolvedValue({ binary: false, encoding: 'utf-8' })
  const newFolder = '5'.repeat(24),
    deepFolder = '6'.repeat(24)
  /** @type {string[]} */
  const order = []
  m.apply.mockImplementation(async (_, __, absolute, ___, ____, guard) => {
    if (absolute === '/main.tex') {
      order.push('edit')
      expect(guard).toMatchObject({
        docId: stableDocId,
        version: 12,
        expectedContentHash: hash(updated),
      })
      await guard.authorizeWrite(10000)
      history['main.tex'] = { data: { hash: hash(updated) } }
      live.docs[0].doc.version = 13
      version++
      return {
        entityType: 'doc',
        entityId: stableDocId,
        rev: 0,
        folderId: rootId,
        contentHash: hash(updated),
      }
    }
    order.push('leaf')
    expect(guard).toMatchObject({
      vacant: true,
      path: absolute,
      folderId: deepFolder,
    })
    await guard.authorizeStructureWrite(10000, {
      action: 'add',
      path: absolute,
      entityType: 'doc',
      entityId: candidateId,
      parentFolderId: deepFolder,
      contentHash: hash(newBody),
      structureVersionBefore: structureVersion,
    })
    live.docs.push({ path: absolute, doc: { _id: candidateId } })
    history[path] = { data: { hash: hash(newBody) } }
    version++
    structureVersion++
    return {
      entityType: 'doc',
      entityId: candidateId,
      rev: 0,
      folderId: deepFolder,
      contentHash: hash(newBody),
    }
  })
  m.createFolder.mockImplementation(async (_, __, ___, guard) => {
    order.push('folder')
    const first = guard.path === '/newdir'
    const expectedPath = first ? '/newdir' : '/newdir/deep',
      parentId = first ? rootId : newFolder,
      folderId = first ? newFolder : deepFolder
    expect(guard).toMatchObject({ path: expectedPath, folderId: parentId })
    await guard.authorizeStructureWrite(10000, {
      action: 'add-folder',
      path: expectedPath,
      entityType: 'folder',
      entityId: folderId,
      parentFolderId: parentId,
      structureVersionBefore: structureVersion,
    })
    live.folders.push({ path: expectedPath, folder: { _id: folderId } })
    structureVersion++
    return { _id: folderId }
  })
  expect(await applyDelegatedPull(authority, read)).toEqual({
    lastSyncCommit: remoteCommit,
    lastSyncVersion: baseVersion + 2,
  })
  expect(order).toEqual(['edit', 'folder', 'folder', 'leaf'])
  expect(m.advance).toHaveBeenCalledTimes(9)
  expect(m.finish).toHaveBeenCalledTimes(1)
})

it('owner confirms an exact lost folder reply and separately resumes only the verified suffix', async () => {
  fixture('newdir/new.png', binary, 'add')
  const newFolder = '5'.repeat(24)
  m.createFolder.mockImplementation(async (_, __, ___, guard) => {
    await guard.authorizeStructureWrite(10000, {
      action: 'add-folder',
      path: '/newdir',
      entityType: 'folder',
      entityId: newFolder,
      parentFolderId: rootId,
      structureVersionBefore: structureVersion,
    })
    live.folders.push({ path: '/newdir', folder: { _id: newFolder } })
    structureVersion++
    throw new Error('synthetic lost folder reply')
  })
  await assert.rejects(applyDelegatedPull(authority, read), /needs review/)
  const attemptId = pending?.attemptId
  const { resumeScheduledStructuralPull } =
    await import('../../app/src/GitHubDelegatedStructuralPull.mjs')
  const { scheduledStructuralPullPrefixDigest } =
    await import('../../app/src/GitHubStructuralPullScheduleEvidence.mjs')
  const uncertain = {
    ...ownerRequest,
    linkId,
    attemptId,
    prefixDigest: scheduledStructuralPullPrefixDigest(pending?.structural),
  }
  expect(await resumeScheduledStructuralPull(uncertain, read)).toMatchObject({
    outcome: 'unresolved',
  })
  expect(m.apply).not.toHaveBeenCalled()
  expect(pending?.structural.dispatches).toHaveLength(1)
  expect(pending?.structural.dispatches[0].verified).toBeUndefined()
  expect(
    await recoverDelegatedPull({ ...ownerRequest, attemptId }, head)
  ).toMatchObject({ outcome: 'unresolved' })
  expect(pending?.structural.dispatches[0].verified?.effect).toMatchObject({
    kind: 'folder',
    folderId: newFolder,
    empty: true,
  })
  expect(m.createFolder).toHaveBeenCalledTimes(1)
  expect(m.apply).not.toHaveBeenCalled()
  expect(m.recoveryFinish).not.toHaveBeenCalled()

  const prefix = structuredClone(pending?.structural)
  const request = {
    ...ownerRequest,
    linkId,
    attemptId,
    prefixDigest: scheduledStructuralPullPrefixDigest(prefix),
  }
  m.apply.mockImplementation(async (actor, _, path, __, ___, guard) => {
    expect(actor).toBe(ownerId)
    expect(path).toBe('/newdir/new.png')
    expect(guard).toMatchObject({ folderId: newFolder })
    await guard.authorizeStructureWrite(10_000, {
      action: 'add',
      path,
      entityType: 'file',
      entityId: candidateId,
      parentFolderId: newFolder,
      contentHash: hash(binary),
      structureVersionBefore: structureVersion,
    })
    expect(pending?.structural.dispatches[0]).toEqual(prefix?.dispatches[0])
    expect(pending?.structural.dispatches[1]).toMatchObject({
      executor: { kind: 'owner-resume', ownerId },
    })
    live.files.push({
      path,
      file: { _id: candidateId, rev: 0, hash: hash(binary) },
    })
    history['newdir/new.png'] = { data: { hash: hash(binary) } }
    version++
    structureVersion++
    return {
      entityType: 'file',
      entityId: candidateId,
      rev: 0,
      folderId: newFolder,
      contentHash: hash(binary),
    }
  })
  expect(
    await resumeScheduledStructuralPull(
      { ...request, prefixDigest: '0'.repeat(64) },
      read
    )
  ).toMatchObject({ outcome: 'unresolved' })
  expect(m.apply).not.toHaveBeenCalled()
  // Even a valid confirmed prefix does not permit a changed branch.
  const exactSnapshot = await read()
  read.mockResolvedValueOnce({
    ...exactSnapshot,
    snapshot: { ...exactSnapshot.snapshot, remoteCommit: 'c'.repeat(40) },
  })
  expect(await resumeScheduledStructuralPull(request, read)).toMatchObject({
    outcome: 'unresolved',
  })
  expect(m.apply).not.toHaveBeenCalled()
  structureVersion++
  expect(await resumeScheduledStructuralPull(request, read)).toMatchObject({
    outcome: 'unresolved',
  })
  expect(m.apply).not.toHaveBeenCalled()
  structureVersion--
  read.mockResolvedValueOnce({
    ...exactSnapshot,
    treeHeads: { ...exactSnapshot.treeHeads, remote: 'c'.repeat(40) },
  })
  expect(await resumeScheduledStructuralPull(request, read)).toMatchObject({
    outcome: 'unresolved',
  })
  expect(m.apply).not.toHaveBeenCalled()
  head.mockResolvedValueOnce(baseCommit)
  expect(await resumeScheduledStructuralPull(request, read)).toMatchObject({
    outcome: 'unresolved',
  })
  expect(m.apply).not.toHaveBeenCalled()
  expect(m.resumeAppend).not.toHaveBeenCalled()
  expect(await resumeScheduledStructuralPull(request, read)).toEqual({
    outcome: 'settled',
    lastSyncCommit: remoteCommit,
    lastSyncVersion: baseVersion + 1,
  })
  expect(m.createFolder).toHaveBeenCalledTimes(1)
  expect(m.apply).toHaveBeenCalledTimes(1)
  expect(m.resumeAdvance).toHaveBeenCalled()
  expect(pending).toBeUndefined()
})

it('observes a lost owner-resumed retirement reply using actual owner attribution, never replay', async () => {
  const { resumeScheduledStructuralPull } =
    await import('../../app/src/GitHubDelegatedStructuralPull.mjs')
  const { scheduledStructuralPullPrefixDigest } =
    await import('../../app/src/GitHubStructuralPullScheduleEvidence.mjs')
  const originalDoc = 'retire me',
    base = tree([
      leaf('main.tex', stable),
      leaf('a.png', binary),
      leaf('z.tex', originalDoc),
    ]),
    remote = tree([leaf('main.tex', stable)])
  read.mockResolvedValue({
    snapshot: { baseCommit, remoteCommit, fastForward: true, base, remote },
    treeHeads: {
      base: gitTreeSha(base, true),
      remote: gitTreeSha(remote, true),
    },
    readBlob,
    readHead: head,
  })
  live.files.push({
    path: '/a.png',
    file: { _id: candidateId, rev: 4, hash: hash(binary) },
  })
  live.docs.push({ path: '/z.tex', doc: { _id: removedId } })
  history['a.png'] = { data: { hash: hash(binary) } }
  history['z.tex'] = { data: { hash: hash(originalDoc) } }
  const oldHistory = structuredClone(history)
  m.checkpoint.mockImplementation(async (_, requestedVersion) =>
    structuredClone(requestedVersion === baseVersion ? oldHistory : history)
  )
  m.delete.mockImplementation(async (actor, _, path, __, guard) => {
    if (path === '/a.png') {
      expect(actor).toBe(editorId)
      await guard.authorizeStructureWrite(10_000, {
        action: 'delete-file',
        path,
        entityType: 'file',
        entityId: candidateId,
        parentFolderId: rootId,
        rev: 4,
        contentHash: hash(binary),
        structureVersionBefore: structureVersion,
      })
      live.files = []
      delete history['a.png']
      version++
      structureVersion++
      throw new Error('synthetic lost original delete reply')
    }
    expect(path).toBe('/z.tex')
    expect(actor).toBe(ownerId)
    const operationId = guard.operationId
    for (const phase of ['admission', 'publication']) {
      await guard.authorizeStructureWrite(10_000, {
        action: 'delete-doc',
        phase,
        path,
        entityType: 'doc',
        entityId: removedId,
        parentFolderId: rootId,
        version: 12,
        operationId,
        structureVersionBefore: structureVersion,
      })
    }
    live.docs = live.docs.filter(row => row.doc._id !== removedId)
    delete history['z.tex']
    version++
    structureVersion++
    m.retirement.mockResolvedValue({
      status: 'committed',
      retirement: {
        projectId,
        docId: removedId,
        operationId,
        version: 12,
        folderId: rootId,
        path,
        userId: ownerId,
        requiresDelegatedAuthority: true,
        completedAt: new Date(),
      },
    })
    throw new Error('synthetic lost owner retirement reply')
  })
  await assert.rejects(applyDelegatedPull(authority, read), /needs review/)
  const attemptId = pending?.attemptId
  expect(
    await recoverDelegatedPull({ ...ownerRequest, attemptId }, head)
  ).toMatchObject({ outcome: 'unresolved' })
  const request = {
    ...ownerRequest,
    attemptId,
    linkId,
    prefixDigest: scheduledStructuralPullPrefixDigest(pending?.structural),
  }
  expect(await resumeScheduledStructuralPull(request, read)).toMatchObject({
    outcome: 'unresolved',
  })
  expect(pending?.structural.dispatches[1]).toMatchObject({
    executor: { kind: 'owner-resume', ownerId },
  })
  expect(pending?.structural.dispatches[1].verified).toBeUndefined()
  const updatedRequest = {
    ...request,
    prefixDigest: scheduledStructuralPullPrefixDigest(pending?.structural),
  }
  expect(
    await resumeScheduledStructuralPull(updatedRequest, read)
  ).toMatchObject({ outcome: 'unresolved' })
  expect(m.delete).toHaveBeenCalledTimes(2)
  expect(
    await recoverDelegatedPull({ ...ownerRequest, attemptId }, head)
  ).toEqual({
    outcome: 'settled',
    lastSyncCommit: remoteCommit,
    lastSyncVersion: baseVersion + 2,
  })
  expect(m.delete).toHaveBeenCalledTimes(2)
})

it('refuses a final callback whose actual structure version changed before journal dispatch', async () => {
  const spec = fixture('image.png', binary, 'add')
  m.apply.mockImplementation(async (_, __, absolute, ___, ____, guard) => {
    await guard.authorizeStructureWrite(10000, {
      action: 'add',
      path: absolute,
      entityType: 'file',
      entityId: candidateId,
      parentFolderId: rootId,
      contentHash: spec.sha,
      structureVersionBefore: structureVersion + 1,
    })
  })
  await assert.rejects(applyDelegatedPull(authority, read), /needs review/)
  expect(pending?.structural.dispatches).toEqual([])
  expect(m.advance).not.toHaveBeenCalled()
})

it('still settles a previously stored V1 lost-reply journal without a new dispatch', async () => {
  const spec = fixture('legacy.png', binary, 'add')
  const { snapshot, treeHeads } = await read()
  const { planDelegatedStructuralPull } =
    await import('../../app/src/GitHubDelegatedStructuralPullPlan.mjs')
  const { createStructuralPullJournal, dispatchStructuralPullStep } =
    await import('../../app/src/GitHubStructuralPullEvidence.mjs')
  const result = planDelegatedStructuralPull({
    checkpoint: { baseCommit, baseVersion, currentVersion: baseVersion },
    git: snapshot,
    treeHeads,
    previousHistory: history,
    currentHistory: history,
    targets: new Map([['/legacy.png', null]]),
  })
  if (result.kind !== 'planned') throw new Error('V1 fixture plan')
  const attemptId = 'c00a37e1-5938-4e34-afce-700b417c9dd1',
    ticket = '97c63769-d26e-43d5-ab3f-b94bdfb2fb08',
    startedAt = new Date()
  const journal = createStructuralPullJournal({
    attemptId,
    projectId,
    editorId,
    linkId,
    grant: {
      ownerId,
      connectionGeneration: generation,
      ownershipRevision: null,
    },
    scope,
    plan: result.plan,
    resultKinds: ['file'],
    parentBindings: [{ parentId: rootId }],
  })
  const dispatched = dispatchStructuralPullStep(journal, ticket, startedAt, {
    action: 'add',
    path: spec.path,
    entityId: candidateId,
    entityKind: 'file',
    parentId: rootId,
    contentHash: spec.sha,
  })
  if (!dispatched) throw new Error('V1 fixture dispatch')
  pending = {
    attemptId,
    editorId,
    remoteCommit,
    startedAt,
    structural: dispatched,
  }
  live.files.push({
    path: '/legacy.png',
    file: { _id: candidateId, rev: 2, hash: spec.sha },
  })
  history[spec.path] = { data: { hash: spec.sha } }
  version = 8
  expect(
    await recoverDelegatedPull({ ...ownerRequest, attemptId }, head)
  ).toEqual({
    outcome: 'settled',
    lastSyncCommit: remoteCommit,
    lastSyncVersion: 8,
  })
  expect(m.apply).not.toHaveBeenCalled()
  expect(m.createFolder).not.toHaveBeenCalled()
})

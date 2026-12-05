// @ts-check
import assert from 'node:assert/strict'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  retireGitHubDocument,
  settleActiveRetirement,
} from '../../../../app/src/Features/Project/ProjectDocumentRetirementCoordinator.mjs'

const mock = vi.hoisted(() => ({
  readActive: vi.fn(),
  read: vi.fn(),
  prepare: vi.fn(),
  commit: vi.fn(),
  replace: vi.fn(),
  abort: vi.fn(),
  complete: vi.fn(),
  reconcile: vi.fn(),
  fetch: vi.fn(),
  getProject: vi.fn(),
  locate: vi.fn(),
  deleteDoc: vi.fn(),
  deleteEntity: vi.fn(),
  addFile: vi.fn(),
  emit: vi.fn(),
}))
vi.mock('@overleaf/settings', () => ({
  default: {
    documentupdater: {
      enableRetirementQueue: true,
      enableRetirementWriterSeal: true,
    },
    apis: { project_history: { url: 'http://history.invalid' } },
  },
}))
vi.mock('@overleaf/fetch-utils', () => ({ fetchJson: mock.fetch }))
vi.mock(
  '../../../../app/src/Features/Project/ProjectDocumentRetirement.mjs',
  () => ({
    readActiveDocumentRetirement: mock.readActive,
    readDocumentRetirement: mock.read,
    prepareDocumentRetirement: mock.prepare,
    commitDocumentRetirement: mock.commit,
    commitDocumentReplacement: mock.replace,
    abortDocumentRetirement: mock.abort,
    completeDocumentRetirement: mock.complete,
  })
)
vi.mock(
  '../../../../app/src/Features/DocumentUpdater/DocumentUpdaterHandler.mjs',
  () => ({
    default: { promises: { reconcileDocumentRetirement: mock.reconcile } },
  })
)
vi.mock('../../../../app/src/Features/Project/ProjectGetter.mjs', () => ({
  default: { promises: { getProject: mock.getProject } },
}))
vi.mock('../../../../app/src/Features/Project/ProjectLocator.mjs', () => ({
  default: { promises: { findElementByPath: mock.locate } },
}))
vi.mock('../../../../app/src/Features/Docstore/DocstoreManager.mjs', () => ({
  default: { promises: { deleteDoc: mock.deleteDoc } },
}))
vi.mock(
  '../../../../app/src/Features/ThirdPartyDataStore/TpdsUpdateSender.mjs',
  () => ({
    default: {
      promises: { deleteEntity: mock.deleteEntity, addFile: mock.addFile },
    },
  })
)
vi.mock(
  '../../../../app/src/Features/Editor/EditorRealTimeController.mjs',
  () => ({
    default: { emitToRoom: mock.emit },
  })
)

const owner = {
  projectId: '507f1f77bcf86cd799439001',
  docId: '507f1f77bcf86cd799439002',
  operationId: '92788a13-507e-4311-b3fd-2fe27a554cf6',
  version: 42,
}
const folderId = '507f1f77bcf86cd799439003'
const userId = '507f1f77bcf86cd799439004'
const path = '/Figures/figure.tex'
const historyId = '507f1f77bcf86cd799439005'
const intent = {
  ...owner,
  folderId,
  userId,
  path,
  baseStructureVersion: 7,
  ...{ requiresDelegatedAuthority: true },
}
const prepared = { status: 'prepared', retirement: intent }
const aborted = { status: 'aborted', retirement: intent }
const committed = {
  status: 'committed',
  retirement: {
    ...intent,
    committedStructureVersion: 8,
    deletedAt: new Date('2026-12-04'),
    docstoreRev: 9,
  },
}

describe('Delegated document retirement admission and normal recovery', function () {
  beforeEach(function () {
    vi.resetAllMocks()
    mock.getProject.mockResolvedValue({
      name: 'fixture',
      overleaf: { history: { id: historyId } },
      rootFolder: [],
      version: 7,
    })
    mock.locate.mockResolvedValue({
      type: 'doc',
      element: { _id: owner.docId },
      folder: { _id: folderId },
    })
    mock.fetch.mockResolvedValue({ ready: true })
  })

  it('ordinary structure recovery aborts an admitted guarded prepared operation instead of committing it', async function () {
    mock.readActive.mockResolvedValue(prepared)
    mock.abort.mockResolvedValue(aborted)
    mock.reconcile.mockResolvedValue({ status: 'aborted' })
    await settleActiveRetirement(owner.projectId)
    expect(mock.abort).toHaveBeenCalledExactlyOnceWith(owner, intent)
    expect(mock.commit).not.toHaveBeenCalled()
    expect(mock.fetch).not.toHaveBeenCalled()
    expect(mock.reconcile).toHaveBeenCalledExactlyOnceWith(intent)
    expect(mock.complete).toHaveBeenCalledExactlyOnceWith(intent, 'aborted')
    expect(mock.deleteDoc).not.toHaveBeenCalled()
  })

  it('can complete an already committed guarded receipt without initiating another deletion', async function () {
    mock.readActive.mockResolvedValue(committed)
    mock.reconcile.mockResolvedValue({ status: 'committed' })
    expect(await settleActiveRetirement(owner.projectId)).toEqual(
      committed.retirement
    )
    expect(mock.commit).not.toHaveBeenCalled()
    expect(mock.prepare).not.toHaveBeenCalled()
    expect(mock.deleteDoc).toHaveBeenCalledExactlyOnceWith(
      owner.projectId,
      owner.docId,
      'figure.tex',
      committed.retirement.deletedAt,
      { version: owner.version, rev: 9 }
    )
    expect(mock.complete).toHaveBeenCalledExactlyOnceWith(
      committed.retirement,
      'committed'
    )
  })

  it('a repeated guarded operation with only a prepared receipt is not dispatched again', async function () {
    mock.read.mockResolvedValue(prepared)
    mock.abort.mockResolvedValue(aborted)
    mock.reconcile.mockResolvedValue({ status: 'aborted' })
    const authorize = vi.fn(async () => {})
    await assert.rejects(
      retireGitHubDocument(owner, path, userId, undefined, authorize),
      /unresolved/
    )
    expect(authorize).not.toHaveBeenCalled()
    expect(mock.prepare).not.toHaveBeenCalled()
    expect(mock.commit).not.toHaveBeenCalled()
    expect(mock.abort).toHaveBeenCalledExactlyOnceWith(owner, intent)
    expect(mock.complete).toHaveBeenCalledExactlyOnceWith(intent, 'aborted')
  })

  it('new admission is passed through and lost authority before commit aborts the exact operation', async function () {
    mock.read.mockResolvedValue({ status: 'missing' })
    mock.prepare.mockResolvedValue(prepared)
    mock.reconcile
      .mockResolvedValueOnce({
        status: 'prepared',
        persisted: { version: owner.version, rev: 9 },
      })
      .mockResolvedValueOnce({ status: 'aborted' })
    mock.commit.mockRejectedValue(new Error('lost authority'))
    mock.abort.mockResolvedValue(aborted)
    const authorize = vi.fn(async () => {})
    await assert.rejects(
      retireGitHubDocument(owner, path, userId, undefined, authorize),
      /lost authority/
    )
    expect(mock.prepare).toHaveBeenCalledExactlyOnceWith(intent, authorize)
    expect(mock.commit).toHaveBeenCalledExactlyOnceWith(
      owner,
      { ...owner, docstoreRev: 9 },
      expect.any(Date),
      authorize
    )
    expect(mock.abort).toHaveBeenCalledExactlyOnceWith(owner, intent)
    expect(mock.complete).toHaveBeenCalledExactlyOnceWith(intent, 'aborted')
    expect(mock.deleteDoc).not.toHaveBeenCalled()
  })
})

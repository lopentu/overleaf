import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import sinon from 'sinon'
import tk from 'timekeeper'
import Errors from '../../../../app/src/Features/Errors/Errors.js'
import mongodb from 'mongodb-legacy'
import { Project } from '../../../../app/src/models/Project.mjs'

const { ObjectId } = mongodb

vi.mock('../../../../app/src/Features/Errors/Errors.js', () =>
  vi.importActual('../../../../app/src/Features/Errors/Errors.js')
)

const MODULE_PATH =
  '../../../../app/src/Features/Project/ProjectEntityMongoUpdateHandler'

describe('ProjectEntityMongoUpdateHandler', function () {
  beforeEach(async function (ctx) {
    tk.freeze(new Date())
    ctx.doc = {
      _id: new ObjectId(),
      name: 'test-doc.txt',
      lines: ['hello', 'world'],
      rev: 1234,
    }
    ctx.docPath = {
      mongo: 'rootFolder.0.docs.0',
      fileSystem: '/test-doc.txt',
    }
    ctx.file = {
      _id: new ObjectId(),
      name: 'something.jpg',
      linkedFileData: { provider: 'url' },
      hash: 'some-hash',
    }
    ctx.filePath = {
      fileSystem: '/something.png',
      mongo: 'rootFolder.0.fileRefs.0',
    }
    ctx.subfolder = { _id: new ObjectId(), name: 'test-subfolder' }
    ctx.subfolderPath = {
      fileSystem: '/test-folder/test-subfolder',
      mongo: 'rootFolder.0.folders.0.folders.0',
    }
    ctx.notSubfolder = { _id: new ObjectId(), name: 'test-folder-2' }
    ctx.notSubfolderPath = {
      fileSystem: '/test-folder-2/test-subfolder',
      mongo: 'rootFolder.0.folders.0.folders.0',
    }
    ctx.folder = {
      _id: new ObjectId(),
      name: 'test-folder',
      folders: [ctx.subfolder],
    }
    ctx.folderPath = {
      fileSystem: '/test-folder',
      mongo: 'rootFolder.0.folders.0',
    }
    ctx.rootFolder = {
      _id: new ObjectId(),
      folders: [ctx.folder],
      docs: [ctx.doc],
      fileRefs: [ctx.file],
    }
    ctx.rootFolderPath = {
      fileSystem: '/',
      mongo: 'rootFolder.0',
    }
    ctx.project = {
      _id: new ObjectId(),
      name: 'project name',
      rootFolder: [ctx.rootFolder],
    }

    ctx.Settings = { maxEntitiesPerProject: 100 }
    ctx.LockManager = {
      promises: {
        runWithLock: sinon.spy((namespace, id, runner) => runner()),
      },
    }

    ctx.FolderModel = sinon.stub()
    ctx.ProjectMock = sinon.mock(Project)
    ctx.ProjectEntityHandler = {
      getAllEntitiesFromProject: sinon.stub(),
    }
    ctx.ProjectLocator = {
      findElementByMongoPath: sinon.stub().throws(new Error('not found')),
      promises: {
        findElement: sinon.stub().rejects(new Error('not found')),
        findElementByPath: sinon.stub().rejects(new Error('not found')),
      },
    }
    ctx.ProjectLocator.promises.findElement
      .withArgs({
        project: ctx.project,
        element_id: ctx.rootFolder._id,
        type: 'folder',
      })
      .resolves({
        element: ctx.rootFolder,
        path: ctx.rootFolderPath,
      })
    ctx.ProjectLocator.promises.findElement
      .withArgs({
        project: ctx.project,
        element_id: ctx.folder._id,
        type: 'folder',
      })
      .resolves({
        element: ctx.folder,
        path: ctx.folderPath,
        folder: ctx.rootFolder,
      })
    ctx.ProjectLocator.promises.findElement
      .withArgs({
        project: ctx.project,
        element_id: ctx.subfolder._id,
        type: 'folder',
      })
      .resolves({
        element: ctx.subfolder,
        path: ctx.subfolderPath,
        folder: ctx.folder,
      })
    ctx.ProjectLocator.promises.findElement
      .withArgs({
        project: ctx.project,
        element_id: ctx.file._id,
        type: 'file',
      })
      .resolves({
        element: ctx.file,
        path: ctx.filePath,
        folder: ctx.rootFolder,
      })
    ctx.ProjectLocator.promises.findElement
      .withArgs({
        project: ctx.project,
        element_id: ctx.doc._id,
        type: 'doc',
      })
      .resolves({
        element: ctx.doc,
        path: ctx.docPath,
        folder: ctx.rootFolder,
      })
    ctx.ProjectLocator.promises.findElementByPath
      .withArgs(
        sinon.match({
          project: ctx.project,
          path: '/',
        })
      )
      .resolves({ element: ctx.rootFolder, type: 'folder', folder: null })
    ctx.ProjectLocator.promises.findElementByPath
      .withArgs(
        sinon.match({
          project: ctx.project,
          path: '/test-folder',
        })
      )
      .resolves({
        element: ctx.folder,
        type: 'folder',
        folder: ctx.rootFolder,
      })
    ctx.ProjectLocator.promises.findElementByPath
      .withArgs(
        sinon.match({
          project: ctx.project,
          path: '/test-folder/test-subfolder',
        })
      )
      .resolves({
        element: ctx.subfolder,
        type: 'folder',
        folder: ctx.folder,
      })

    ctx.ProjectGetter = {
      promises: {
        getProjectWithoutLock: sinon
          .stub()
          .withArgs(ctx.project._id)
          .resolves(ctx.project),
        getProject: sinon.stub().resolves(ctx.project),
      },
    }

    ctx.FolderStructureBuilder = {
      buildFolderStructure: sinon.stub(),
    }

    vi.doMock('mongodb-legacy', () => ({
      default: { ObjectId },
    }))

    vi.doMock('@overleaf/settings', () => ({
      default: ctx.Settings,
    }))

    vi.doMock('../../../../app/src/models/Folder', () => ({
      Folder: ctx.FolderModel,
    }))

    vi.doMock('../../../../app/src/infrastructure/LockManager', () => ({
      default: ctx.LockManager,
    }))

    vi.doMock('../../../../app/src/models/Project', () => ({
      Project,
    }))

    vi.doMock(
      '../../../../app/src/Features/Project/ProjectEntityHandler',
      () => ({
        default: ctx.ProjectEntityHandler,
      })
    )

    vi.doMock('../../../../app/src/Features/Project/ProjectLocator', () => ({
      default: ctx.ProjectLocator,
    }))

    vi.doMock('../../../../app/src/Features/Project/ProjectGetter', () => ({
      default: ctx.ProjectGetter,
    }))

    vi.doMock(
      '../../../../app/src/Features/Project/FolderStructureBuilder',
      () => ({
        default: ctx.FolderStructureBuilder,
      })
    )

    ctx.subject = (await import(MODULE_PATH)).default
  })

  afterEach(function (ctx) {
    ctx.ProjectMock.restore()
    tk.reset()
  })

  describe('guarded structural publication', function () {
    it('denies document or binary insertion immediately before the Mongo write', async function (ctx) {
      ctx.project.version = 12
      const authorizeStructureWrite = sinon
        .stub()
        .rejects(new Error('authority denied'))
      ctx.ProjectMock.expects('findOneAndUpdate').never()
      const expected = {
        vacant: true,
        path: '/test-folder/new.txt',
        folderId: ctx.folder._id.toString(),
        authorizeStructureWrite,
      }
      for (const method of ['addDoc', 'addFile']) {
        await assert.rejects(
          ctx.subject.promises[method](
            ctx.project._id,
            ctx.folder._id,
            { _id: new ObjectId(), name: 'new.txt', hash: 'a'.repeat(40) },
            new ObjectId(),
            expected,
            ...(method === 'addDoc' ? ['a'.repeat(40)] : [])
          ),
          /authority denied/
        )
      }
      expect(authorizeStructureWrite.callCount).to.equal(2)
      ctx.ProjectMock.verify()
    })

    it('binds document publication to exact folder identity, vacancy and project version', async function (ctx) {
      ctx.project.version = 12
      const authorizeStructureWrite = sinon.stub().resolves()
      const expected = {
        vacant: true,
        path: '/test-folder/new.txt',
        folderId: ctx.folder._id.toString(),
        authorizeStructureWrite,
      }
      const doc = { _id: new ObjectId(), name: 'new.txt' }
      const userId = new ObjectId()
      ctx.ProjectMock.expects('findOneAndUpdate')
        .once()
        .withArgs(
          sinon.match({
            _id: ctx.project._id,
            version: 12,
            'rootFolder.0.folders.0._id': ctx.folder._id,
            'rootFolder.0.folders.0.docs.name': { $ne: doc.name },
            'rootFolder.0.folders.0.fileRefs.name': { $ne: doc.name },
            'rootFolder.0.folders.0.folders.name': { $ne: doc.name },
          }),
          sinon.match.any,
          sinon.match.any
        )
        .chain('exec')
        .callsFake(async () => {
          expect(authorizeStructureWrite).to.have.been.calledWithExactly(
            10_000,
            {
              action: 'add',
              structureVersionBefore: 12,
              path: expected.path,
              entityType: 'doc',
              entityId: doc._id.toString(),
              parentFolderId: ctx.folder._id.toString(),
              contentHash: 'a'.repeat(40),
            }
          )
          return ctx.project
        })
      await ctx.subject.promises.addDoc(
        ctx.project._id,
        ctx.folder._id,
        doc,
        userId,
        expected,
        'a'.repeat(40)
      )
      ctx.ProjectMock.verify()
    })

    it('provides the actual staged binary hash before authorized insertion', async function (ctx) {
      ctx.project.version = 12
      const authorizeStructureWrite = sinon.stub().resolves()
      const guard = {
        vacant: true,
        path: '/test-folder/new.png',
        folderId: ctx.folder._id.toString(),
        authorizeStructureWrite,
      }
      const file = {
        _id: new ObjectId(),
        name: 'new.png',
        hash: 'a'.repeat(40),
      }
      ctx.ProjectMock.expects('findOneAndUpdate')
        .once()
        .chain('exec')
        .callsFake(async () => {
          expect(authorizeStructureWrite).to.have.been.calledWithExactly(
            10_000,
            {
              action: 'add',
              path: guard.path,
              entityType: 'file',
              entityId: file._id.toString(),
              parentFolderId: ctx.folder._id.toString(),
              contentHash: file.hash,
              structureVersionBefore: 12,
            }
          )
          return ctx.project
        })
      await ctx.subject.promises.addFile(
        ctx.project._id,
        ctx.folder._id,
        file,
        new ObjectId(),
        guard
      )
      ctx.ProjectMock.verify()
    })

    it('reports exact absent and zero CAS versions, never a supplied preflight value', async function (ctx) {
      const file = {
        _id: new ObjectId(),
        name: 'new.png',
        hash: 'a'.repeat(40),
      }
      const guard = {
        vacant: true,
        path: '/test-folder/new.png',
        folderId: String(ctx.folder._id),
        structureVersionBefore: 999,
        authorizeStructureWrite: sinon.stub().resolves(),
      }
      for (const [actual, predicate] of [
        [undefined, { $exists: false }],
        [0, 0],
      ]) {
        if (actual === undefined) delete ctx.project.version
        else ctx.project.version = actual
        ctx.ProjectMock.expects('findOneAndUpdate')
          .once()
          .withArgs(
            sinon.match({ version: predicate }),
            sinon.match.any,
            sinon.match.any
          )
          .chain('exec')
          .callsFake(async () => {
            expect(guard.authorizeStructureWrite.lastCall.args[1]).to.include({
              structureVersionBefore: actual ?? null,
            })
            return ctx.project
          })
        await ctx.subject.promises.addFile(
          ctx.project._id,
          ctx.folder._id,
          file,
          new ObjectId(),
          guard
        )
      }
      ctx.ProjectMock.verify()
    })

    it('rejects malformed or exhausted actual structure versions before authorization', async function (ctx) {
      const guard = {
        vacant: true,
        path: '/test-folder/new.png',
        folderId: String(ctx.folder._id),
        authorizeStructureWrite: sinon.stub().resolves(),
      }
      const file = {
        _id: new ObjectId(),
        name: 'new.png',
        hash: 'a'.repeat(40),
      }
      ctx.ProjectMock.expects('findOneAndUpdate').never()
      for (const malformed of [
        null,
        undefined,
        -1,
        1.5,
        Number.MAX_SAFE_INTEGER,
      ]) {
        ctx.project.version = malformed
        await assert.rejects(
          ctx.subject.promises.addFile(
            ctx.project._id,
            ctx.folder._id,
            file,
            new ObjectId(),
            guard
          ),
          /guarded structural/i
        )
      }
      expect(guard.authorizeStructureWrite).not.to.have.been.called
      ctx.ProjectMock.verify()
    })

    it('rejects a folded case alias to an empty live folder before authorization', async function (ctx) {
      ctx.folder.folders.push({ _id: new ObjectId(), name: 'NÉW.TXT' })
      ctx.project.version = 12
      const authorizeStructureWrite = sinon.stub().resolves()
      const expected = {
        vacant: true,
        path: '/test-folder/ne\u0301w.txt',
        folderId: ctx.folder._id.toString(),
        authorizeStructureWrite,
      }
      ctx.ProjectMock.expects('findOneAndUpdate').never()
      await assert.rejects(
        ctx.subject.promises.addDoc(
          ctx.project._id,
          ctx.folder._id,
          { _id: new ObjectId(), name: 'ne\u0301w.txt' },
          new ObjectId(),
          expected
        ),
        /guarded structural/i
      )
      expect(authorizeStructureWrite).not.to.have.been.called
      ctx.ProjectMock.verify()
    })

    it('denies a binary file delete immediately before the removal write', async function (ctx) {
      ctx.project.version = 13
      ctx.file.rev = 4
      ctx.file.hash = 'a'.repeat(40)
      delete ctx.file.linkedFileData
      const authorizeStructureWrite = sinon
        .stub()
        .rejects(new Error('authority denied'))
      const expected = {
        path: ctx.filePath.fileSystem,
        fileId: ctx.file._id.toString(),
        rev: 4,
        contentHash: ctx.file.hash,
        authorizeStructureWrite,
      }
      ctx.ProjectMock.expects('findOneAndUpdate').never()
      await assert.rejects(
        ctx.subject.promises.deleteEntity(
          ctx.project._id,
          ctx.file._id,
          'file',
          new ObjectId(),
          expected
        ),
        /authority denied/
      )
      expect(authorizeStructureWrite.calledOnce).to.equal(true)
      ctx.ProjectMock.verify()
    })

    it('conditionally removes the exact binary revision and refuses an unconfirmed result', async function (ctx) {
      ctx.project.version = 13
      ctx.file.rev = 4
      ctx.file.hash = 'a'.repeat(40)
      delete ctx.file.linkedFileData
      const authorizeStructureWrite = sinon.stub().resolves()
      const expected = {
        path: ctx.filePath.fileSystem,
        fileId: ctx.file._id.toString(),
        rev: 4,
        contentHash: ctx.file.hash,
        authorizeStructureWrite,
      }
      const userId = new ObjectId()
      ctx.ProjectMock.expects('findOneAndUpdate')
        .once()
        .withArgs(
          {
            _id: ctx.project._id,
            version: 13,
            'rootFolder.0._id': ctx.rootFolder._id,
            'rootFolder.0.fileRefs.0._id': ctx.file._id,
            'rootFolder.0.fileRefs.0.rev': 4,
            'rootFolder.0.fileRefs.0.hash': ctx.file.hash,
            'rootFolder.0.fileRefs.0.linkedFileData': null,
          },
          sinon.match({
            $pull: { 'rootFolder.0.fileRefs': { _id: ctx.file._id } },
          }),
          { new: true, maxTimeMS: 3000, writeConcern: { w: 'majority' } }
        )
        .chain('exec')
        .callsFake(async () => {
          expect(authorizeStructureWrite).to.have.been.calledWithExactly(
            10_000,
            {
              action: 'delete-file',
              structureVersionBefore: 13,
              path: expected.path,
              entityType: 'file',
              entityId: ctx.file._id.toString(),
              parentFolderId: ctx.rootFolder._id.toString(),
              rev: 4,
              contentHash: ctx.file.hash,
            }
          )
          return null
        })
      await assert.rejects(
        ctx.subject.promises.deleteEntity(
          ctx.project._id,
          ctx.file._id,
          'file',
          userId,
          expected
        ),
        /guarded structural/i
      )
      ctx.ProjectMock.verify()
    })

    it('checks exact captured path and binary revision before asking for authority', async function (ctx) {
      ctx.file.rev = 4
      ctx.file.hash = 'a'.repeat(40)
      delete ctx.file.linkedFileData
      const authorizeStructureWrite = sinon.stub().resolves()
      ctx.ProjectMock.expects('findOneAndUpdate').never()
      for (const expected of [
        {
          path: '/different/path.png',
          fileId: ctx.file._id.toString(),
          rev: 4,
          contentHash: ctx.file.hash,
          authorizeStructureWrite,
        },
        {
          path: ctx.filePath.fileSystem,
          fileId: ctx.file._id.toString(),
          rev: 3,
          contentHash: ctx.file.hash,
          authorizeStructureWrite,
        },
        {
          path: ctx.filePath.fileSystem,
          fileId: ctx.file._id.toString(),
          rev: 4,
          contentHash: 'b'.repeat(40),
          authorizeStructureWrite,
        },
      ]) {
        await assert.rejects(
          ctx.subject.promises.deleteEntity(
            ctx.project._id,
            ctx.file._id,
            'file',
            new ObjectId(),
            expected
          ),
          /guarded structural/i
        )
      }
      expect(authorizeStructureWrite.called).to.equal(false)
      ctx.ProjectMock.verify()
    })
  })

  describe('guarded leaf move publication', function () {
    beforeEach(function (ctx) {
      ctx.project.version = 12
      ctx.file.name = 'something.png'
      ctx.file.rev = 4
      ctx.file.hash = 'a'.repeat(40)
      delete ctx.file.linkedFileData
      ctx.guard = {
        sourcePath: ctx.filePath.fileSystem,
        path: '/test-folder/new.png',
        entityType: 'file',
        entityId: String(ctx.file._id),
        sourceParentFolderId: String(ctx.rootFolder._id),
        parentFolderId: String(ctx.folder._id),
        versionOrRev: ctx.file.rev,
        contentHash: ctx.file.hash,
        authorizeStructureWrite: sinon.stub().resolves(),
      }
      ctx.userId = new ObjectId()
      ctx.runGuardedMove = () =>
        ctx.subject.promises.moveEntity(
          ctx.project._id,
          ctx.file._id,
          ctx.folder._id,
          'file',
          ctx.userId,
          ctx.guard
        )
    })

    it('publishes a cross-parent move and rename in one conditional write', async function (ctx) {
      const moved = { ...ctx.file, name: 'new.png' }
      const destination = { ...ctx.folder, fileRefs: [moved] }
      const newProject = {
        ...ctx.project,
        version: 13,
        rootFolder: [
          { ...ctx.rootFolder, fileRefs: [], folders: [destination] },
        ],
      }
      ctx.ProjectEntityHandler.getAllEntitiesFromProject
        .withArgs(ctx.project)
        .returns({ docs: [ctx.doc], files: [ctx.file] })
      ctx.ProjectEntityHandler.getAllEntitiesFromProject
        .withArgs(newProject)
        .returns({ docs: [ctx.doc], files: [moved] })
      ctx.ProjectLocator.promises.findElement
        .withArgs({
          project: newProject,
          element_id: ctx.file._id,
          type: 'file',
        })
        .resolves({
          element: moved,
          folder: destination,
          path: { fileSystem: ctx.guard.path },
        })
      ctx.ProjectLocator.promises.findElementByPath
        .withArgs({
          project: newProject,
          path: ctx.guard.sourcePath,
          exactCaseMatch: true,
        })
        .rejects(new Errors.NotFoundError('entity not found'))
      ctx.ProjectMock.expects('findOneAndUpdate')
        .once()
        .withArgs(
          sinon.match({
            _id: ctx.project._id,
            version: 12,
            'rootFolder.0._id': ctx.rootFolder._id,
            'rootFolder.0.fileRefs.0._id': ctx.file._id,
            'rootFolder.0.fileRefs.0.name': ctx.file.name,
            'rootFolder.0.fileRefs.0.rev': 4,
            'rootFolder.0.fileRefs.0.hash': ctx.file.hash,
            'rootFolder.0.fileRefs.0.linkedFileData': null,
            'rootFolder.0.folders.0._id': ctx.folder._id,
            'rootFolder.0.folders.0.docs.name': { $ne: 'new.png' },
            'rootFolder.0.folders.0.fileRefs.name': { $ne: 'new.png' },
            'rootFolder.0.folders.0.folders.name': { $ne: 'new.png' },
          }),
          sinon.match({
            $pull: { 'rootFolder.0.fileRefs': { _id: ctx.file._id } },
            $push: { 'rootFolder.0.folders.0.fileRefs': moved },
            $inc: { version: 1 },
          }),
          { new: true, maxTimeMS: 3000, writeConcern: { w: 'majority' } }
        )
        .chain('exec')
        .callsFake(async () => {
          const { authorizeStructureWrite, ...intent } = ctx.guard
          expect(authorizeStructureWrite).to.have.been.calledWithExactly(
            10_000,
            { action: 'move', ...intent, structureVersionBefore: 12 }
          )
          return newProject
        })
      const result = await ctx.runGuardedMove()
      expect(result.startPath).to.equal(ctx.guard.sourcePath)
      expect(result.endPath).to.equal(ctx.guard.path)
      expect(result.changes.newFiles).to.deep.equal([moved])
      ctx.ProjectMock.verify()
    })

    it('refuses a case-equivalent live destination alias before authorization', async function (ctx) {
      ctx.folder.folders.push({ _id: new ObjectId(), name: 'NEW.PNG' })
      ctx.ProjectMock.expects('findOneAndUpdate').never()
      await assert.rejects(ctx.runGuardedMove(), /guarded structural/i)
      expect(ctx.guard.authorizeStructureWrite).not.to.have.been.called
      ctx.ProjectMock.verify()
    })

    it('refuses stale content before authorizing', async function (ctx) {
      ctx.guard.contentHash = 'b'.repeat(40)
      ctx.ProjectMock.expects('findOneAndUpdate').never()
      await assert.rejects(ctx.runGuardedMove(), /guarded structural/i)
      expect(ctx.guard.authorizeStructureWrite).not.to.have.been.called
      ctx.ProjectMock.verify()
    })

    it('rejects source parent, source path or binary revision drift before authorization', async function (ctx) {
      const original = ctx.guard
      ctx.ProjectMock.expects('findOneAndUpdate').never()
      for (const changed of [
        { sourceParentFolderId: String(new ObjectId()) },
        { sourcePath: '/different.png' },
        { versionOrRev: 5 },
        { path: '/wrong/new.png' },
      ]) {
        ctx.guard = { ...original, ...changed }
        await assert.rejects(ctx.runGuardedMove(), /guarded structural/i)
      }
      expect(original.authorizeStructureWrite).not.to.have.been.called
      ctx.ProjectMock.verify()
    })

    it('does not retry when the guarded majority write has no confirmed result', async function (ctx) {
      ctx.ProjectEntityHandler.getAllEntitiesFromProject.returns({
        docs: [ctx.doc],
        files: [ctx.file],
      })
      ctx.ProjectMock.expects('findOneAndUpdate')
        .once()
        .chain('exec')
        .resolves(null)
      await assert.rejects(ctx.runGuardedMove(), /guarded structural/i)
      expect(ctx.guard.authorizeStructureWrite.calledOnce).to.equal(true)
      ctx.ProjectMock.verify()
    })

    it('refuses denied publication without writing', async function (ctx) {
      ctx.guard.authorizeStructureWrite.rejects(new Error('authority denied'))
      ctx.ProjectEntityHandler.getAllEntitiesFromProject.returns({
        docs: [ctx.doc],
        files: [ctx.file],
      })
      ctx.ProjectMock.expects('findOneAndUpdate').never()
      await assert.rejects(ctx.runGuardedMove(), /authority denied/)
      ctx.ProjectMock.verify()
    })

    it('renames a document in-place with its original identity', async function (ctx) {
      const renamed = { ...ctx.doc, name: 'renamed.tex' }
      ctx.guard = {
        ...ctx.guard,
        sourcePath: ctx.docPath.fileSystem,
        path: '/renamed.tex',
        entityId: String(ctx.doc._id),
        entityType: 'doc',
        parentFolderId: String(ctx.rootFolder._id),
      }
      const newProject = {
        ...ctx.project,
        version: 13,
        rootFolder: [{ ...ctx.rootFolder, docs: [renamed] }],
      }
      ctx.ProjectEntityHandler.getAllEntitiesFromProject
        .withArgs(ctx.project)
        .returns({ docs: [ctx.doc], files: [ctx.file] })
      ctx.ProjectEntityHandler.getAllEntitiesFromProject
        .withArgs(newProject)
        .returns({ docs: [renamed], files: [ctx.file] })
      ctx.ProjectLocator.promises.findElement
        .withArgs({
          project: newProject,
          element_id: ctx.doc._id,
          type: 'doc',
        })
        .resolves({
          element: renamed,
          folder: newProject.rootFolder[0],
          path: { fileSystem: ctx.guard.path },
        })
      ctx.ProjectLocator.promises.findElementByPath
        .withArgs({
          project: newProject,
          path: ctx.guard.sourcePath,
          exactCaseMatch: true,
        })
        .rejects(new Errors.NotFoundError('entity not found'))
      ctx.ProjectMock.expects('findOneAndUpdate')
        .once()
        .withArgs(
          sinon.match({
            version: 12,
            'rootFolder.0._id': ctx.rootFolder._id,
            'rootFolder.0.docs.0._id': ctx.doc._id,
            'rootFolder.0.docs.0.name': ctx.doc.name,
          }),
          {
            $set: {
              'rootFolder.0.docs.0.name': renamed.name,
              lastUpdated: new Date(),
              lastUpdatedBy: ctx.userId,
            },
            $inc: { version: 1 },
          },
          { new: true, maxTimeMS: 3000, writeConcern: { w: 'majority' } }
        )
        .chain('exec')
        .callsFake(async () => {
          expect(ctx.guard.authorizeStructureWrite.calledOnce).to.equal(true)
          return newProject
        })
      const result = await ctx.subject.promises.renameEntity(
        ctx.project._id,
        ctx.doc._id,
        'doc',
        renamed.name,
        ctx.userId,
        ctx.guard
      )
      expect(result.changes.newDocs).to.deep.equal([renamed])
      ctx.ProjectMock.verify()
    })
  })

  describe('addDoc', function () {
    beforeEach(async function (ctx) {
      const doc = { _id: new ObjectId(), name: 'other.txt' }
      const userId = new ObjectId().toString()
      ctx.ProjectMock.expects('findOneAndUpdate')
        .withArgs(
          {
            _id: ctx.project._id,
            'rootFolder.0.folders.0': { $exists: true },
          },
          {
            $push: { 'rootFolder.0.folders.0.docs': doc },
            $inc: { version: 1 },
            $set: { lastUpdated: new Date(), lastUpdatedBy: userId },
          }
        )
        .chain('exec')
        .resolves(ctx.project)
      ctx.result = await ctx.subject.promises.addDoc(
        ctx.project._id,
        ctx.folder._id,
        doc,
        userId
      )
    })

    it('adds the document in Mongo', function (ctx) {
      ctx.ProjectMock.verify()
    })

    it('returns path info and the project', function (ctx) {
      expect(ctx.result).to.deep.equal({
        result: {
          path: {
            mongo: 'rootFolder.0.folders.0',
            fileSystem: '/test-folder/other.txt',
          },
        },
        project: ctx.project,
      })
    })
  })

  describe('addFile', function () {
    let userId
    beforeEach(function (ctx) {
      userId = new ObjectId().toString()
      ctx.newFile = { _id: new ObjectId(), name: 'picture.jpg' }
      ctx.ProjectMock.expects('findOneAndUpdate')
        .withArgs(
          {
            _id: ctx.project._id,
            'rootFolder.0.folders.0': { $exists: true },
          },
          {
            $push: { 'rootFolder.0.folders.0.fileRefs': ctx.newFile },
            $inc: { version: 1 },
            $set: { lastUpdated: new Date(), lastUpdatedBy: userId },
          }
        )
        .chain('exec')
        .resolves(ctx.project)
    })

    describe('happy path', function () {
      beforeEach(async function (ctx) {
        ctx.result = await ctx.subject.promises.addFile(
          ctx.project._id,
          ctx.folder._id,
          ctx.newFile,
          userId
        )
      })

      it('adds the file in Mongo', function (ctx) {
        ctx.ProjectMock.verify()
      })

      it('returns path info and the project', function (ctx) {
        expect(ctx.result).to.deep.equal({
          result: {
            path: {
              mongo: 'rootFolder.0.folders.0',
              fileSystem: '/test-folder/picture.jpg',
            },
          },
          project: ctx.project,
        })
      })
    })

    describe('when entity limit is reached', function () {
      beforeEach(function (ctx) {
        ctx.savedMaxEntities = ctx.Settings.maxEntitiesPerProject
        ctx.Settings.maxEntitiesPerProject = 3
      })

      afterEach(function (ctx) {
        ctx.Settings.maxEntitiesPerProject = ctx.savedMaxEntities
      })

      it('should throw an error', async function (ctx) {
        await expect(
          ctx.subject.promises.addFile(
            ctx.project._id,
            ctx.folder._id,
            ctx.newFile,
            userId
          )
        ).to.be.rejected
      })
    })
  })

  describe('guarded folder addition', function () {
    beforeEach(function (ctx) {
      ctx.project.version = 12
      ctx.candidate = { _id: new ObjectId(), name: 'new-folder' }
      ctx.FolderModel.withArgs({ name: ctx.candidate.name }).returns(
        ctx.candidate
      )
      ctx.guard = {
        vacant: true,
        path: '/test-folder/new-folder',
        folderId: String(ctx.folder._id),
        authorizeStructureWrite: sinon.stub().resolves(),
      }
      ctx.userId = new ObjectId()
      ctx.runGuardedFolderAdd = () =>
        ctx.subject.promises.addFolder(
          ctx.project._id,
          ctx.folder._id,
          ctx.candidate.name,
          ctx.userId,
          ctx.guard
        )
    })

    it('publishes one explicit empty folder with exact candidate identity and parent', async function (ctx) {
      const parent = {
        ...ctx.folder,
        folders: [...ctx.folder.folders, ctx.candidate],
      }
      const newProject = {
        ...ctx.project,
        version: 13,
        rootFolder: [{ ...ctx.rootFolder, folders: [parent] }],
      }
      ctx.ProjectLocator.promises.findElement
        .withArgs({
          project: newProject,
          element_id: ctx.candidate._id,
          type: 'folder',
        })
        .resolves({
          element: ctx.candidate,
          folder: parent,
          path: { fileSystem: ctx.guard.path },
        })
      ctx.ProjectMock.expects('findOneAndUpdate')
        .once()
        .withArgs(
          sinon.match({
            _id: ctx.project._id,
            version: 12,
            'rootFolder.0.folders.0._id': ctx.folder._id,
            'rootFolder.0.folders.0.docs.name': { $ne: ctx.candidate.name },
            'rootFolder.0.folders.0.fileRefs.name': { $ne: ctx.candidate.name },
            'rootFolder.0.folders.0.folders.name': { $ne: ctx.candidate.name },
          }),
          {
            $push: { 'rootFolder.0.folders.0.folders': ctx.candidate },
            $inc: { version: 1 },
            $set: { lastUpdated: new Date(), lastUpdatedBy: ctx.userId },
          },
          { new: true, maxTimeMS: 3000, writeConcern: { w: 'majority' } }
        )
        .chain('exec')
        .callsFake(async () => {
          expect(
            ctx.guard.authorizeStructureWrite
          ).to.have.been.calledWithExactly(10_000, {
            action: 'add-folder',
            structureVersionBefore: 12,
            entityType: 'folder',
            entityId: String(ctx.candidate._id),
            parentFolderId: String(ctx.folder._id),
            path: ctx.guard.path,
          })
          return newProject
        })
      const result = await ctx.runGuardedFolderAdd()
      expect(String(result.folder._id)).to.equal(String(ctx.candidate._id))
      expect(String(result.parentFolderId)).to.equal(ctx.guard.folderId)
      ctx.ProjectMock.verify()
    })

    it('creates a top-level folder only under the exact explicit root identity', async function (ctx) {
      ctx.rootFolderPath.fileSystem = ''
      ctx.guard.path = '/new-folder'
      ctx.guard.folderId = String(ctx.rootFolder._id)
      const parent = {
        ...ctx.rootFolder,
        folders: [...ctx.rootFolder.folders, ctx.candidate],
      }
      const newProject = { ...ctx.project, version: 13, rootFolder: [parent] }
      ctx.ProjectLocator.promises.findElement
        .withArgs({
          project: newProject,
          element_id: ctx.candidate._id,
          type: 'folder',
        })
        .resolves({
          element: ctx.candidate,
          folder: parent,
          path: { fileSystem: ctx.guard.path },
        })
      ctx.ProjectMock.expects('findOneAndUpdate')
        .once()
        .withArgs(
          sinon.match({ version: 12, 'rootFolder.0._id': ctx.rootFolder._id }),
          sinon.match({ $push: { 'rootFolder.0.folders': ctx.candidate } }),
          sinon.match({ writeConcern: { w: 'majority' } })
        )
        .chain('exec')
        .resolves(newProject)
      await ctx.subject.promises.addFolder(
        ctx.project._id,
        ctx.rootFolder._id,
        ctx.candidate.name,
        ctx.userId,
        ctx.guard
      )
      expect(ctx.guard.authorizeStructureWrite).to.have.been.calledWithExactly(
        10_000,
        {
          action: 'add-folder',
          structureVersionBefore: 12,
          entityType: 'folder',
          entityId: String(ctx.candidate._id),
          parentFolderId: ctx.guard.folderId,
          path: ctx.guard.path,
        }
      )
      ctx.ProjectMock.verify()
    })

    it('rejects changed parent, path or case alias without authority or a write', async function (ctx) {
      const original = ctx.guard
      ctx.ProjectMock.expects('findOneAndUpdate').never()
      for (const changed of [
        { folderId: String(new ObjectId()) },
        { path: '/test-folder/missing/new-folder' },
      ]) {
        ctx.guard = { ...original, ...changed }
        await assert.rejects(ctx.runGuardedFolderAdd(), /guarded structural/i)
      }
      ctx.guard = original
      ctx.folder.folders.push({ _id: new ObjectId(), name: 'NEW-FOLDER' })
      await assert.rejects(ctx.runGuardedFolderAdd(), /guarded structural/i)
      expect(original.authorizeStructureWrite).not.to.have.been.called
      ctx.ProjectMock.verify()
    })

    it('denies the final conditional folder publication before writing', async function (ctx) {
      ctx.guard.authorizeStructureWrite.rejects(new Error('authority denied'))
      ctx.ProjectMock.expects('findOneAndUpdate').never()
      await assert.rejects(ctx.runGuardedFolderAdd(), /authority denied/)
      ctx.ProjectMock.verify()
    })

    it('does not retry after an unconfirmed majority publication', async function (ctx) {
      ctx.ProjectMock.expects('findOneAndUpdate')
        .once()
        .chain('exec')
        .resolves(null)
      await assert.rejects(ctx.runGuardedFolderAdd(), /guarded structural/i)
      expect(ctx.guard.authorizeStructureWrite.calledOnce).to.equal(true)
      ctx.ProjectMock.verify()
    })
  })

  describe('addFolder', function () {
    beforeEach(async function (ctx) {
      const userId = new ObjectId().toString()
      const folderName = 'New folder'
      ctx.FolderModel.withArgs({ name: folderName }).returns({
        _id: new ObjectId(),
        name: folderName,
      })
      ctx.ProjectMock.expects('findOneAndUpdate')
        .withArgs(
          {
            _id: ctx.project._id,
            'rootFolder.0.folders.0': { $exists: true },
          },
          {
            $push: {
              'rootFolder.0.folders.0.folders': sinon.match({
                name: folderName,
              }),
            },
            $inc: { version: 1 },
            $set: { lastUpdated: new Date(), lastUpdatedBy: userId },
          }
        )
        .chain('exec')
        .resolves(ctx.project)
      await ctx.subject.promises.addFolder(
        ctx.project._id,
        ctx.folder._id,
        folderName,
        userId
      )
    })

    it('adds the folder in Mongo', function (ctx) {
      ctx.ProjectMock.verify()
    })
  })

  describe('guarded binary replacement', function () {
    beforeEach(function (ctx) {
      ctx.project.version = 12
      ctx.file.name = 'something.png'
      ctx.file.rev = 4
      ctx.file.hash = 'a'.repeat(40)
      delete ctx.file.linkedFileData
      ctx.candidate = {
        _id: new ObjectId(),
        name: ctx.file.name,
        rev: 0,
        hash: 'b'.repeat(40),
      }
      ctx.guard = {
        replace: true,
        path: ctx.filePath.fileSystem,
        fileId: String(ctx.file._id),
        parentFolderId: String(ctx.rootFolder._id),
        rev: ctx.file.rev,
        oldContentHash: ctx.file.hash,
        newContentHash: ctx.candidate.hash,
        authorizeStructureWrite: sinon.stub().resolves(),
      }
      ctx.userId = new ObjectId()
      ctx.runReplacement = () =>
        ctx.subject.promises.replaceFileWithNew(
          ctx.project._id,
          ctx.file._id,
          ctx.candidate,
          ctx.userId,
          ctx.guard
        )
    })

    it('conditionally swaps the ordinary candidate identity, rev and actual hash in one majority write', async function (ctx) {
      const updated = { ...ctx.candidate, rev: 5 }
      const parent = { ...ctx.rootFolder, fileRefs: [updated] }
      const newProject = { ...ctx.project, version: 13, rootFolder: [parent] }
      ctx.ProjectLocator.findElementByMongoPath
        .withArgs(newProject, ctx.filePath.mongo)
        .returns(updated)
      ctx.ProjectLocator.promises.findElement
        .withArgs({
          project: newProject,
          element_id: ctx.candidate._id,
          type: 'file',
        })
        .resolves({ element: updated, folder: parent, path: ctx.filePath })
      ctx.ProjectMock.expects('findOneAndUpdate')
        .once()
        .withArgs(
          sinon.match({
            _id: ctx.project._id,
            version: 12,
            'rootFolder.0._id': ctx.rootFolder._id,
            'rootFolder.0.fileRefs.0._id': ctx.file._id,
            'rootFolder.0.fileRefs.0.name': ctx.file.name,
            'rootFolder.0.fileRefs.0.rev': 4,
            'rootFolder.0.fileRefs.0.hash': ctx.file.hash,
            'rootFolder.0.fileRefs.0.linkedFileData': null,
          }),
          sinon.match({
            $set: {
              'rootFolder.0.fileRefs.0._id': ctx.candidate._id,
              'rootFolder.0.fileRefs.0.hash': ctx.candidate.hash,
            },
            $inc: { version: 1, 'rootFolder.0.fileRefs.0.rev': 1 },
          }),
          { new: true, maxTimeMS: 3000, writeConcern: { w: 'majority' } }
        )
        .chain('exec')
        .callsFake(async () => {
          expect(
            ctx.guard.authorizeStructureWrite
          ).to.have.been.calledWithExactly(10_000, {
            action: 'replace-file',
            structureVersionBefore: 12,
            entityType: 'file',
            path: ctx.guard.path,
            replacedId: ctx.guard.fileId,
            entityId: String(ctx.candidate._id),
            parentFolderId: ctx.guard.parentFolderId,
            rev: 4,
            oldContentHash: ctx.file.hash,
            newContentHash: ctx.candidate.hash,
          })
          return newProject
        })
      const result = await ctx.runReplacement()
      expect(result.oldFileRef).to.equal(ctx.file)
      expect(result.newFileRef).to.equal(updated)
      ctx.ProjectMock.verify()
    })

    it('rejects drift of exact old/new hash, old revision, path or parent before authorization', async function (ctx) {
      ctx.ProjectMock.expects('findOneAndUpdate').never()
      const original = ctx.guard
      for (const changed of [
        { oldContentHash: 'c'.repeat(40) },
        { newContentHash: 'c'.repeat(40) },
        { rev: 5 },
        { path: '/other.png' },
        { parentFolderId: String(new ObjectId()) },
      ]) {
        ctx.guard = { ...original, ...changed }
        await assert.rejects(ctx.runReplacement(), /guarded structural/i)
      }
      ctx.guard = original
      ctx.file.linkedFileData = { provider: 'url' }
      await assert.rejects(ctx.runReplacement(), /guarded structural/i)
      expect(original.authorizeStructureWrite).not.to.have.been.called
      ctx.ProjectMock.verify()
    })

    it('does not publish a denied or unconfirmed replacement', async function (ctx) {
      ctx.guard.authorizeStructureWrite.rejects(new Error('authority denied'))
      ctx.ProjectMock.expects('findOneAndUpdate').never()
      await assert.rejects(ctx.runReplacement(), /authority denied/)
      ctx.ProjectMock.verify()
    })

    it('does not retry an unconfirmed guarded CAS', async function (ctx) {
      ctx.ProjectMock.expects('findOneAndUpdate')
        .once()
        .chain('exec')
        .resolves(null)
      await assert.rejects(ctx.runReplacement(), /guarded structural/i)
      expect(ctx.guard.authorizeStructureWrite.calledOnce).to.equal(true)
      ctx.ProjectMock.verify()
    })
  })

  describe('replaceFileWithNew', function () {
    beforeEach(async function (ctx) {
      const newFile = {
        _id: new ObjectId(),
        name: 'some-other-file.png',
        linkedFileData: { some: 'data' },
        hash: 'some-hash',
      }
      // Update the file in place
      ctx.ProjectMock.expects('findOneAndUpdate')
        .withArgs(
          {
            _id: ctx.project._id,
            'rootFolder.0.fileRefs.0': { $exists: true },
          },
          {
            $set: {
              'rootFolder.0.fileRefs.0._id': newFile._id,
              'rootFolder.0.fileRefs.0.created': sinon.match.date,
              'rootFolder.0.fileRefs.0.linkedFileData': newFile.linkedFileData,
              'rootFolder.0.fileRefs.0.hash': newFile.hash,
              lastUpdated: new Date(),
              lastUpdatedBy: 'userId',
            },
            $inc: {
              version: 1,
              'rootFolder.0.fileRefs.0.rev': 1,
            },
          }
        )
        .chain('exec')
        .resolves(ctx.project)
      ctx.ProjectLocator.findElementByMongoPath
        .withArgs(ctx.project, 'rootFolder.0.fileRefs.0')
        .returns(newFile)
      await ctx.subject.promises.replaceFileWithNew(
        ctx.project._id,
        ctx.file._id,
        newFile,
        'userId'
      )
    })

    it('updates the database', function (ctx) {
      ctx.ProjectMock.verify()
    })
  })

  describe('mkdirp', function () {
    describe('when the path is just a slash', function () {
      beforeEach(async function (ctx) {
        ctx.result = await ctx.subject.promises.mkdirp(ctx.project._id, '/')
      })

      it('should return the root folder', function (ctx) {
        expect(ctx.result.folder).to.deep.equal(ctx.rootFolder)
      })

      it('should not report a parent folder', function (ctx) {
        expect(ctx.result.folder.parentFolder_id).not.to.exist
      })

      it('should not return new folders', function (ctx) {
        expect(ctx.result.newFolders).to.have.length(0)
      })
    })

    describe('when the folder already exists', function () {
      beforeEach(async function (ctx) {
        ctx.result = await ctx.subject.promises.mkdirp(
          ctx.project._id,
          '/test-folder'
        )
      })

      it('should return the existing folder', function (ctx) {
        expect(ctx.result.folder).to.deep.equal(ctx.folder)
      })

      it('should report the parent folder', function (ctx) {
        expect(ctx.result.folder.parentFolder_id).to.equal(ctx.rootFolder._id)
      })

      it('should not return new folders', function (ctx) {
        expect(ctx.result.newFolders).to.have.length(0)
      })
    })

    describe('when the path is a new folder at the top level', function () {
      beforeEach(async function (ctx) {
        const userId = new ObjectId().toString()
        ctx.newFolder = { _id: new ObjectId(), name: 'new-folder' }
        ctx.FolderModel.returns(ctx.newFolder)
        ctx.exactCaseMatch = false
        ctx.ProjectMock.expects('findOneAndUpdate')
          .withArgs(
            { _id: ctx.project._id, 'rootFolder.0': { $exists: true } },
            {
              $push: { 'rootFolder.0.folders': ctx.newFolder },
              $inc: { version: 1 },
              $set: { lastUpdated: new Date(), lastUpdatedBy: userId },
            }
          )
          .chain('exec')
          .resolves(ctx.project)
        ctx.result = await ctx.subject.promises.mkdirp(
          ctx.project._id,
          '/new-folder/',
          userId,
          { exactCaseMatch: ctx.exactCaseMatch }
        )
      })
      it('should update the database', function (ctx) {
        ctx.ProjectMock.verify()
      })

      it('should make just one folder', function (ctx) {
        expect(ctx.result.newFolders).to.have.length(1)
      })

      it('should return the new folder', function (ctx) {
        expect(ctx.result.folder.name).to.equal('new-folder')
      })

      it('should return the parent folder', function (ctx) {
        expect(ctx.result.folder.parentFolder_id).to.equal(ctx.rootFolder._id)
      })

      it('should pass the exactCaseMatch option to ProjectLocator', function (ctx) {
        expect(
          ctx.ProjectLocator.promises.findElementByPath
        ).to.have.been.calledWithMatch({ exactCaseMatch: ctx.exactCaseMatch })
      })
    })

    describe('adding a subfolder', function () {
      beforeEach(async function (ctx) {
        const userId = new ObjectId().toString()
        ctx.newFolder = { _id: new ObjectId(), name: 'new-folder' }
        ctx.FolderModel.returns(ctx.newFolder)
        ctx.ProjectMock.expects('findOneAndUpdate')
          .withArgs(
            {
              _id: ctx.project._id,
              'rootFolder.0.folders.0': { $exists: true },
            },
            {
              $push: {
                'rootFolder.0.folders.0.folders': sinon.match({
                  name: 'new-folder',
                }),
              },
              $inc: { version: 1 },
              $set: { lastUpdated: new Date(), lastUpdatedBy: userId },
            }
          )
          .chain('exec')
          .resolves(ctx.project)
        ctx.result = await ctx.subject.promises.mkdirp(
          ctx.project._id,
          '/test-folder/new-folder',
          userId
        )
      })

      it('should update the database', function (ctx) {
        ctx.ProjectMock.verify()
      })

      it('should create one folder', function (ctx) {
        expect(ctx.result.newFolders).to.have.length(1)
      })

      it('should return the new folder', function (ctx) {
        expect(ctx.result.folder.name).to.equal('new-folder')
      })

      it('should return the parent folder', function (ctx) {
        expect(ctx.result.folder.parentFolder_id).to.equal(ctx.folder._id)
      })
    })

    describe('when mutliple folders are missing', async function () {
      let userId
      beforeEach(function (ctx) {
        userId = new ObjectId().toString()
        ctx.folder1 = { _id: new ObjectId(), name: 'folder1' }
        ctx.folder1Path = {
          fileSystem: '/test-folder/folder1',
          mongo: 'rootFolder.0.folders.0.folders.0',
        }
        ctx.folder2 = { _id: new ObjectId(), name: 'folder2' }
        ctx.folder2Path = {
          fileSystem: '/test-folder/folder1/folder2',
          mongo: 'rootFolder.0.folders.0.folders.0.folders.0',
        }
        ctx.FolderModel.onFirstCall().returns(ctx.folder1)
        ctx.FolderModel.onSecondCall().returns(ctx.folder2)
        ctx.ProjectLocator.promises.findElement
          .withArgs({
            project: ctx.project,
            element_id: ctx.folder1._id,
            type: 'folder',
          })
          .resolves({
            element: ctx.folder1,
            path: ctx.folder1Path,
          })
        ctx.ProjectLocator.promises.findElement
          .withArgs({
            project: ctx.project,
            element_id: ctx.folder2._id,
            type: 'folder',
          })
          .resolves({
            element: ctx.folder2,
            path: ctx.folder2Path,
          })
        ctx.ProjectMock.expects('findOneAndUpdate')
          .withArgs(
            {
              _id: ctx.project._id,
              'rootFolder.0.folders.0': { $exists: true },
            },
            {
              $push: {
                'rootFolder.0.folders.0.folders': sinon.match({
                  name: 'folder1',
                }),
              },
              $inc: { version: 1 },
              $set: { lastUpdated: new Date(), lastUpdatedBy: userId },
            }
          )
          .chain('exec')
          .resolves(ctx.project)
        ctx.ProjectMock.expects('findOneAndUpdate')
          .withArgs(
            {
              _id: ctx.project._id,
              'rootFolder.0.folders.0.folders.0': { $exists: true },
            },
            {
              $push: {
                'rootFolder.0.folders.0.folders.0.folders': sinon.match({
                  name: 'folder2',
                }),
              },
              $inc: { version: 1 },
              $set: { lastUpdated: new Date(), lastUpdatedBy: userId },
            }
          )
          .chain('exec')
          .resolves(ctx.project)
      })
      ;[
        {
          description: 'without a trailing slash',
          path: '/test-folder/folder1/folder2',
        },
        {
          description: 'with a trailing slash',
          path: '/test-folder/folder1/folder2/',
        },
      ].forEach(({ description, path }) => {
        describe(description, function () {
          beforeEach(async function (ctx) {
            ctx.result = await ctx.subject.promises.mkdirp(
              ctx.project._id,
              path,
              userId
            )
          })

          it('should update the database', function (ctx) {
            ctx.ProjectMock.verify()
          })

          it('should add multiple folders', function (ctx) {
            const newFolders = ctx.result.newFolders
            expect(newFolders).to.have.length(2)
            expect(newFolders[0].name).to.equal('folder1')
            expect(newFolders[1].name).to.equal('folder2')
          })

          it('should return the last folder', function (ctx) {
            expect(ctx.result.folder.name).to.equal('folder2')
          })

          it('should return the parent folder', function (ctx) {
            expect(ctx.result.folder.parentFolder_id).to.equal(ctx.folder1._id)
          })
        })
      })
    })
  })

  describe('moveEntity', function () {
    describe('moving a doc into a different folder', function () {
      beforeEach(async function (ctx) {
        const userId = new ObjectId().toString()
        ctx.pathAfterMove = {
          fileSystem: '/somewhere/else.txt',
        }
        ctx.oldDocs = ['old-doc']
        ctx.oldFiles = ['old-file']
        ctx.newDocs = ['new-doc']
        ctx.newFiles = ['new-file']

        ctx.ProjectEntityHandler.getAllEntitiesFromProject
          .onFirstCall()
          .returns({ docs: ctx.oldDocs, files: ctx.oldFiles })
        ctx.ProjectEntityHandler.getAllEntitiesFromProject
          .onSecondCall()
          .returns({ docs: ctx.newDocs, files: ctx.newFiles })

        ctx.ProjectMock.expects('findOneAndUpdate')
          .withArgs(
            {
              _id: ctx.project._id,
              'rootFolder.0.folders.0': { $exists: true },
            },
            {
              $push: { 'rootFolder.0.folders.0.docs': ctx.doc },
              $inc: { version: 1 },
              $set: { lastUpdated: new Date(), lastUpdatedBy: userId },
            }
          )
          .chain('exec')
          .resolves(ctx.project)
        ctx.ProjectMock.expects('findOneAndUpdate')
          .withArgs(
            { _id: ctx.project._id },
            {
              $pull: { 'rootFolder.0.docs': { _id: ctx.doc._id } },
              $inc: { version: 1 },
              $set: { lastUpdated: new Date(), lastUpdatedBy: userId },
            }
          )
          .chain('exec')
          .resolves(ctx.project)
        ctx.result = await ctx.subject.promises.moveEntity(
          ctx.project._id,
          ctx.doc._id,
          ctx.folder._id,
          'doc',
          userId
        )
      })

      it('should update the database', function (ctx) {
        ctx.ProjectMock.verify()
      })

      it('should report what changed', function (ctx) {
        expect(ctx.result).to.deep.equal({
          project: ctx.project,
          startPath: '/test-doc.txt',
          endPath: '/test-folder/test-doc.txt',
          rev: ctx.doc.rev,
          changes: {
            oldDocs: ctx.oldDocs,
            newDocs: ctx.newDocs,
            oldFiles: ctx.oldFiles,
            newFiles: ctx.newFiles,
            newProject: ctx.project,
          },
        })
      })
    })

    describe('when moving a folder inside itself', function () {
      it('throws an error', async function (ctx) {
        await expect(
          ctx.subject.promises.moveEntity(
            ctx.project._id,
            ctx.folder._id,
            ctx.folder._id,
            'folder'
          )
        ).to.be.rejectedWith(Errors.InvalidNameError)
      })
    })

    describe('when moving a folder to a subfolder of itself', function () {
      it('throws an error', async function (ctx) {
        await expect(
          ctx.subject.promises.moveEntity(
            ctx.project._id,
            ctx.folder._id,
            ctx.subfolder._id,
            'folder'
          )
        ).to.be.rejectedWith(Errors.InvalidNameError)
      })
    })

    describe('when moving a folder to a subfolder which starts with the same characters', function () {
      it('does not throw an error', async function (ctx) {
        await expect(
          ctx.subject.promises.moveEntity(
            ctx.project._id,
            ctx.folder._id,
            ctx.notSubfolder._id,
            'folder'
          )
        ).not.to.be.rejectedWith(Errors.InvalidNameError)
      })
    })
  })

  describe('deleteEntity', function () {
    beforeEach(async function (ctx) {
      const userId = new ObjectId().toString()
      ctx.ProjectMock.expects('findOneAndUpdate')
        .withArgs(
          { _id: ctx.project._id },
          {
            $pull: { 'rootFolder.0.docs': { _id: ctx.doc._id } },
            $inc: { version: 1 },
            $set: { lastUpdated: new Date(), lastUpdatedBy: userId },
          }
        )
        .chain('exec')
        .resolves(ctx.project)
      await ctx.subject.promises.deleteEntity(
        ctx.project._id,
        ctx.doc._id,
        'doc',
        userId
      )
    })

    it('should update the database', function (ctx) {
      ctx.ProjectMock.verify()
    })
  })

  describe('renameEntity', function () {
    describe('happy path', function () {
      beforeEach(async function (ctx) {
        const userId = new ObjectId().toString()
        ctx.newName = 'new.tex'
        ctx.oldDocs = ['old-doc']
        ctx.oldFiles = ['old-file']
        ctx.newDocs = ['new-doc']
        ctx.newFiles = ['new-file']

        ctx.ProjectEntityHandler.getAllEntitiesFromProject
          .onFirstCall()
          .returns({ docs: ctx.oldDocs, files: ctx.oldFiles })
        ctx.ProjectEntityHandler.getAllEntitiesFromProject
          .onSecondCall()
          .returns({ docs: ctx.newDocs, files: ctx.newFiles })

        ctx.ProjectMock.expects('findOneAndUpdate')
          .withArgs(
            { _id: ctx.project._id, 'rootFolder.0.docs.0': { $exists: true } },
            {
              $set: {
                'rootFolder.0.docs.0.name': ctx.newName,
                lastUpdated: new Date(),
                lastUpdatedBy: userId,
              },
              $inc: { version: 1 },
            }
          )
          .chain('exec')
          .resolves(ctx.project)
        ctx.result = await ctx.subject.promises.renameEntity(
          ctx.project._id,
          ctx.doc._id,
          'doc',
          ctx.newName,
          userId
        )
      })

      it('should update the database', function (ctx) {
        ctx.ProjectMock.verify()
      })

      it('returns info', function (ctx) {
        expect(ctx.result).to.deep.equal({
          project: ctx.project,
          startPath: '/test-doc.txt',
          endPath: '/new.tex',
          rev: ctx.doc.rev,
          changes: {
            oldDocs: ctx.oldDocs,
            newDocs: ctx.newDocs,
            oldFiles: ctx.oldFiles,
            newFiles: ctx.newFiles,
            newProject: ctx.project,
          },
        })
      })
    })

    describe('name already exists', function () {
      it('should throw an error', async function (ctx) {
        await expect(
          ctx.subject.promises.renameEntity(
            ctx.project._id,
            ctx.doc._id,
            'doc',
            ctx.folder.name
          )
        ).to.be.rejectedWith(Errors.DuplicateNameError)
      })
    })
  })

  describe('_putElement', function () {
    describe('updating the project', function () {
      describe('when the parent folder is given', function () {
        let userId
        beforeEach(function (ctx) {
          userId = new ObjectId().toString()
          ctx.newFile = { _id: new ObjectId(), name: 'new file.png' }
          ctx.ProjectMock.expects('findOneAndUpdate')
            .withArgs(
              {
                _id: ctx.project._id,
                'rootFolder.0.folders.0': { $exists: true },
              },
              {
                $push: { 'rootFolder.0.folders.0.fileRefs': ctx.newFile },
                $inc: { version: 1 },
                $set: { lastUpdated: new Date(), lastUpdatedBy: userId },
              }
            )
            .chain('exec')
            .resolves(ctx.project)
        })

        it('should update the database', async function (ctx) {
          await ctx.subject.promises._putElement(
            ctx.project,
            ctx.folder._id,
            ctx.newFile,
            'files',
            userId
          )
          ctx.ProjectMock.verify()
        })

        it('should add an s onto the type if not included', async function (ctx) {
          await ctx.subject.promises._putElement(
            ctx.project,
            ctx.folder._id,
            ctx.newFile,
            'file',
            userId
          )
          ctx.ProjectMock.verify()
        })
      })

      describe('error cases', function () {
        it('should throw an error if element is null', async function (ctx) {
          await expect(
            ctx.subject.promises._putElement(
              ctx.project,
              ctx.folder._id,
              null,
              'file'
            )
          ).to.be.rejected
        })

        it('should error if the element has no _id', async function (ctx) {
          const file = { name: 'something' }
          await expect(
            ctx.subject.promises._putElement(
              ctx.project,
              ctx.folder._id,
              file,
              'file'
            )
          ).to.be.rejected
        })

        it('should error if element name contains invalid characters', async function (ctx) {
          const file = { _id: new ObjectId(), name: 'something*bad' }
          await expect(
            ctx.subject.promises._putElement(
              ctx.project,
              ctx.folder._id,
              file,
              'file'
            )
          ).to.be.rejected
        })

        it('should error if element name is too long', async function (ctx) {
          const file = {
            _id: new ObjectId(),
            name: 'long-'.repeat(1000) + 'something',
          }
          await expect(
            ctx.subject.promises._putElement(
              ctx.project,
              ctx.folder._id,
              file,
              'file'
            )
          ).to.be.rejectedWith(Errors.InvalidNameError)
        })

        it('should error if the folder name is too long', async function (ctx) {
          const file = {
            _id: new ObjectId(),
            name: 'something',
          }
          ctx.ProjectLocator.promises.findElement
            .withArgs({
              project: ctx.project,
              element_id: ctx.folder._id,
              type: 'folder',
            })
            .resolves({
              element: ctx.folder,
              path: { fileSystem: 'subdir/'.repeat(1000) + 'foo' },
            })
          await expect(
            ctx.subject.promises._putElement(
              ctx.project,
              ctx.folder._id,
              file,
              'file'
            )
          ).to.be.rejectedWith(Errors.InvalidNameError)
        })
        ;['file', 'doc', 'folder'].forEach(entityType => {
          it(`should error if a ${entityType} already exists with the same name`, async function (ctx) {
            const file = {
              _id: new ObjectId(),
              name: ctx[entityType].name,
            }
            await expect(
              ctx.subject.promises._putElement(ctx.project, null, file, 'file')
            ).to.be.rejectedWith(Errors.DuplicateNameError)
          })
        })
      })
    })

    describe('when the parent folder is not given', function () {
      it('should default to root folder insert', async function (ctx) {
        const userId = new ObjectId().toString()
        ctx.newFile = { _id: new ObjectId(), name: 'new file.png' }
        ctx.ProjectMock.expects('findOneAndUpdate')
          .withArgs(
            { _id: ctx.project._id, 'rootFolder.0': { $exists: true } },
            {
              $push: { 'rootFolder.0.fileRefs': ctx.newFile },
              $inc: { version: 1 },
              $set: { lastUpdated: new Date(), lastUpdatedBy: userId },
            }
          )
          .chain('exec')
          .resolves(ctx.project)
        await ctx.subject.promises._putElement(
          ctx.project,
          ctx.rootFolder._id,
          ctx.newFile,
          'file',
          userId
        )
      })
    })
  })

  describe('createNewFolderStructure', function () {
    beforeEach(function (ctx) {
      ctx.mockRootFolder = 'MOCK_ROOT_FOLDER'
      ctx.docUploads = ['MOCK_DOC_UPLOAD']
      ctx.fileUploads = ['MOCK_FILE_UPLOAD']
      ctx.FolderStructureBuilder.buildFolderStructure
        .withArgs(ctx.docUploads, ctx.fileUploads)
        .returns(ctx.mockRootFolder)
      ctx.updateExpectation = ctx.ProjectMock.expects('findOneAndUpdate')
        .withArgs(
          {
            _id: ctx.project._id,
            'rootFolder.0.folders.0': { $exists: false },
            'rootFolder.0.docs.0': { $exists: false },
            'rootFolder.0.files.0': { $exists: false },
          },
          { $set: { rootFolder: [ctx.mockRootFolder] }, $inc: { version: 1 } },
          { new: true, lean: true, fields: { version: 1 } }
        )
        .chain('exec')
    })

    describe('happy path', function () {
      beforeEach(async function (ctx) {
        ctx.updateExpectation.resolves({ version: 1 })
        await ctx.subject.promises.createNewFolderStructure(
          ctx.project._id,
          ctx.docUploads,
          ctx.fileUploads
        )
      })

      it('updates the database', function (ctx) {
        ctx.ProjectMock.verify()
      })
    })

    describe("when the update doesn't find a matching document", function () {
      beforeEach(async function (ctx) {
        ctx.updateExpectation.resolves(null)
      })

      it('throws an error', async function (ctx) {
        await expect(
          ctx.subject.promises.createNewFolderStructure(
            ctx.project._id,
            ctx.docUploads,
            ctx.fileUploads
          )
        ).to.be.rejected
      })
    })
  })

  describe('replaceDocWithFile', function () {
    it('should simultaneously remove the doc and add the file', async function (ctx) {
      const userId = new ObjectId().toString()
      ctx.ProjectMock.expects('findOneAndUpdate')
        .withArgs(
          { _id: ctx.project._id, 'rootFolder.0': { $exists: true } },
          {
            $pull: { 'rootFolder.0.docs': { _id: ctx.doc._id } },
            $push: { 'rootFolder.0.fileRefs': ctx.file },
            $inc: { version: 1 },
            $set: { lastUpdated: new Date(), lastUpdatedBy: userId },
          },
          { new: true }
        )
        .chain('exec')
        .resolves(ctx.project)
      await ctx.subject.promises.replaceDocWithFile(
        ctx.project._id,
        ctx.doc._id,
        ctx.file,
        userId
      )
      ctx.ProjectMock.verify()
    })
  })

  describe('replaceFileWithDoc', function () {
    it('should simultaneously remove the file and add the doc', async function (ctx) {
      const userId = new ObjectId().toString()
      ctx.ProjectMock.expects('findOneAndUpdate')
        .withArgs(
          { _id: ctx.project._id, 'rootFolder.0': { $exists: true } },
          {
            $pull: { 'rootFolder.0.fileRefs': { _id: ctx.file._id } },
            $push: { 'rootFolder.0.docs': ctx.doc },
            $inc: { version: 1 },
            $set: { lastUpdated: new Date(), lastUpdatedBy: userId },
          },
          { new: true }
        )
        .chain('exec')
        .resolves(ctx.project)
      await ctx.subject.promises.replaceFileWithDoc(
        ctx.project._id,
        ctx.file._id,
        ctx.doc,
        userId
      )
      ctx.ProjectMock.verify()
    })
  })
})

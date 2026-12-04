import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import sinon from 'sinon'
import { Writable } from 'node:stream'
import mongodb from 'mongodb-legacy'
import { blobHashFromString } from 'overleaf-editor-core/lib/blob_utils.js'

const { ObjectId } = mongodb

const MODULE_PATH =
  '../../../../app/src/Features/ThirdPartyDataStore/UpdateMerger.mjs'

describe('UpdateMerger :', function () {
  beforeEach(async function (ctx) {
    ctx.projectId = 'project_id_here'
    ctx.userId = 'mock-user-id'
    ctx.randomUUID = 'random-uuid'
    ctx.dumpPath = '/dump'

    ctx.docPath = ctx.newDocPath = '/folder/doc.tex'
    ctx.filePath = ctx.newFilePath = '/folder/file.png'

    ctx.existingDocPath = '/folder/other.tex'
    ctx.existingFilePath = '/folder/fig1.pdf'

    ctx.linkedFileData = { provider: 'url' }

    ctx.existingDocs = [{ path: '/main.tex' }, { path: '/folder/other.tex' }]
    ctx.existingFiles = [{ path: '/figure.pdf' }, { path: '/folder/fig1.pdf' }]

    ctx.fsPath = `${ctx.dumpPath}/${ctx.projectId}_${ctx.randomUUID}_update-merger`
    ctx.fileContents = `\\documentclass{article}
\\usepackage[utf8]{inputenc}

\\title{42}
\\author{Jane Doe}
\\date{June 2011}`
    ctx.docLines = ctx.fileContents.split('\n')
    ctx.source = 'dropbox'
    ctx.updateRequest = new Writable()
    ctx.writeStream = new Writable()

    ctx.fsPromises = {
      unlink: sinon.stub().resolves(),
      readFile: sinon.stub().withArgs(ctx.fsPath).resolves(ctx.fileContents),
      mkdir: sinon.stub().resolves(),
    }

    ctx.fs = {
      createWriteStream: sinon.stub().returns(ctx.writeStream),
    }

    ctx.doc = {
      _id: new ObjectId(),
      rev: 2,
    }

    ctx.file = {
      _id: new ObjectId(),
      rev: 6,
    }

    ctx.folder = {
      _id: new ObjectId(),
    }

    ctx.EditorController = {
      promises: {
        deleteEntityWithPath: sinon.stub().resolves(new ObjectId()),
        moveEntity: sinon.stub().resolves(),
        addFolder: sinon.stub().resolves(),
        renameEntity: sinon.stub().resolves(),
        upsertDocWithPath: sinon
          .stub()
          .resolves({ doc: ctx.doc, folder: ctx.folder }),
        upsertFileWithPath: sinon
          .stub()
          .resolves({ file: ctx.file, folder: ctx.folder }),
      },
    }

    ctx.FileTypeManager = {
      promises: {
        getType: sinon.stub(),
      },
    }

    ctx.crypto = {
      randomUUID: sinon.stub().returns(ctx.randomUUID),
    }

    ctx.ProjectEntityHandler = {
      promises: {
        getAllEntities: sinon.stub().resolves({
          docs: ctx.existingDocs,
          files: ctx.existingFiles,
        }),
      },
    }

    ctx.Settings = { path: { dumpFolder: ctx.dumpPath } }

    ctx.stream = { pipeline: sinon.stub().resolves() }

    vi.doMock('fs/promises', () => ({
      default: ctx.fsPromises,
    }))

    vi.doMock('fs', () => ({
      default: ctx.fs,
    }))

    vi.doMock('../../../../app/src/Features/Editor/EditorController', () => ({
      default: ctx.EditorController,
    }))

    vi.doMock('../../../../app/src/Features/Uploads/FileTypeManager', () => ({
      default: ctx.FileTypeManager,
    }))

    vi.doMock(
      '../../../../app/src/Features/Project/ProjectEntityHandler',
      () => ({
        default: ctx.ProjectEntityHandler,
      })
    )

    vi.doMock('@overleaf/settings', () => ({
      default: ctx.Settings,
    }))

    vi.doMock('stream/promises', () => ({
      pipeline: ctx.stream.pipeline,
    }))

    vi.doMock('crypto', () => ({
      default: ctx.crypto,
    }))

    ctx.UpdateMerger = (await import(MODULE_PATH)).default
  })

  describe('guarded GitHub writes', function () {
    it('returns a guarded binary replacement actual new identity, rev and hash', async function (ctx) {
      ctx.file.hash = 'b'.repeat(40)
      ctx.file.rev = 5
      const guard = {
        replace: true,
        path: ctx.existingFilePath,
        fileId: String(new ObjectId()),
        parentFolderId: String(ctx.folder._id),
        rev: 4,
        oldContentHash: 'a'.repeat(40),
        newContentHash: ctx.file.hash,
        authorizeStructureWrite: sinon.stub().resolves(),
      }
      ctx.FileTypeManager.promises.getType.resolves({
        binary: true,
        encoding: 'binary',
      })
      const result = await ctx.UpdateMerger.promises._mergeUpdate(
        ctx.userId,
        ctx.projectId,
        ctx.existingFilePath,
        ctx.fsPath,
        'github',
        guard
      )
      expect(
        ctx.EditorController.promises.upsertFileWithPath
      ).to.have.been.calledWithExactly(
        ctx.projectId,
        ctx.existingFilePath,
        ctx.fsPath,
        null,
        'github',
        ctx.userId,
        guard
      )
      expect(result).to.deep.equal({
        projectId: ctx.projectId,
        entityType: 'file',
        entityId: ctx.file._id,
        rev: 5,
        folderId: ctx.folder._id,
        contentHash: ctx.file.hash,
      })
      expect(guard.authorizeStructureWrite).not.to.have.been.called
    })

    it('creates exactly one guarded folder through the ordinary addFolder adapter', async function (ctx) {
      const guard = {
        vacant: true,
        path: '/folder/new-folder',
        folderId: String(ctx.folder._id),
        authorizeStructureWrite: sinon.stub().resolves(),
      }
      ctx.EditorController.promises.addFolder.resolves(ctx.folder)
      const result = await ctx.UpdateMerger.promises.createGuardedFolder(
        ctx.userId,
        ctx.projectId,
        'github',
        guard
      )
      expect(
        ctx.EditorController.promises.addFolder
      ).to.have.been.calledWithExactly(
        ctx.projectId,
        guard.folderId,
        'new-folder',
        'github',
        ctx.userId,
        guard
      )
      expect(result).to.equal(ctx.folder)
      expect(guard.authorizeStructureWrite).not.to.have.been.called
      await assert.rejects(
        ctx.UpdateMerger.promises.createGuardedFolder(
          ctx.userId,
          ctx.projectId,
          'editor',
          guard
        ),
        /guarded structural/i
      )
    })

    it('uses ordinary rename or move with an exact guarded leaf without authorizing prematurely', async function (ctx) {
      const guard = {
        sourcePath: '/folder/a.tex',
        path: '/folder/b.tex',
        entityType: 'doc',
        entityId: String(ctx.doc._id),
        sourceParentFolderId: String(ctx.folder._id),
        parentFolderId: String(ctx.folder._id),
        versionOrRev: 1,
        contentHash: 'a'.repeat(40),
        authorizeStructureWrite: sinon.stub().resolves(),
      }
      await ctx.UpdateMerger.promises.moveUpdate(
        ctx.userId,
        ctx.projectId,
        'github',
        guard
      )
      expect(
        ctx.EditorController.promises.renameEntity
      ).to.have.been.calledWithExactly(
        ctx.projectId,
        guard.entityId,
        'doc',
        'b.tex',
        ctx.userId,
        'github',
        guard
      )
      const crossParent = {
        ...guard,
        path: '/other/b.tex',
        parentFolderId: String(new ObjectId()),
      }
      await ctx.UpdateMerger.promises.moveUpdate(
        ctx.userId,
        ctx.projectId,
        'github',
        crossParent
      )
      expect(
        ctx.EditorController.promises.moveEntity
      ).to.have.been.calledWithExactly(
        ctx.projectId,
        guard.entityId,
        crossParent.parentFolderId,
        'doc',
        ctx.userId,
        'github',
        crossParent
      )
      expect(guard.authorizeStructureWrite).not.to.have.been.called
      await assert.rejects(
        ctx.UpdateMerger.promises.moveUpdate(
          ctx.userId,
          ctx.projectId,
          'editor',
          guard
        ),
        /guarded structural/i
      )
    })

    it('forwards the exact guarded vacancy without authorizing before publication', async function (ctx) {
      const authorizeStructureWrite = sinon.stub().resolves()
      const expected = {
        vacant: true,
        path: ctx.docPath,
        folderId: ctx.folder._id.toString(),
        authorizeStructureWrite,
      }
      ctx.FileTypeManager.promises.getType.resolves({
        binary: false,
        encoding: 'utf-8',
      })
      await ctx.UpdateMerger.promises._mergeUpdate(
        ctx.userId,
        ctx.projectId,
        ctx.docPath,
        ctx.fsPath,
        'github',
        expected
      )
      expect(
        ctx.EditorController.promises.upsertDocWithPath
      ).to.have.been.calledWithExactly(
        ctx.projectId,
        ctx.docPath,
        ctx.docLines,
        'github',
        ctx.userId,
        expected
      )
      expect(
        ctx.FileTypeManager.promises.getType
      ).to.have.been.calledWithExactly(ctx.docPath, ctx.fsPath, null)
      expect(authorizeStructureWrite).not.to.have.been.called
    })

    it('refuses a guarded file deletion passed as an ordinary update', async function (ctx) {
      const expected = {
        fileId: ctx.file._id.toString(),
        rev: ctx.file.rev,
        contentHash: 'a'.repeat(40),
        path: ctx.filePath,
        authorizeStructureWrite: sinon.stub().resolves(),
      }
      ctx.FileTypeManager.promises.getType.resolves({
        binary: true,
        encoding: null,
      })
      await assert.rejects(
        ctx.UpdateMerger.promises._mergeUpdate(
          ctx.userId,
          ctx.projectId,
          ctx.filePath,
          ctx.fsPath,
          'github',
          expected
        ),
        /guarded structural/i
      )
      expect(ctx.EditorController.promises.upsertFileWithPath).not.to.have.been
        .called
    })

    it('passes a guarded document retirement through the ordinary delete adapter without consuming authority', async function (ctx) {
      const authorizeStructureWrite = sinon.stub().resolves()
      const expected = {
        path: ctx.docPath,
        docId: ctx.doc._id.toString(),
        version: 0,
        operationId: '92788a13-507e-4311-b3fd-2fe27a554cf6',
        authorizeStructureWrite,
      }
      await ctx.UpdateMerger.promises.deleteUpdate(
        ctx.userId,
        ctx.projectId,
        ctx.docPath,
        'github',
        expected
      )
      expect(
        ctx.EditorController.promises.deleteEntityWithPath
      ).to.have.been.calledWithExactly(
        ctx.projectId,
        ctx.docPath,
        'github',
        ctx.userId,
        expected
      )
      expect(authorizeStructureWrite).not.to.have.been.called
      await assert.rejects(
        ctx.UpdateMerger.promises.deleteUpdate(
          ctx.userId,
          ctx.projectId,
          ctx.docPath,
          'github',
          { ...expected, operationId: 'not-a-ticket' }
        ),
        /guarded structural/i
      )
      expect(ctx.EditorController.promises.deleteEntityWithPath).to.have.been
        .calledOnce
    })

    it('preserves the guard through the text-file adapter', async function (ctx) {
      const expected = { docId: ctx.doc._id.toString(), version: 0 }
      ctx.FileTypeManager.promises.getType.resolves({
        binary: false,
        encoding: 'utf-8',
      })
      await ctx.UpdateMerger.promises._mergeUpdate(
        ctx.userId,
        ctx.projectId,
        ctx.docPath,
        ctx.fsPath,
        'github',
        expected
      )
      expect(
        ctx.EditorController.promises.upsertDocWithPath
      ).to.have.been.calledWithExactly(
        ctx.projectId,
        ctx.docPath,
        ctx.docLines,
        'github',
        ctx.userId,
        expected
      )
    })

    it('forwards dispatch authority for existing text documents only', async function (ctx) {
      const authorizeWrite = sinon.stub().resolves()
      const expected = {
        docId: ctx.doc._id.toString(),
        version: 0,
        authorizeWrite,
      }
      const args = [
        ctx.userId,
        ctx.projectId,
        ctx.docPath,
        ctx.fsPath,
        'github',
        expected,
      ]
      ctx.FileTypeManager.promises.getType.resolves({
        binary: false,
        encoding: 'utf-8',
      })
      await ctx.UpdateMerger.promises._mergeUpdate(...args)
      expect(
        ctx.EditorController.promises.upsertDocWithPath
      ).to.have.been.calledWithExactly(
        ctx.projectId,
        ctx.docPath,
        ctx.docLines,
        'github',
        ctx.userId,
        expected
      )
      expect(authorizeWrite).not.to.have.been.called

      ctx.FileTypeManager.promises.getType.resolves({
        binary: true,
        encoding: null,
      })
      await assert.rejects(
        ctx.UpdateMerger.promises._mergeUpdate(...args),
        /existing editable documents/
      )
      expect(ctx.EditorController.promises.upsertFileWithPath).not.to.have.been
        .called
    })

    it('refuses a mismatched V2 editable canonical hash before conditional publication', async function (ctx) {
      const authorizeWrite = sinon.stub().resolves()
      ctx.FileTypeManager.promises.getType.resolves({
        binary: false,
        encoding: 'utf-8',
      })
      const expected = {
        docId: ctx.doc._id.toString(),
        version: 0,
        authorizeWrite,
        expectedContentHash: 'a'.repeat(40),
      }
      const args = [
        ctx.userId,
        ctx.projectId,
        ctx.docPath,
        ctx.fsPath,
        'github',
      ]
      await assert.rejects(
        ctx.UpdateMerger.promises._mergeUpdate(...args, expected),
        /canonical content/i
      )
      expect(ctx.EditorController.promises.upsertDocWithPath).not.to.have.been
        .called
      expect(authorizeWrite).not.to.have.been.called
      const actual = blobHashFromString(ctx.docLines.join('\n'))
      const result = await ctx.UpdateMerger.promises._mergeUpdate(...args, {
        ...expected,
        expectedContentHash: actual,
      })
      expect(result.contentHash).to.equal(actual)
      expect(
        ctx.EditorController.promises.upsertDocWithPath
      ).to.have.been.calledWithExactly(
        ctx.projectId,
        ctx.docPath,
        ctx.docLines,
        'github',
        ctx.userId,
        { docId: expected.docId, version: 0, authorizeWrite }
      )
    })

    it('returns the hash of normalized editable bytes for the GitHub comparison', async function (ctx) {
      ctx.fsPromises.readFile.withArgs(ctx.fsPath).resolves('café\r\nnext\r')
      ctx.FileTypeManager.promises.getType.resolves({
        binary: false,
        encoding: 'utf-8',
      })

      const result = await ctx.UpdateMerger.promises._mergeUpdate(
        ctx.userId,
        ctx.projectId,
        ctx.docPath,
        ctx.fsPath,
        'github',
        null
      )

      expect(result.contentHash).to.equal(blobHashFromString('café\nnext\n'))
    })

    it('keeps an existing binary path binary and forwards its identity', async function (ctx) {
      const expectedFile = { fileId: ctx.file._id.toString(), rev: 0 }
      ctx.FileTypeManager.promises.getType.resolves({
        binary: false,
        encoding: 'utf-8',
      })

      const result = await ctx.UpdateMerger.promises._mergeUpdate(
        ctx.userId,
        ctx.projectId,
        ctx.filePath,
        ctx.fsPath,
        'github',
        expectedFile
      )

      expect(result.entityType).to.equal('file')
      expect(
        ctx.EditorController.promises.upsertFileWithPath
      ).to.have.been.calledWithExactly(
        ctx.projectId,
        ctx.filePath,
        ctx.fsPath,
        null,
        'github',
        ctx.userId,
        expectedFile
      )
    })

    it('keeps an editable document when the imported bytes are binary', async function (ctx) {
      const expected = { docId: ctx.doc._id.toString(), version: 0 }
      ctx.FileTypeManager.promises.getType.resolves({
        binary: true,
        encoding: null,
      })
      await assert.rejects(
        ctx.UpdateMerger.promises._mergeUpdate(
          ctx.userId,
          ctx.projectId,
          ctx.docPath,
          ctx.fsPath,
          'github',
          expected
        ),
        {
          message:
            'GitHub sync cannot replace a guarded editable document with a binary file.',
        }
      )
      expect(ctx.EditorController.promises.upsertFileWithPath).not.to.have.been
        .called
    })
  })

  describe('mergeUpdate', function () {
    describe('doc updates for a new doc', function () {
      beforeEach(async function (ctx) {
        ctx.FileTypeManager.promises.getType.resolves({
          binary: false,
          encoding: 'utf-8',
        })
        ctx.mergeUpdateResult = await ctx.UpdateMerger.promises.mergeUpdate(
          ctx.userId,
          ctx.projectId,
          ctx.docPath,
          ctx.updateRequest,
          ctx.source
        )
      })

      it('should look at the file contents', function (ctx) {
        expect(ctx.FileTypeManager.promises.getType).to.have.been.called
      })

      it('should process update as doc', function (ctx) {
        expect(
          ctx.EditorController.promises.upsertDocWithPath
        ).to.have.been.calledWith(
          ctx.projectId,
          ctx.docPath,
          ctx.docLines,
          ctx.source,
          ctx.userId
        )
      })

      it('removes the temp file from disk', function (ctx) {
        expect(ctx.fsPromises.unlink).to.have.been.calledWith(ctx.fsPath)
      })

      it('returns the entity id and rev', function (ctx) {
        expect(ctx.mergeUpdateResult.entityId).to.be.instanceOf(ObjectId)
        expect(ctx.mergeUpdateResult.rev).to.equal(2)
      })
    })

    describe('file updates for a new file ', function () {
      beforeEach(async function (ctx) {
        ctx.FileTypeManager.promises.getType.resolves({ binary: true })
        ctx.mergeUpdateResult = await ctx.UpdateMerger.promises.mergeUpdate(
          ctx.userId,
          ctx.projectId,
          ctx.filePath,
          ctx.updateRequest,
          ctx.source
        )
      })

      it('should look at the file contents', function (ctx) {
        expect(ctx.FileTypeManager.promises.getType).to.have.been.called
      })

      it('should process update as file', function (ctx) {
        expect(
          ctx.EditorController.promises.upsertFileWithPath
        ).to.have.been.calledWith(
          ctx.projectId,
          ctx.filePath,
          ctx.fsPath,
          null,
          ctx.source,
          ctx.userId
        )
      })

      it('removes the temp file from disk', function (ctx) {
        expect(ctx.fsPromises.unlink).to.have.been.calledWith(ctx.fsPath)
      })

      it('returns the entity id and rev', function (ctx) {
        expect(ctx.mergeUpdateResult.entityId).to.be.instanceOf(ObjectId)
        expect(ctx.mergeUpdateResult.rev).to.equal(6)
      })
    })

    describe('doc updates for an existing doc', function () {
      beforeEach(async function (ctx) {
        ctx.FileTypeManager.promises.getType.resolves({
          binary: false,
          encoding: 'utf-8',
        })
        ctx.mergeUpdateResult = await ctx.UpdateMerger.promises.mergeUpdate(
          ctx.userId,
          ctx.projectId,
          ctx.existingDocPath,
          ctx.updateRequest,
          ctx.source
        )
      })

      it('should look at the file contents', function (ctx) {
        expect(ctx.FileTypeManager.promises.getType).to.have.been.called
      })

      it('should process update as doc', function (ctx) {
        expect(
          ctx.EditorController.promises.upsertDocWithPath
        ).to.have.been.calledWith(
          ctx.projectId,
          ctx.existingDocPath,
          ctx.docLines,
          ctx.source,
          ctx.userId
        )
      })

      it('removes the temp file from disk', function (ctx) {
        expect(ctx.fsPromises.unlink).to.have.been.calledWith(ctx.fsPath)
      })

      it('returns the entity id and rev', function (ctx) {
        expect(ctx.mergeUpdateResult.entityId).to.be.instanceOf(ObjectId)
        expect(ctx.mergeUpdateResult.rev).to.equal(2)
      })
    })

    describe('file updates for an existing file', function () {
      beforeEach(async function (ctx) {
        ctx.FileTypeManager.promises.getType.resolves({ binary: true })
        ctx.mergeUpdateResult = await ctx.UpdateMerger.promises.mergeUpdate(
          ctx.userId,
          ctx.projectId,
          ctx.existingFilePath,
          ctx.updateRequest,
          ctx.source
        )
      })

      it('should look at the file contents', function (ctx) {
        expect(ctx.FileTypeManager.promises.getType).to.have.been.called
      })

      it('should process update as file', function (ctx) {
        expect(
          ctx.EditorController.promises.upsertFileWithPath
        ).to.have.been.calledWith(
          ctx.projectId,
          ctx.existingFilePath,
          ctx.fsPath,
          null,
          ctx.source,
          ctx.userId
        )
      })

      it('removes the temp file from disk', function (ctx) {
        expect(ctx.fsPromises.unlink).to.have.been.calledWith(ctx.fsPath)
      })

      it('returns the entity id and rev', function (ctx) {
        expect(ctx.mergeUpdateResult.entityId).to.be.instanceOf(ObjectId)
        expect(ctx.mergeUpdateResult.rev).to.equal(6)
      })
    })
  })

  describe('file updates for an existing doc', function () {
    beforeEach(async function (ctx) {
      ctx.FileTypeManager.promises.getType.resolves({ binary: true })
      ctx.mergeUpdateResult = await ctx.UpdateMerger.promises.mergeUpdate(
        ctx.userId,
        ctx.projectId,
        ctx.existingDocPath,
        ctx.updateRequest,
        ctx.source
      )
    })

    it('should look at the file contents', function (ctx) {
      expect(ctx.FileTypeManager.promises.getType).to.have.been.called
    })

    it('should process update as file', function (ctx) {
      expect(
        ctx.EditorController.promises.upsertFileWithPath
      ).to.have.been.calledWith(
        ctx.projectId,
        ctx.existingDocPath,
        ctx.fsPath,
        null,
        ctx.source,
        ctx.userId
      )
    })

    it('removes the temp file from disk', function (ctx) {
      expect(ctx.fsPromises.unlink).to.have.been.calledWith(ctx.fsPath)
    })

    it('returns the entity id and rev', function (ctx) {
      expect(ctx.mergeUpdateResult.entityId).to.be.instanceOf(ObjectId)
      expect(ctx.mergeUpdateResult.rev).to.equal(6)
    })
  })

  describe('doc updates for an existing file', function () {
    beforeEach(async function (ctx) {
      ctx.FileTypeManager.promises.getType.resolves({ binary: true })
      ctx.mergeUpdateResult = await ctx.UpdateMerger.promises.mergeUpdate(
        ctx.userId,
        ctx.projectId,
        ctx.existingFilePath,
        ctx.updateRequest,
        ctx.source
      )
    })

    it('should look at the file contents', function (ctx) {
      expect(ctx.FileTypeManager.promises.getType).to.have.been.called
    })

    it('should not delete the existing file', function (ctx) {
      expect(ctx.EditorController.promises.deleteEntityWithPath).to.not.have
        .been.called
    })

    it('should process update as file', function (ctx) {
      expect(
        ctx.EditorController.promises.upsertFileWithPath
      ).to.have.been.calledWith(
        ctx.projectId,
        ctx.existingFilePath,
        ctx.fsPath,
        null,
        ctx.source,
        ctx.userId
      )
    })

    it('removes the temp file from disk', function (ctx) {
      expect(ctx.fsPromises.unlink).to.have.been.calledWith(ctx.fsPath)
    })

    it('returns the entity id and rev', function (ctx) {
      expect(ctx.mergeUpdateResult.entityId).to.be.instanceOf(ObjectId)
      expect(ctx.mergeUpdateResult.rev).to.equal(6)
    })
  })

  describe('deleteUpdate', function () {
    beforeEach(async function (ctx) {
      ctx.deleteUpdateResult = await ctx.UpdateMerger.promises.deleteUpdate(
        ctx.userId,
        ctx.projectId,
        ctx.docPath,
        ctx.source
      )
    })

    afterEach(function (ctx) {
      delete ctx.deleteUpdateResult
    })

    it('should delete the entity in the editor controller', function (ctx) {
      expect(
        ctx.EditorController.promises.deleteEntityWithPath
      ).to.have.been.calledWith(
        ctx.projectId,
        ctx.docPath,
        ctx.source,
        ctx.userId
      )
    })

    it('returns the entity id', function (ctx) {
      expect(ctx.deleteUpdateResult).to.be.instanceOf(ObjectId)
    })
  })
})

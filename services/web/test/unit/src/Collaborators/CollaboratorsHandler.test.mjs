import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import path from 'node:path'
import sinon from 'sinon'
import Errors from '../../../../app/src/Features/Errors/Errors.js'
import { Project } from '../../../../app/src/models/Project.mjs'
import mongodb from 'mongodb'
import { setTimeout } from 'node:timers/promises'

const { ObjectId } = mongodb
vi.mock('../../../../app/src/Features/Errors/Errors.js', () =>
  vi.importActual('../../../../app/src/Features/Errors/Errors.js')
)
const MODULE_PATH = path.join(
  import.meta.dirname,
  '../../../../app/src/Features/Collaborators/CollaboratorsHandler'
)

const sleep = setTimeout
const generationPath = userId => `namedEditorGenerations.${userId}`

describe('CollaboratorsHandler', function () {
  beforeEach(async function (ctx) {
    ctx.userId = new ObjectId()
    ctx.addingUserId = new ObjectId()
    ctx.project = {
      _id: new ObjectId(),
      owner_ref: ctx.addingUserId,
      name: 'Foo',
    }

    ctx.UserGetter = {
      promises: {
        getUser: sinon.stub().resolves(null),
      },
    }
    ctx.ContactManager = {
      addContact: sinon.stub(),
    }
    ctx.ProjectMock = sinon.mock(Project)
    ctx.TpdsProjectFlusher = {
      promises: {
        flushProjectToTpds: sinon.stub().resolves(),
      },
    }
    ctx.TpdsUpdateSender = {
      promises: {
        createProject: sinon.stub().resolves(),
      },
    }
    ctx.ProjectGetter = {
      promises: {
        getProject: sinon.stub().resolves(ctx.project),
      },
    }

    ctx.CollaboratorsGetter = {
      promises: {
        dangerouslyGetAllProjectsUserIsMemberOf: sinon.stub(),
        getMemberIdsWithPrivilegeLevels: sinon.stub().resolves([]),
      },
    }
    ctx.EditorRealTimeController = { emitToRoom: sinon.stub() }
    ctx.AsyncLocalStorage = { removeItem: sinon.stub() }
    vi.doMock(
      '../../../../app/src/infrastructure/AsyncLocalStorage.mjs',
      () => ({
        default: ctx.AsyncLocalStorage,
      })
    )
    ctx.Settings = { githubSync: { projectDelegationEnabled: false } }
    ctx.runWithLock = sinon.stub().callsFake((_namespace, _key, run) => run())

    vi.doMock('@overleaf/settings', async () => {
      const { default: settings } = await vi.importActual('@overleaf/settings')
      return { default: { ...settings, ...ctx.Settings } }
    })

    vi.doMock('../../../../app/src/infrastructure/LockManager.mjs', () => ({
      default: {
        withTimeout: () => ({ promises: { runWithLock: ctx.runWithLock } }),
      },
    }))

    vi.doMock('../../../../app/src/Features/User/UserGetter', () => ({
      default: ctx.UserGetter,
    }))

    vi.doMock('../../../../app/src/Features/Contacts/ContactManager', () => ({
      default: ctx.ContactManager,
    }))

    vi.doMock('../../../../app/src/models/Project', () => ({
      Project,
    }))

    vi.doMock(
      '../../../../app/src/Features/ThirdPartyDataStore/TpdsProjectFlusher',
      () => ({
        default: ctx.TpdsProjectFlusher,
      })
    )

    vi.doMock(
      '../../../../app/src/Features/ThirdPartyDataStore/TpdsUpdateSender',
      () => ({
        default: ctx.TpdsUpdateSender,
      })
    )

    vi.doMock('../../../../app/src/Features/Project/ProjectGetter', () => ({
      default: ctx.ProjectGetter,
    }))

    vi.doMock(
      '../../../../app/src/Features/Editor/EditorRealTimeController',
      () => ({
        default: ctx.EditorRealTimeController,
      })
    )

    vi.doMock(
      '../../../../app/src/Features/Collaborators/CollaboratorsGetter',
      () => ({
        default: ctx.CollaboratorsGetter,
      })
    )

    ctx.ProjectAuditLogHandler = {
      addEntryInBackground: sinon.stub(),
    }

    vi.doMock(
      '../../../../app/src/Features/Project/ProjectAuditLogHandler',
      () => ({
        default: ctx.ProjectAuditLogHandler,
      })
    )

    ctx.CollaboratorsHandler = (await import(MODULE_PATH)).default
  })

  afterEach(function (ctx) {
    try {
      ctx.ProjectMock.verify()
    } finally {
      ctx.ProjectMock.restore()
    }
  })

  describe('removeUserFromProject', function () {
    describe('a non-archived project', function () {
      it('should remove the user from mongo', async function (ctx) {
        ctx.ProjectMock.expects('updateOne')
          .withArgs(
            {
              _id: ctx.project._id,
            },
            {
              $pull: {
                collaberator_refs: ctx.userId,
                reviewer_refs: ctx.userId,
                readOnly_refs: ctx.userId,
                pendingEditor_refs: ctx.userId,
                pendingReviewer_refs: ctx.userId,
                editAccessRequests: { userId: ctx.userId },
                tokenAccessReadOnly_refs: ctx.userId,
                tokenAccessReadAndWrite_refs: ctx.userId,
                archived: ctx.userId,
                trashed: ctx.userId,
              },
              $unset: { [generationPath(ctx.userId)]: '' },
            }
          )
          .chain('exec')
          .resolves()
        await ctx.CollaboratorsHandler.promises.removeUserFromProject(
          ctx.project._id,
          ctx.userId
        )
      })
    })
  })

  describe('addUserIdToProject', function () {
    describe('as readOnly', function () {
      beforeEach(async function (ctx) {
        ctx.ProjectMock.expects('updateOne')
          .withArgs(
            {
              _id: ctx.project._id,
            },
            {
              $addToSet: { readOnly_refs: ctx.userId },
            }
          )
          .chain('exec')
          .resolves()
        await ctx.CollaboratorsHandler.promises.addUserIdToProject(
          ctx.project._id,
          ctx.addingUserId,
          ctx.userId,
          'readOnly'
        )
      })

      it('should create the project folder in dropbox', function (ctx) {
        expect(
          ctx.TpdsUpdateSender.promises.createProject
        ).to.have.been.calledWith({
          projectId: ctx.project._id,
          projectName: ctx.project.name,
          ownerId: ctx.addingUserId,
          userId: ctx.userId,
        })
      })

      it('should flush the project to the TPDS', function (ctx) {
        expect(
          ctx.TpdsProjectFlusher.promises.flushProjectToTpds
        ).to.have.been.calledWith(ctx.project._id)
      })

      it('should add the user as a contact for the adding user', function (ctx) {
        expect(ctx.ContactManager.addContact).to.have.been.calledWith(
          ctx.addingUserId,
          ctx.userId
        )
      })

      describe('and with pendingEditor flag', function () {
        it('should add them to the pending editor refs', async function (ctx) {
          ctx.ProjectMock.expects('updateOne')
            .withArgs(
              {
                _id: ctx.project._id,
              },
              {
                $addToSet: {
                  readOnly_refs: ctx.userId,
                  pendingEditor_refs: ctx.userId,
                },
              }
            )
            .chain('exec')
            .resolves()
          await ctx.CollaboratorsHandler.promises.addUserIdToProject(
            ctx.project._id,
            ctx.addingUserId,
            ctx.userId,
            'readOnly',
            { pendingEditor: true }
          )
        })
      })

      describe('with pendingReviewer flag', function () {
        it('should add them to the pending reviewer refs', async function (ctx) {
          ctx.ProjectMock.expects('updateOne')
            .withArgs(
              {
                _id: ctx.project._id,
              },
              {
                $addToSet: {
                  readOnly_refs: ctx.userId,
                  pendingReviewer_refs: ctx.userId,
                },
              }
            )
            .chain('exec')
            .resolves()
          await ctx.CollaboratorsHandler.promises.addUserIdToProject(
            ctx.project._id,
            ctx.addingUserId,
            ctx.userId,
            'readOnly',
            { pendingReviewer: true }
          )
        })
      })
    })

    describe('as readAndWrite', function () {
      beforeEach(async function (ctx) {
        ctx.ProjectMock.expects('updateOne')
          .withArgs(
            {
              _id: ctx.project._id,
              owner_ref: { $ne: ctx.userId },
              collaberator_refs: { $ne: ctx.userId },
              readOnly_refs: { $ne: ctx.userId },
              reviewer_refs: { $ne: ctx.userId },
            },
            {
              $addToSet: { collaberator_refs: ctx.userId },
              $set: { [generationPath(ctx.userId)]: sinon.match.string },
            }
          )
          .chain('exec')
          .resolves()
        await ctx.CollaboratorsHandler.promises.addUserIdToProject(
          ctx.project._id,
          ctx.addingUserId,
          ctx.userId,
          'readAndWrite'
        )
      })

      it('should flush the project to the TPDS', function (ctx) {
        expect(
          ctx.TpdsProjectFlusher.promises.flushProjectToTpds
        ).to.have.been.calledWith(ctx.project._id)
      })
    })

    describe('as reviewer', function () {
      beforeEach(async function (ctx) {
        ctx.ProjectMock.expects('updateOne')
          .withArgs(
            {
              _id: ctx.project._id,
            },
            {
              track_changes: { [ctx.userId]: true },
              $addToSet: { reviewer_refs: ctx.userId },
            }
          )
          .chain('exec')
          .resolves()
        await ctx.CollaboratorsHandler.promises.addUserIdToProject(
          ctx.project._id,
          ctx.addingUserId,
          ctx.userId,
          'review'
        )
      })

      it('should update the client with new track changes settings', function (ctx) {
        return ctx.EditorRealTimeController.emitToRoom
          .calledWith(ctx.project._id, 'toggle-track-changes', {
            [ctx.userId]: true,
          })
          .should.equal(true)
      })

      it('should flush the project to the TPDS', function (ctx) {
        expect(
          ctx.TpdsProjectFlusher.promises.flushProjectToTpds
        ).to.have.been.calledWith(ctx.project._id)
      })
    })

    describe('with invalid privilegeLevel', function () {
      it('should call the callback with an error', async function (ctx) {
        await expect(
          ctx.CollaboratorsHandler.promises.addUserIdToProject(
            ctx.project._id,
            ctx.addingUserId,
            ctx.userId,
            'notValid'
          )
        ).to.be.rejected
      })
    })

    describe('when user already exists as a collaborator', function () {
      beforeEach(function (ctx) {
        ctx.project.collaberator_refs = [ctx.userId]
      })

      it('should not add the user again', async function (ctx) {
        await ctx.CollaboratorsHandler.promises.addUserIdToProject(
          ctx.project._id,
          ctx.addingUserId,
          ctx.userId,
          'readAndWrite'
        )
        // Project.updateOne() should not be called. If it is, it will fail because
        // the mock is not set up.
      })
    })

    describe('when user already exists as a reviewer', function () {
      beforeEach(function (ctx) {
        ctx.project.collaberator_refs = []
        ctx.project.reviewer_refs = [ctx.userId]
        ctx.project.readOnly_refs = []
      })

      it('should not add the user again', async function (ctx) {
        await ctx.CollaboratorsHandler.promises.addUserIdToProject(
          ctx.project._id,
          ctx.addingUserId,
          ctx.userId,
          'readAndWrite'
        )
      })
    })

    describe('when user already exists as a read-only user', function () {
      beforeEach(function (ctx) {
        ctx.project.collaberator_refs = []
        ctx.project.reviewer_refs = []
        ctx.project.readOnly_refs = [ctx.userId]
      })

      it('should not add the user again', async function (ctx) {
        await ctx.CollaboratorsHandler.promises.addUserIdToProject(
          ctx.project._id,
          ctx.addingUserId,
          ctx.userId,
          'readAndWrite'
        )
      })
    })

    describe('with null addingUserId', function () {
      beforeEach(async function (ctx) {
        ctx.project.collaberator_refs = []
        ctx.ProjectMock.expects('updateOne')
          .withArgs(
            {
              _id: ctx.project._id,
              owner_ref: { $ne: ctx.userId },
              collaberator_refs: { $ne: ctx.userId },
              readOnly_refs: { $ne: ctx.userId },
              reviewer_refs: { $ne: ctx.userId },
            },
            {
              $addToSet: { collaberator_refs: ctx.userId },
              $set: { [generationPath(ctx.userId)]: sinon.match.string },
            }
          )
          .chain('exec')
          .resolves()
        await ctx.CollaboratorsHandler.promises.addUserIdToProject(
          ctx.project._id,
          null,
          ctx.userId,
          'readAndWrite'
        )
      })

      it('should not add the adding user as a contact', function (ctx) {
        expect(ctx.ContactManager.addContact).not.to.have.been.called
      })
    })
  })

  describe('removeUserFromAllProjects', function () {
    it('should remove the user from each project', async function (ctx) {
      ctx.CollaboratorsGetter.promises.dangerouslyGetAllProjectsUserIsMemberOf
        .withArgs(ctx.userId, { _id: 1 })
        .resolves({
          readAndWrite: [
            { _id: 'read-and-write-0' },
            { _id: 'read-and-write-1' },
          ],
          readOnly: [{ _id: 'read-only-0' }, { _id: 'read-only-1' }],
          tokenReadAndWrite: [
            { _id: 'token-read-and-write-0' },
            { _id: 'token-read-and-write-1' },
          ],
          tokenReadOnly: [
            { _id: 'token-read-only-0' },
            { _id: 'token-read-only-1' },
          ],
        })
      const expectedProjects = [
        'read-and-write-0',
        'read-and-write-1',
        'read-only-0',
        'read-only-1',
        'token-read-and-write-0',
        'token-read-and-write-1',
        'token-read-only-0',
        'token-read-only-1',
      ]
      for (const projectId of expectedProjects) {
        ctx.ProjectMock.expects('updateOne')
          .withArgs(
            {
              _id: projectId,
            },
            {
              $pull: {
                collaberator_refs: ctx.userId,
                reviewer_refs: ctx.userId,
                readOnly_refs: ctx.userId,
                pendingEditor_refs: ctx.userId,
                pendingReviewer_refs: ctx.userId,
                editAccessRequests: { userId: ctx.userId },
                tokenAccessReadOnly_refs: ctx.userId,
                tokenAccessReadAndWrite_refs: ctx.userId,
                archived: ctx.userId,
                trashed: ctx.userId,
              },
              $unset: { [generationPath(ctx.userId)]: '' },
            }
          )
          .resolves()
      }
      await ctx.CollaboratorsHandler.promises.removeUserFromAllProjects(
        ctx.userId
      )
    })
  })

  describe('with GitHub project delegation enabled', function () {
    beforeEach(function (ctx) {
      ctx.Settings.githubSync.projectDelegationEnabled = true
    })

    it('waits for the sync lock before directly removing a project member', async function (ctx) {
      const acquired = Promise.withResolvers()
      ctx.runWithLock.callsFake((_namespace, _key, run) =>
        acquired.promise.then(run)
      )
      const remove = ctx.ProjectMock.expects('updateOne')
        .withArgs({ _id: ctx.project._id }, sinon.match.has('$pull'))
        .resolves()

      const removal = ctx.CollaboratorsHandler.promises.removeUserFromProject(
        ctx.project._id,
        ctx.userId
      )
      try {
        expect(remove.callCount).to.equal(0)
        expect(ctx.runWithLock).to.have.been.calledOnceWith(
          'gitSync',
          ctx.project._id.toString()
        )
      } finally {
        acquired.resolve()
        await removal
      }
    })

    for (const role of ['readOnly', 'review']) {
      it(`orders an editor demotion to ${role} before auditing it`, async function (ctx) {
        const acquired = Promise.withResolvers()
        ctx.runWithLock.callsFake((_namespace, _key, run) =>
          acquired.promise.then(run)
        )
        const update = ctx.ProjectMock.expects('updateOne').withArgs(
          sinon.match.has('_id', ctx.project._id),
          sinon.match.has('$pull')
        )
        update.chain('exec').resolves({ matchedCount: 1 })

        const demotion =
          ctx.CollaboratorsHandler.promises.setCollaboratorPrivilegeLevel(
            ctx.project._id,
            ctx.userId,
            role
          )
        try {
          expect(update.callCount).to.equal(0)
          expect(ctx.runWithLock).to.have.been.calledOnceWith(
            'gitSync',
            ctx.project._id.toString()
          )
          expect(ctx.ProjectAuditLogHandler.addEntryInBackground).not.to.have
            .been.called
        } finally {
          acquired.resolve()
          await demotion
        }
        expect(ctx.ProjectAuditLogHandler.addEntryInBackground).to.have.been
          .calledOnce
      })
    }

    for (const mutation of ['remove', 'change role']) {
      it(`reauthorizes the actor after acquiring the lock to ${mutation}`, async function (ctx) {
        const acquired = Promise.withResolvers()
        ctx.runWithLock.callsFake((_namespace, _key, run) =>
          acquired.promise.then(run)
        )
        ctx.ProjectMock.expects('updateOne').never()
        const denied = new Errors.ForbiddenError('stale project authority')
        const key = `projectAccess:${ctx.project._id}`
        const store = {}
        ctx.AsyncLocalStorage.removeItem.callsFake(name => {
          delete store[name]
        })
        const authorize = sinon.stub().callsFake(async () => {
          expect(store[key]).to.equal(undefined)
          throw denied
        })

        const change =
          mutation === 'remove'
            ? ctx.CollaboratorsHandler.promises.removeUserFromProject(
                ctx.project._id,
                ctx.userId,
                authorize
              )
            : ctx.CollaboratorsHandler.promises.setCollaboratorPrivilegeLevel(
                ctx.project._id,
                ctx.userId,
                'readOnly',
                { authorize }
              )
        const outcome = change.catch(error => error)
        expect(authorize).not.to.have.been.called
        // Even a request-local access snapshot obtained during the wait
        // must not satisfy the authorization immediately before the write.
        store[key] = {}
        acquired.resolve()
        expect(await outcome).to.equal(denied)
        expect(authorize).to.have.been.calledOnce

        expect(ctx.ProjectAuditLogHandler.addEntryInBackground).not.to.have.been
          .called
        expect(ctx.EditorRealTimeController.emitToRoom).not.to.have.been.called
      })
    }

    it('changes the owner and editor membership under the same project lock in a bulk transfer', async function (ctx) {
      const from = ctx.userId
      const to = ctx.addingUserId
      const projectId = ctx.project._id
      const calls = []
      ctx.ProjectMock.expects('find').chain('exec').resolves([ctx.project])
      ctx.runWithLock.callsFake(async (_namespace, _key, run) => {
        calls.push('lock')
        await run()
        calls.push('unlock')
      })
      for (const [name, filter, operator] of [
        ['owner', { _id: projectId, owner_ref: from }, '$set'],
        [
          'add editor',
          {
            _id: projectId,
            collaberator_refs: { $eq: from, $ne: to },
            owner_ref: { $ne: to },
          },
          '$addToSet',
        ],
        ['remove editor', { _id: projectId, collaberator_refs: from }, '$pull'],
      ]) {
        ctx.ProjectMock.expects('updateOne')
          .withArgs(filter, sinon.match.has(operator))
          .chain('exec')
          .callsFake(async () => {
            calls.push(name)
          })
      }
      for (const field of [
        'readOnly_refs',
        'pendingEditor_refs',
        'pendingReviewer_refs',
      ]) {
        for (const operation of ['$addToSet', '$pull']) {
          ctx.ProjectMock.expects('updateMany')
            .withArgs({ [field]: from }, sinon.match.has(operation))
            .chain('exec')
            .resolves()
        }
      }
      ctx.ProjectMock.expects('updateMany')
        .withArgs({ 'editAccessRequests.userId': from })
        .chain('exec')
        .resolves()

      await ctx.CollaboratorsHandler.promises.transferProjects(from, to)

      expect(ctx.runWithLock).to.have.been.calledOnceWith(
        'gitSync',
        projectId.toString()
      )
      expect(calls).to.deep.equal([
        'lock',
        'owner',
        'add editor',
        'remove editor',
        'unlock',
      ])
    })
  })

  describe('transferProjects', function () {
    beforeEach(function (ctx) {
      ctx.fromUserId = new ObjectId()
      ctx.toUserId = new ObjectId()
      ctx.projects = [
        {
          _id: new ObjectId(),
        },
        {
          _id: new ObjectId(),
        },
      ]
      ctx.ProjectMock.expects('find')
        .withArgs({
          $or: [
            { owner_ref: ctx.fromUserId },
            { collaberator_refs: ctx.fromUserId },
            { readOnly_refs: ctx.fromUserId },
          ],
        })
        .chain('exec')
        .resolves(ctx.projects)
      ctx.ProjectMock.expects('updateMany')
        .withArgs(
          { owner_ref: ctx.fromUserId },
          sinon.match({
            $set: {
              owner_ref: ctx.toUserId,
              ownershipRevision: sinon.match.string,
            },
          })
        )
        .chain('exec')
        .resolves()
      ctx.ProjectMock.expects('updateMany')
        .withArgs(
          {
            collaberator_refs: { $eq: ctx.fromUserId, $ne: ctx.toUserId },
            owner_ref: { $ne: ctx.toUserId },
          },
          {
            $addToSet: { collaberator_refs: ctx.toUserId },
            $set: { [generationPath(ctx.toUserId)]: sinon.match.string },
          }
        )
        .chain('exec')
        .resolves()
      ctx.ProjectMock.expects('updateMany')
        .withArgs(
          { collaberator_refs: ctx.fromUserId },
          {
            $pull: { collaberator_refs: ctx.fromUserId },
            $unset: { [generationPath(ctx.fromUserId)]: '' },
          }
        )
        .chain('exec')
        .resolves()
      ctx.ProjectMock.expects('updateMany')
        .withArgs(
          { readOnly_refs: ctx.fromUserId },
          {
            $addToSet: { readOnly_refs: ctx.toUserId },
          }
        )
        .chain('exec')
        .resolves()
      ctx.ProjectMock.expects('updateMany')
        .withArgs(
          { readOnly_refs: ctx.fromUserId },
          {
            $pull: { readOnly_refs: ctx.fromUserId },
          }
        )
        .chain('exec')
        .resolves()
      ctx.ProjectMock.expects('updateMany')
        .withArgs(
          { pendingEditor_refs: ctx.fromUserId },
          {
            $addToSet: { pendingEditor_refs: ctx.toUserId },
          }
        )
        .chain('exec')
        .resolves()
      ctx.ProjectMock.expects('updateMany')
        .withArgs(
          { pendingEditor_refs: ctx.fromUserId },
          {
            $pull: { pendingEditor_refs: ctx.fromUserId },
          }
        )
        .chain('exec')
        .resolves()
      ctx.ProjectMock.expects('updateMany')
        .withArgs(
          { pendingReviewer_refs: ctx.fromUserId },
          {
            $addToSet: { pendingReviewer_refs: ctx.toUserId },
          }
        )
        .chain('exec')
        .resolves()
      ctx.ProjectMock.expects('updateMany')
        .withArgs(
          { pendingReviewer_refs: ctx.fromUserId },
          {
            $pull: { pendingReviewer_refs: ctx.fromUserId },
          }
        )
        .chain('exec')
        .resolves()
      ctx.ProjectMock.expects('updateMany')
        .withArgs(
          { 'editAccessRequests.userId': ctx.fromUserId },
          {
            $pull: { editAccessRequests: { userId: ctx.fromUserId } },
          }
        )
        .chain('exec')
        .resolves()
    })

    describe('successfully', function () {
      it('should flush each project to the TPDS', async function (ctx) {
        await ctx.CollaboratorsHandler.promises.transferProjects(
          ctx.fromUserId,
          ctx.toUserId
        )
        await sleep(10) // let the background tasks run
        for (const project of ctx.projects) {
          expect(
            ctx.TpdsProjectFlusher.promises.flushProjectToTpds
          ).to.have.been.calledWith(project._id)
        }
      })
    })

    describe('when flushing to TPDS fails', function () {
      it('should log an error but not fail', async function (ctx) {
        ctx.TpdsProjectFlusher.promises.flushProjectToTpds.rejects(
          new Error('oops')
        )
        await ctx.CollaboratorsHandler.promises.transferProjects(
          ctx.fromUserId,
          ctx.toUserId
        )
        await sleep(10) // let the background tasks run
        expect(ctx.logger.err).toHaveBeenCalled()
      })
    })
  })

  describe('setCollaboratorPrivilegeLevel', function () {
    it('sets a collaborator to read-only', async function (ctx) {
      ctx.ProjectMock.expects('updateOne')
        .withArgs(
          {
            _id: ctx.project._id,
            $or: [
              { collaberator_refs: ctx.userId },
              { readOnly_refs: ctx.userId },
              { reviewer_refs: ctx.userId },
              { tokenAccessReadOnly_refs: ctx.userId },
              { tokenAccessReadAndWrite_refs: ctx.userId },
            ],
          },
          {
            $pull: {
              collaberator_refs: ctx.userId,
              pendingEditor_refs: ctx.userId,
              pendingReviewer_refs: ctx.userId,
              reviewer_refs: ctx.userId,
              editAccessRequests: { userId: ctx.userId },
              tokenAccessReadOnly_refs: ctx.userId,
              tokenAccessReadAndWrite_refs: ctx.userId,
            },
            $addToSet: { readOnly_refs: ctx.userId },
            $unset: { [generationPath(ctx.userId)]: '' },
          }
        )
        .chain('exec')
        .resolves({ matchedCount: 1 })
      await ctx.CollaboratorsHandler.promises.setCollaboratorPrivilegeLevel(
        ctx.project._id,
        ctx.userId,
        'readOnly'
      )
    })

    it('sets a collaborator to read-write', async function (ctx) {
      ctx.ProjectMock.expects('updateOne')
        .withArgs(
          {
            _id: ctx.project._id,
            collaberator_refs: { $ne: ctx.userId },
            owner_ref: { $ne: ctx.userId },
            $or: [
              { collaberator_refs: ctx.userId },
              { readOnly_refs: ctx.userId },
              { reviewer_refs: ctx.userId },
              { tokenAccessReadOnly_refs: ctx.userId },
              { tokenAccessReadAndWrite_refs: ctx.userId },
            ],
          },
          {
            $addToSet: { collaberator_refs: ctx.userId },
            $set: { [generationPath(ctx.userId)]: sinon.match.string },
            $pull: {
              readOnly_refs: ctx.userId,
              reviewer_refs: ctx.userId,
              pendingEditor_refs: ctx.userId,
              pendingReviewer_refs: ctx.userId,
              editAccessRequests: { userId: ctx.userId },
              tokenAccessReadOnly_refs: ctx.userId,
              tokenAccessReadAndWrite_refs: ctx.userId,
            },
          }
        )
        .chain('exec')
        .resolves({ matchedCount: 1 })
      await ctx.CollaboratorsHandler.promises.setCollaboratorPrivilegeLevel(
        ctx.project._id,
        ctx.userId,
        'readAndWrite'
      )
    })

    it('preserves an already named editor’s generation during a repeated role update', async function (ctx) {
      ctx.ProjectMock.expects('updateOne')
        .withArgs(
          sinon.match.has('collaberator_refs', { $ne: ctx.userId }),
          sinon.match.has('$set')
        )
        .chain('exec')
        .resolves({ matchedCount: 0 })
      ctx.ProjectMock.expects('updateOne')
        .withArgs(
          sinon.match.has('collaberator_refs', ctx.userId),
          sinon.match(update => update.$addToSet && !update.$set)
        )
        .chain('exec')
        .resolves({ matchedCount: 1 })
      await ctx.CollaboratorsHandler.promises.setCollaboratorPrivilegeLevel(
        ctx.project._id,
        ctx.userId,
        'readAndWrite'
      )
      expect(ctx.runWithLock).not.to.have.been.called
    })

    describe('sets a collaborator to reviewer when track changes is enabled for everyone', function () {
      beforeEach(function (ctx) {
        ctx.ProjectGetter.promises.getProject = sinon.stub().resolves({
          _id: new ObjectId(),
          owner_ref: ctx.addingUserId,
          name: 'Foo',
          track_changes: true,
        })
      })
      it('should correctly update the project', async function (ctx) {
        ctx.ProjectMock.expects('updateOne')
          .withArgs(
            {
              _id: ctx.project._id,
              $or: [
                { collaberator_refs: ctx.userId },
                { readOnly_refs: ctx.userId },
                { reviewer_refs: ctx.userId },
                { tokenAccessReadOnly_refs: ctx.userId },
                { tokenAccessReadAndWrite_refs: ctx.userId },
              ],
            },
            {
              $addToSet: { reviewer_refs: ctx.userId },
              $unset: { [generationPath(ctx.userId)]: '' },
              $set: { track_changes: { [ctx.userId]: true } },
              $pull: {
                readOnly_refs: ctx.userId,
                collaberator_refs: ctx.userId,
                pendingEditor_refs: ctx.userId,
                pendingReviewer_refs: ctx.userId,
                editAccessRequests: { userId: ctx.userId },
                tokenAccessReadOnly_refs: ctx.userId,
                tokenAccessReadAndWrite_refs: ctx.userId,
              },
            }
          )
          .chain('exec')
          .resolves({ matchedCount: 1 })
        await ctx.CollaboratorsHandler.promises.setCollaboratorPrivilegeLevel(
          ctx.project._id,
          ctx.userId,
          'review'
        )
      })
    })

    describe('sets a collaborator to reviewer when track changes is not enabled for everyone', function () {
      beforeEach(function (ctx) {
        ctx.ProjectGetter.promises.getProject = sinon.stub().resolves({
          _id: new ObjectId(),
          owner_ref: ctx.addingUserId,
          name: 'Foo',
          track_changes: {
            [ctx.userId]: true,
          },
        })
      })
      it('should correctly update the project', async function (ctx) {
        ctx.ProjectMock.expects('updateOne')
          .withArgs(
            {
              _id: ctx.project._id,
              $or: [
                { collaberator_refs: ctx.userId },
                { readOnly_refs: ctx.userId },
                { reviewer_refs: ctx.userId },
                { tokenAccessReadOnly_refs: ctx.userId },
                { tokenAccessReadAndWrite_refs: ctx.userId },
              ],
            },
            {
              $addToSet: { reviewer_refs: ctx.userId },
              $unset: { [generationPath(ctx.userId)]: '' },
              $set: { [`track_changes.${ctx.userId}`]: true },
              $pull: {
                readOnly_refs: ctx.userId,
                collaberator_refs: ctx.userId,
                pendingEditor_refs: ctx.userId,
                pendingReviewer_refs: ctx.userId,
                editAccessRequests: { userId: ctx.userId },
                tokenAccessReadOnly_refs: ctx.userId,
                tokenAccessReadAndWrite_refs: ctx.userId,
              },
            }
          )
          .chain('exec')
          .resolves({ matchedCount: 1 })
        await ctx.CollaboratorsHandler.promises.setCollaboratorPrivilegeLevel(
          ctx.project._id,
          ctx.userId,
          'review'
        )
      })
    })

    it('sets a collaborator to read-only as a pendingEditor', async function (ctx) {
      ctx.ProjectMock.expects('updateOne')
        .withArgs(
          {
            _id: ctx.project._id,
            $or: [
              { collaberator_refs: ctx.userId },
              { readOnly_refs: ctx.userId },
              { reviewer_refs: ctx.userId },
              { tokenAccessReadOnly_refs: ctx.userId },
              { tokenAccessReadAndWrite_refs: ctx.userId },
            ],
          },
          {
            $addToSet: {
              readOnly_refs: ctx.userId,
              pendingEditor_refs: ctx.userId,
            },
            $unset: { [generationPath(ctx.userId)]: '' },
            $pull: {
              collaberator_refs: ctx.userId,
              reviewer_refs: ctx.userId,
              pendingReviewer_refs: ctx.userId,
              editAccessRequests: { userId: ctx.userId },
              tokenAccessReadOnly_refs: ctx.userId,
              tokenAccessReadAndWrite_refs: ctx.userId,
            },
          }
        )
        .chain('exec')
        .resolves({ matchedCount: 1 })
      await ctx.CollaboratorsHandler.promises.setCollaboratorPrivilegeLevel(
        ctx.project._id,
        ctx.userId,
        'readOnly',
        { pendingEditor: true }
      )
    })

    it('sets a collaborator to read-only as a pendingReviewer', async function (ctx) {
      ctx.ProjectMock.expects('updateOne')
        .withArgs(
          {
            _id: ctx.project._id,
            $or: [
              { collaberator_refs: ctx.userId },
              { readOnly_refs: ctx.userId },
              { reviewer_refs: ctx.userId },
              { tokenAccessReadOnly_refs: ctx.userId },
              { tokenAccessReadAndWrite_refs: ctx.userId },
            ],
          },
          {
            $addToSet: {
              readOnly_refs: ctx.userId,
              pendingReviewer_refs: ctx.userId,
            },
            $unset: { [generationPath(ctx.userId)]: '' },
            $pull: {
              collaberator_refs: ctx.userId,
              reviewer_refs: ctx.userId,
              pendingEditor_refs: ctx.userId,
              editAccessRequests: { userId: ctx.userId },
              tokenAccessReadOnly_refs: ctx.userId,
              tokenAccessReadAndWrite_refs: ctx.userId,
            },
          }
        )
        .chain('exec')
        .resolves({ matchedCount: 1 })
      await ctx.CollaboratorsHandler.promises.setCollaboratorPrivilegeLevel(
        ctx.project._id,
        ctx.userId,
        'readOnly',
        { pendingReviewer: true }
      )
    })

    it('throws a NotFoundError if the project or collaborator does not exist', async function (ctx) {
      for (const binding of [{ $ne: ctx.userId }, ctx.userId]) {
        ctx.ProjectMock.expects('updateOne')
          .withArgs(sinon.match.has('collaberator_refs', binding))
          .chain('exec')
          .resolves({ matchedCount: 0 })
      }
      await expect(
        ctx.CollaboratorsHandler.promises.setCollaboratorPrivilegeLevel(
          ctx.project._id,
          ctx.userId,
          'readAndWrite'
        )
      ).to.be.rejectedWith(Errors.NotFoundError)
    })

    it('should write a project audit log', async function (ctx) {
      ctx.ProjectMock.expects('updateOne')
        .chain('exec')
        .resolves({ matchedCount: 1 })
      const auditInfo = {
        initiatorId: new ObjectId(),
        ipAddress: '192.168.1.1',
      }
      await ctx.CollaboratorsHandler.promises.setCollaboratorPrivilegeLevel(
        ctx.project._id,
        ctx.userId,
        'readOnly',
        {},
        auditInfo
      )
      ctx.ProjectAuditLogHandler.addEntryInBackground.should.have.been.calledWith(
        ctx.project._id,
        'project-role-changed',
        auditInfo.initiatorId,
        auditInfo.ipAddress,
        { userId: ctx.userId, role: 'Viewer' }
      )
    })
  })

  describe('requestAccess', function () {
    it('rebuilds the array via an aggregation pipeline and reports isNew=true', async function (ctx) {
      ctx.ProjectMock.expects('findOneAndUpdate')
        .withArgs(
          { _id: ctx.project._id },
          sinon.match(update => {
            // pipeline update: [{ $set: { editAccessRequests: { $concatArrays: [...] } } }]
            const stage = Array.isArray(update) && update[0]?.$set
            const concat = stage?.editAccessRequests?.$concatArrays
            const filter = concat?.[0]?.$filter
            const appended = concat?.[1]?.[0]
            return (
              // the entry is stored as an ObjectId (not a session string) so
              // later $pulls match — compare by value
              filter?.cond?.$ne?.[1] instanceof ObjectId &&
              filter.cond.$ne[1].equals(ctx.userId) &&
              appended &&
              appended.userId instanceof ObjectId &&
              appended.userId.equals(ctx.userId) &&
              appended.privilegeLevel === 'readAndWrite' &&
              appended.requestedAt instanceof Date
            )
          }),
          sinon.match({ returnDocument: 'before', updatePipeline: true })
        )
        .chain('exec')
        // before-doc has no entry for this user -> isNew
        .resolves({ _id: ctx.project._id, editAccessRequests: [] })
      const result = await ctx.CollaboratorsHandler.promises.requestAccess(
        ctx.project._id,
        ctx.userId,
        'readAndWrite'
      )
      expect(result).to.deep.equal({ isNew: true })
    })

    it('reports isNew=false when the user already had a request', async function (ctx) {
      ctx.ProjectMock.expects('findOneAndUpdate')
        .chain('exec')
        .resolves({
          _id: ctx.project._id,
          editAccessRequests: [
            { userId: ctx.userId, privilegeLevel: 'readAndWrite' },
          ],
        })
      const result = await ctx.CollaboratorsHandler.promises.requestAccess(
        ctx.project._id,
        ctx.userId,
        'review'
      )
      expect(result).to.deep.equal({ isNew: false })
    })

    it('reports isNew=false when the project was not found', async function (ctx) {
      ctx.ProjectMock.expects('findOneAndUpdate').chain('exec').resolves(null)
      const result = await ctx.CollaboratorsHandler.promises.requestAccess(
        ctx.project._id,
        ctx.userId,
        'readAndWrite'
      )
      expect(result).to.deep.equal({ isNew: false })
    })

    it('rejects unsupported privilege levels', async function (ctx) {
      await expect(
        ctx.CollaboratorsHandler.promises.requestAccess(
          ctx.project._id,
          ctx.userId,
          'readOnly'
        )
      ).to.be.rejected
      await expect(
        ctx.CollaboratorsHandler.promises.requestAccess(
          ctx.project._id,
          ctx.userId,
          'owner'
        )
      ).to.be.rejected
    })
  })

  describe('declineAccessRequest', function () {
    it('pulls the entry and reports the removed level from the pre-image', async function (ctx) {
      ctx.ProjectMock.expects('findOneAndUpdate')
        .withArgs(
          { _id: ctx.project._id },
          { $pull: { editAccessRequests: { userId: ctx.userId } } },
          sinon.match({ returnDocument: 'before' })
        )
        .chain('exec')
        .resolves({
          _id: ctx.project._id,
          editAccessRequests: [
            { userId: ctx.userId, privilegeLevel: 'review' },
          ],
        })
      const result =
        await ctx.CollaboratorsHandler.promises.declineAccessRequest(
          ctx.project._id,
          ctx.userId
        )
      expect(result).to.deep.equal({ removed: true, privilegeLevel: 'review' })
    })

    it('reports removed=false when the user had no pending request', async function (ctx) {
      ctx.ProjectMock.expects('findOneAndUpdate')
        .chain('exec')
        .resolves({ _id: ctx.project._id, editAccessRequests: [] })
      const result =
        await ctx.CollaboratorsHandler.promises.declineAccessRequest(
          ctx.project._id,
          ctx.userId
        )
      expect(result).to.deep.equal({
        removed: false,
        privilegeLevel: undefined,
      })
    })
  })
})

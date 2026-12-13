import { randomUUID } from 'node:crypto'
import Settings from '@overleaf/settings'
import { callbackify } from 'node:util'
import mongodb from 'mongodb'
import OError from '@overleaf/o-error'
import { Project } from '../../models/Project.mjs'
import ProjectGetter from '../Project/ProjectGetter.mjs'
import logger from '@overleaf/logger'
import ContactManager from '../Contacts/ContactManager.mjs'
import PrivilegeLevels from '../Authorization/PrivilegeLevels.mjs'
import TpdsProjectFlusher from '../ThirdPartyDataStore/TpdsProjectFlusher.mjs'
import CollaboratorsGetter from './CollaboratorsGetter.mjs'
import CollaboratorsInviteHelper from './CollaboratorsInviteHelper.mjs'
import Errors from '../Errors/Errors.js'
import TpdsUpdateSender from '../ThirdPartyDataStore/TpdsUpdateSender.mjs'
import EditorRealTimeController from '../Editor/EditorRealTimeController.mjs'
import ProjectAuditLogHandler from '../Project/ProjectAuditLogHandler.mjs'
import AsyncLocalStorage from '../../infrastructure/AsyncLocalStorage.mjs'
import LockManager from '../../infrastructure/LockManager.mjs'
import { namedEditorGenerationPath } from './NamedEditorMembership.mjs'

const { ObjectId } = mongodb
const syncLockManager = LockManager.withTimeout(300)

export default {
  userIsTokenMember: callbackify(userIsTokenMember),
  removeUserFromProject: callbackify(removeUserFromProject),
  removeUserFromAllProjects: callbackify(removeUserFromAllProjects),
  addUserIdToProject: callbackify(addUserIdToProject),
  transferProjects: callbackify(transferProjects),
  promises: {
    userIsTokenMember,
    removeUserFromProject,
    removeUserFromAllProjects,
    addUserIdToProject,
    transferProjects,
    setCollaboratorPrivilegeLevel,
    requestAccess,
    declineAccessRequest,
    convertTrackChangesToExplicitFormat,
  },
  removalFields,
}

function removalFields(userId) {
  return {
    collaberator_refs: userId,
    readOnly_refs: userId,
    reviewer_refs: userId,
    pendingEditor_refs: userId,
    pendingReviewer_refs: userId,
    editAccessRequests: { userId },
    tokenAccessReadOnly_refs: userId,
    tokenAccessReadAndWrite_refs: userId,
    archived: userId,
    trashed: userId,
  }
}

/**
 * @template T
 * @param {string | {toString(): string}} projectId
 * @param {() => Promise<T>} update
 * @param {() => Promise<void>} [authorize]
 * @returns {Promise<T>}
 */
function orderProjectAccessChange(projectId, update, authorize) {
  if (Settings.githubSync?.projectDelegationEnabled !== true) return update()
  return syncLockManager.promises.runWithLock(
    'gitSync',
    projectId.toString().toLowerCase(),
    async () => {
      if (authorize) {
        // The route may have cached project access before waiting for the lock.
        const key = `projectAccess:${projectId}`
        AsyncLocalStorage.removeItem(key)
        try {
          await authorize()
        } finally {
          AsyncLocalStorage.removeItem(key)
        }
      }
      return update()
    }
  )
}

async function removeUserFromProject(projectId, userId, authorize) {
  AsyncLocalStorage.removeItem(`projectAccess:${projectId}`)
  try {
    await orderProjectAccessChange(
      projectId,
      async () =>
        Project.updateOne(
          { _id: projectId },
          {
            $pull: removalFields(userId),
            $unset: { [namedEditorGenerationPath(userId)]: '' },
          }
        ),
      authorize
    )
  } catch (err) {
    throw OError.tag(err, 'problem removing user from project collaborators', {
      projectId,
      userId,
    })
  }
}

async function removeUserFromAllProjects(userId) {
  const { readAndWrite, readOnly, tokenReadAndWrite, tokenReadOnly } =
    await CollaboratorsGetter.promises.dangerouslyGetAllProjectsUserIsMemberOf(
      userId,
      {
        _id: 1,
      }
    )
  const allProjects = readAndWrite
    .concat(readOnly)
    .concat(tokenReadAndWrite)
    .concat(tokenReadOnly)
  logger.info(
    {
      userId,
      readAndWriteCount: readAndWrite.length,
      readOnlyCount: readOnly.length,
      tokenReadAndWriteCount: tokenReadAndWrite.length,
      tokenReadOnlyCount: tokenReadOnly.length,
    },
    'removing user from projects'
  )
  for (const project of allProjects) {
    await removeUserFromProject(project._id, userId)
  }
  logger.info(
    {
      userId,
      allProjectsCount: allProjects.length,
    },
    'removed user from all projects'
  )
}

async function addUserIdToProject(
  projectId,
  addingUserId,
  userId,
  privilegeLevel,
  { pendingEditor, pendingReviewer } = {}
) {
  AsyncLocalStorage.removeItem(`projectAccess:${projectId}`)
  const project = await ProjectGetter.promises.getProject(projectId, {
    owner_ref: 1,
    name: 1,
    collaberator_refs: 1,
    readOnly_refs: 1,
    reviewer_refs: 1,
    track_changes: 1,
  })
  let level
  let existingUsers = project.collaberator_refs || []
  existingUsers = existingUsers.concat(project.reviewer_refs || [])
  existingUsers = existingUsers.concat(project.readOnly_refs || [])
  existingUsers = existingUsers.map(u => u.toString())
  if (existingUsers.includes(userId.toString())) {
    return // User already in Project
  }
  if (privilegeLevel === PrivilegeLevels.READ_AND_WRITE) {
    level = { collaberator_refs: userId }
    logger.debug(
      { privileges: 'readAndWrite', userId, projectId },
      'adding user'
    )
  } else if (privilegeLevel === PrivilegeLevels.READ_ONLY) {
    level = { readOnly_refs: userId }
    if (pendingEditor) {
      level.pendingEditor_refs = userId
    } else if (pendingReviewer) {
      level.pendingReviewer_refs = userId
    }
    logger.debug(
      {
        privileges: 'readOnly',
        userId,
        projectId,
        pendingEditor,
        pendingReviewer,
      },
      'adding user'
    )
  } else if (privilegeLevel === PrivilegeLevels.REVIEW) {
    level = { reviewer_refs: userId }
    logger.debug({ privileges: 'reviewer', userId, projectId }, 'adding user')
  } else {
    throw new Error(`unknown privilegeLevel: ${privilegeLevel}`)
  }

  if (addingUserId) {
    ContactManager.addContact(addingUserId, userId, () => {})
  }

  if (privilegeLevel === PrivilegeLevels.REVIEW) {
    const trackChanges = await convertTrackChangesToExplicitFormat(
      projectId,
      project.track_changes
    )
    trackChanges[userId] = true

    await Project.updateOne(
      { _id: projectId },
      { track_changes: trackChanges, $addToSet: level }
    ).exec()

    EditorRealTimeController.emitToRoom(
      projectId,
      'toggle-track-changes',
      trackChanges
    )
  } else if (privilegeLevel === PrivilegeLevels.READ_AND_WRITE) {
    await orderProjectAccessChange(projectId, async () =>
      Project.updateOne(
        {
          _id: projectId,
          owner_ref: { $ne: userId },
          collaberator_refs: { $ne: userId },
          readOnly_refs: { $ne: userId },
          reviewer_refs: { $ne: userId },
        },
        {
          $addToSet: level,
          $set: { [namedEditorGenerationPath(userId)]: randomUUID() },
        }
      ).exec()
    )
  } else {
    await Project.updateOne({ _id: projectId }, { $addToSet: level }).exec()
  }

  // Ensure there is a dedicated folder for this "new" project.
  await TpdsUpdateSender.promises.createProject({
    projectId,
    projectName: project.name,
    ownerId: project.owner_ref,
    userId,
  })

  // Flush to TPDS in background to add files to collaborator's Dropbox
  TpdsProjectFlusher.promises.flushProjectToTpds(projectId).catch(err => {
    logger.error(
      { err, projectId, userId },
      'error flushing to TPDS after adding collaborator'
    )
  })
}

async function transferProjects(fromUserId, toUserId) {
  // Find all the projects this user is part of so we can flush them to TPDS
  const projects = await Project.find(
    {
      $or: [
        { owner_ref: fromUserId },
        { collaberator_refs: fromUserId },
        { readOnly_refs: fromUserId },
      ],
    },
    { _id: 1 }
  ).exec()
  const projectIds = projects.map(p => p._id)
  logger.debug({ projectIds, fromUserId, toUserId }, 'transferring projects')
  for (const projectId of projectIds) {
    AsyncLocalStorage.removeItem(`projectAccess:${projectId}`)
  }

  const updateOwner = {
    $set: { owner_ref: toUserId, ownershipRevision: randomUUID() },
    $unset: { [namedEditorGenerationPath(toUserId)]: '' },
  }
  const editorFilter = { collaberator_refs: fromUserId }
  const addEditorFilter = {
    collaberator_refs: { $eq: fromUserId, $ne: toUserId },
    owner_ref: { $ne: toUserId },
  }
  const addEditor = {
    $addToSet: { collaberator_refs: toUserId },
    $set: { [namedEditorGenerationPath(toUserId)]: randomUUID() },
  }
  const removeEditor = {
    $pull: { collaberator_refs: fromUserId },
    $unset: { [namedEditorGenerationPath(fromUserId)]: '' },
  }
  if (Settings.githubSync?.projectDelegationEnabled === true) {
    for (const projectId of projectIds) {
      await orderProjectAccessChange(projectId, async () => {
        await Project.updateOne(
          { _id: projectId, owner_ref: fromUserId },
          updateOwner
        ).exec()
        await Project.updateOne(
          { _id: projectId, ...addEditorFilter },
          addEditor
        ).exec()
        await Project.updateOne(
          { _id: projectId, ...editorFilter },
          removeEditor
        ).exec()
      })
    }
  } else {
    await Project.updateMany({ owner_ref: fromUserId }, updateOwner).exec()
    await Project.updateMany(addEditorFilter, addEditor).exec()
    await Project.updateMany(editorFilter, removeEditor).exec()
  }

  await Project.updateMany(
    { readOnly_refs: fromUserId },
    {
      $addToSet: { readOnly_refs: toUserId },
    }
  ).exec()
  await Project.updateMany(
    { readOnly_refs: fromUserId },
    {
      $pull: { readOnly_refs: fromUserId },
    }
  ).exec()

  await Project.updateMany(
    { pendingEditor_refs: fromUserId },
    {
      $addToSet: { pendingEditor_refs: toUserId },
    }
  ).exec()
  await Project.updateMany(
    { pendingEditor_refs: fromUserId },
    {
      $pull: { pendingEditor_refs: fromUserId },
    }
  ).exec()

  await Project.updateMany(
    { pendingReviewer_refs: fromUserId },
    {
      $addToSet: { pendingReviewer_refs: toUserId },
    }
  ).exec()
  await Project.updateMany(
    { pendingReviewer_refs: fromUserId },
    {
      $pull: { pendingReviewer_refs: fromUserId },
    }
  ).exec()

  // Edit access requests are ephemeral signals; drop them on the source user
  // rather than migrating them to the destination user.
  await Project.updateMany(
    { 'editAccessRequests.userId': fromUserId },
    {
      $pull: { editAccessRequests: { userId: fromUserId } },
    }
  ).exec()

  // Flush in background, no need to block on this
  _flushProjects(projectIds).catch(err => {
    logger.err(
      { err, projectIds, fromUserId, toUserId },
      'error flushing tranferred projects to TPDS'
    )
  })
}

async function setCollaboratorPrivilegeLevel(
  projectId,
  userId,
  privilegeLevel,
  { pendingEditor, pendingReviewer, authorize } = {},
  auditInfo = {}
) {
  AsyncLocalStorage.removeItem(`projectAccess:${projectId}`)
  const update = await orderProjectAccessChange(
    projectId,
    () =>
      updateCollaboratorPrivilege(projectId, userId, privilegeLevel, {
        pendingEditor,
        pendingReviewer,
      }),
    authorize
  )

  ProjectAuditLogHandler.addEntryInBackground(
    projectId,
    'project-role-changed',
    auditInfo.initiatorId,
    auditInfo.ipAddress,
    {
      userId,
      role: CollaboratorsInviteHelper.privilegeLevelToRole(privilegeLevel),
    }
  )

  if (update.$set?.track_changes) {
    EditorRealTimeController.emitToRoom(
      projectId,
      'toggle-track-changes',
      update.$set.track_changes
    )
  }
}

async function updateCollaboratorPrivilege(
  projectId,
  userId,
  privilegeLevel,
  { pendingEditor, pendingReviewer }
) {
  // Make sure we're only updating the project if the user holds some form
  // of access already — invited collaborator OR token-share viewer.
  // Token-share entries can show up here when the owner promotes a
  // pending access requester who reached the project via the link.
  const query = {
    _id: projectId,
    $or: [
      { collaberator_refs: userId },
      { readOnly_refs: userId },
      { reviewer_refs: userId },
      { tokenAccessReadOnly_refs: userId },
      { tokenAccessReadAndWrite_refs: userId },
    ],
  }
  let update

  switch (privilegeLevel) {
    case PrivilegeLevels.READ_AND_WRITE: {
      update = {
        $pull: {
          readOnly_refs: userId,
          pendingEditor_refs: userId,
          reviewer_refs: userId,
          pendingReviewer_refs: userId,
          editAccessRequests: { userId },
          tokenAccessReadOnly_refs: userId,
          tokenAccessReadAndWrite_refs: userId,
        },
        $addToSet: { collaberator_refs: userId },
      }
      break
    }
    case PrivilegeLevels.REVIEW: {
      update = {
        $pull: {
          readOnly_refs: userId,
          pendingEditor_refs: userId,
          collaberator_refs: userId,
          pendingReviewer_refs: userId,
          editAccessRequests: { userId },
          tokenAccessReadOnly_refs: userId,
          tokenAccessReadAndWrite_refs: userId,
        },
        $addToSet: { reviewer_refs: userId },
      }

      const project = await ProjectGetter.promises.getProject(projectId, {
        track_changes: true,
      })
      const newTrackChangesState = await convertTrackChangesToExplicitFormat(
        projectId,
        project.track_changes
      )
      if (newTrackChangesState[userId] !== true) {
        newTrackChangesState[userId] = true
      }
      if (typeof project.track_changes === 'object') {
        update.$set = { [`track_changes.${userId}`]: true }
      } else {
        update.$set = { track_changes: newTrackChangesState }
      }
      break
    }
    case PrivilegeLevels.READ_ONLY: {
      update = {
        $pull: {
          collaberator_refs: userId,
          reviewer_refs: userId,
          editAccessRequests: { userId },
          tokenAccessReadOnly_refs: userId,
          tokenAccessReadAndWrite_refs: userId,
        },
        $addToSet: { readOnly_refs: userId },
      }

      if (pendingEditor) {
        update.$addToSet.pendingEditor_refs = userId
      } else {
        update.$pull.pendingEditor_refs = userId
      }

      if (pendingReviewer) {
        update.$addToSet.pendingReviewer_refs = userId
      } else {
        update.$pull.pendingReviewer_refs = userId
      }

      break
    }
    default: {
      throw new OError(`unknown privilege level: ${privilegeLevel}`)
    }
  }
  const generationPath = namedEditorGenerationPath(userId)
  if (privilegeLevel === PrivilegeLevels.READ_AND_WRITE) {
    // Change the generation only when joining the named-editor role. A
    // repeated role write may clean up duplicate roles without losing a grant.
    const promotion = await Project.updateOne(
      {
        ...query,
        collaberator_refs: { $ne: userId },
        owner_ref: { $ne: userId },
      },
      { ...update, $set: { [generationPath]: randomUUID() } }
    ).exec()
    if (promotion.matchedCount > 0) return update
    query.collaberator_refs = userId
  } else {
    update.$unset = { [generationPath]: '' }
  }
  const mongoResponse = await Project.updateOne(query, update).exec()
  if (mongoResponse.matchedCount === 0) {
    throw new Errors.NotFoundError('project or collaborator not found')
  }
  return update
}

// Records a viewer (invited or token-share) or reviewer asking the owner for
// a higher privilege level. Authorization (the caller can read the project)
// is enforced by the `ensureUserCanReadProject` route middleware, and the
// controller checks that the requested level is one they may ask for.
// `isNew` is true only when this is the first request for that user —
// re-submissions (e.g. changing the requested level) return isNew=false so
// emails/analytics fire exactly once per request.
async function requestAccess(projectId, userId, privilegeLevel) {
  if (
    privilegeLevel !== PrivilegeLevels.READ_AND_WRITE &&
    privilegeLevel !== PrivilegeLevels.REVIEW
  ) {
    throw new OError(`invalid requested privilege level: ${privilegeLevel}`)
  }
  AsyncLocalStorage.removeItem(`projectAccess:${projectId}`)
  // Aggregation-pipeline updates are not cast by Mongoose, so normalise the
  // id to an ObjectId ourselves — otherwise a session-string userId would be
  // stored as a string and later `$pull`s (which use ObjectIds) wouldn't
  // match, leaving the request behind after a grant/decline.
  const userIdObjectId = new ObjectId(userId)
  // Rebuild the array in a single atomic pipeline update: drop any existing
  // entry for this user and append the new one. This can't race into a
  // duplicate entry (it's one write) and doubles as the "update in place"
  // path for re-submissions. `returnDocument: 'before'` lets us tell whether
  // the user already had a request, so emails/analytics fire once.
  const before = await Project.findOneAndUpdate(
    { _id: projectId },
    [
      {
        $set: {
          editAccessRequests: {
            $concatArrays: [
              {
                $filter: {
                  input: { $ifNull: ['$editAccessRequests', []] },
                  cond: { $ne: ['$$this.userId', userIdObjectId] },
                },
              },
              [
                {
                  userId: userIdObjectId,
                  privilegeLevel,
                  requestedAt: new Date(),
                },
              ],
            ],
          },
        },
      },
    ],
    {
      projection: { editAccessRequests: 1 },
      returnDocument: 'before',
      updatePipeline: true,
    }
  ).exec()
  if (!before) {
    return { isNew: false }
  }
  const isNew = !before.editAccessRequests?.some(
    request => request.userId.toString() === userId.toString()
  )
  return { isNew }
}

async function declineAccessRequest(projectId, userId) {
  AsyncLocalStorage.removeItem(`projectAccess:${projectId}`)
  // Pull the entry and report back the level that was requested (from the
  // pre-image) so the caller can record it / notify the requester.
  const before = await Project.findOneAndUpdate(
    { _id: projectId },
    { $pull: { editAccessRequests: { userId } } },
    { projection: { editAccessRequests: 1 }, returnDocument: 'before' }
  ).exec()
  const removedRequest = before?.editAccessRequests?.find(
    request => request.userId.toString() === userId.toString()
  )
  return {
    removed: Boolean(removedRequest),
    privilegeLevel: removedRequest?.privilegeLevel,
  }
}

async function userIsTokenMember(userId, projectId) {
  if (!userId) {
    return false
  }
  try {
    const project = await Project.findOne(
      {
        _id: projectId,
        $or: [
          { tokenAccessReadOnly_refs: userId },
          { tokenAccessReadAndWrite_refs: userId },
        ],
      },
      {
        _id: 1,
      }
    )
    return project != null
  } catch (err) {
    throw OError.tag(err, 'problem while checking if user is token member', {
      userId,
      projectId,
    })
  }
}

async function _flushProjects(projectIds) {
  for (const projectId of projectIds) {
    await TpdsProjectFlusher.promises.flushProjectToTpds(projectId)
  }
}

async function convertTrackChangesToExplicitFormat(
  projectId,
  trackChangesState
) {
  if (typeof trackChangesState === 'object') {
    return { ...trackChangesState }
  }

  if (trackChangesState === true) {
    // track changes are enabled for all
    const members =
      await CollaboratorsGetter.promises.getMemberIdsWithPrivilegeLevels(
        projectId
      )

    const newTrackChangesState = {}
    for (const { id, privilegeLevel } of members) {
      if (
        [
          PrivilegeLevels.OWNER,
          PrivilegeLevels.READ_AND_WRITE,
          PrivilegeLevels.REVIEW,
        ].includes(privilegeLevel)
      ) {
        newTrackChangesState[id] = true
      }
    }

    return newTrackChangesState
  }

  return {}
}

import fsPromises from 'node:fs/promises'
import { normalize } from 'node:path/posix'
import pLimit from 'p-limit'
import { randomUUID } from 'node:crypto'
import { v5 as uuidv5 } from 'uuid'
import { blobHashFromString } from 'overleaf-editor-core/lib/blob_utils.js'
import logger from '@overleaf/logger'
import Settings from '@overleaf/settings'
import OError from '@overleaf/o-error'
import SyncStateManager from './SyncStateManager.mjs'
import api from './GitHubApiClient.mjs'
import {
  planGitExportChanges,
  requireDelegatedPaths,
} from './GitHubExportPlan.mjs'
import HistoryManager from './HistoryManager.mjs'
import { runPersonalAppend } from './GitHubPersonalAppendSync.mjs'
import GitHubProjectDelegation from './GitHubProjectDelegation.mjs'
import {
  GitConflictError,
  GitNotLinkedError,
  GitHubPersonalMergePendingError,
  PermissionDeniedError,
  requireNoPendingPull,
  requireNoPersonalMerge,
} from './GitSyncErrors.mjs'
import TokenManager from './TokenManager.mjs'
import LockManager from '../../../../app/src/infrastructure/LockManager.mjs'
import ProjectEntityHandler from '../../../../app/src/Features/Project/ProjectEntityHandler.mjs'
import ProjectEntityUpdateHandler from '../../../../app/src/Features/Project/ProjectEntityUpdateHandler.mjs'
import UpdateMerger from '../../../../app/src/Features/ThirdPartyDataStore/UpdateMerger.mjs'
import DocumentUpdaterHandler from '../../../../app/src/Features/DocumentUpdater/DocumentUpdaterHandler.mjs'

const SyncLockManager = LockManager.withTimeout(300) // 5 min

async function verifyPersonalRepository(token, link) {
  const target = await api.getPersonalRefTarget(
    token,
    link.repoFullName,
    link.defaultBranchName
  )
  if (!target || (link.repoId != null && link.repoId !== target.repoId))
    throw new OError('GitHub repository identity could not be verified', {
      status: 409,
    })
  return target
}

async function requireUnreservedRef(repoId, ref) {
  const ledger = await SyncStateManager.getRefUpdateLedger(repoId, ref)
  if (ledger?.pending || ledger?.personal)
    throw new OError('GitHub ref requires settlement', {
      status: 409,
      githubDelegationProblem: 'ref-pending',
    })
}

/**
 * @param {string} userId
 * @param {string} projectId
 * @param {string} message
 * @param {boolean} [claimConflictIsResolved]
 * @param {import('./GitHubDelegatedSync.mjs').CredentialRunner} [runWithDelegatedCredential]
 */
export async function doGitMerge(
  userId,
  projectId,
  message,
  claimConflictIsResolved,
  runWithDelegatedCredential
) {
  if (runWithDelegatedCredential)
    return runWithDelegatedCredential((token, scope) =>
      doGitMergeWithoutLock(
        userId,
        projectId.toLowerCase(),
        message,
        claimConflictIsResolved,
        { token, scope }
      )
    )
  const projectKey = projectId.toLowerCase()
  const merge = withAuthority =>
    doPersonalMerge(
      userId,
      projectKey,
      message,
      claimConflictIsResolved,
      withAuthority
    )
  if (Settings.githubSync?.personalAppendEnabled === true)
    return GitHubProjectDelegation.runWithPersonalAppendProjectLease(
      projectKey,
      merge
    )
  return await SyncLockManager.promises.runWithLock('gitSync', projectKey, () =>
    merge()
  )
}

async function doPersonalMerge(
  userId,
  projectId,
  message,
  claimConflictIsResolved,
  withAuthority
) {
  if (Settings.githubSync?.projectDelegationWritesEnabled !== true)
    return doGitMergeWithoutLock(
      userId,
      projectId,
      message,
      claimConflictIsResolved
    )

  const link = await SyncStateManager.getProjectState(projectId)
  if (!link) throw new GitNotLinkedError(projectId)
  requireNoPendingPull(link)
  requireNoPersonalMerge(link)
  const token = await TokenManager.getUserToken(userId)
  const target = await verifyPersonalRepository(token, link)
  const binding = {
    repoId: target.repoId,
    repoFullName: target.repoFullName,
    defaultBranchName: target.defaultBranchName,
    ...(link.repoId === undefined ? {} : { storedRepoId: link.repoId }),
  }
  const attemptId = randomUUID()
  if (
    !(await SyncStateManager.claimPersonalMerge(
      projectId,
      link._id,
      attemptId,
      binding
    ))
  )
    throw new GitHubPersonalMergePendingError()
  let mutationStarted = false
  let settled = false
  const reservation = {
    token,
    target,
    binding,
    withAppendAuthority: withAuthority,
    linkId: link._id,
    attemptId,
    markMutation: () => {
      mutationStarted = true
    },
    markSettled: () => {
      settled = true
    },
  }
  const release = () =>
    SyncStateManager.releasePersonalMerge(
      projectId,
      link._id,
      attemptId,
      binding
    )
  let result
  try {
    result = await doGitMergeWithoutLock(
      userId,
      projectId,
      message,
      claimConflictIsResolved,
      undefined,
      reservation
    )
  } catch (error) {
    // A failed request can hide a ref mutation or a partial local import.
    if (!mutationStarted) await release().catch(() => false)
    throw error
  }
  if (!settled && !(await release()))
    throw new GitHubPersonalMergePendingError()
  return result
}

async function doGitMergeWithoutLock(
  userId,
  projectId,
  message,
  claimConflictIsResolved,
  delegated,
  reservation
) {
  const storedState = await SyncStateManager.getProjectState(projectId)
  if (!storedState) throw new GitNotLinkedError(projectId)
  requireNoPendingPull(storedState)
  requireNoPersonalMerge(storedState, reservation?.attemptId)
  let guardedToken = reservation?.token
  let target = reservation?.target
  if (
    reservation &&
    (storedState.personalMergeId !== reservation.attemptId ||
      storedState._id.toString() !== reservation.linkId.toString() ||
      storedState.repoId !== reservation.binding.storedRepoId ||
      storedState.repoFullName !== target.repoFullName ||
      storedState.defaultBranchName !== target.defaultBranchName)
  )
    throw new GitHubPersonalMergePendingError()
  if (!delegated && !reservation && storedState.defaultBranchName) {
    const ref = `refs/heads/${storedState.defaultBranchName}`
    // A disabled writer must still respect any durable pre-rollback claim.
    // This read does not resolve the provider identity on the normal idle path.
    if (await SyncStateManager.hasActiveRefReservation(ref)) {
      if (storedState.repoId)
        await requireUnreservedRef(storedState.repoId, ref)
      guardedToken = await TokenManager.getUserToken(userId)
      target = await verifyPersonalRepository(guardedToken, storedState)
      await requireUnreservedRef(target.repoId, ref)
    }
  }
  // The stored ID is a Mongo ObjectId. The editor and updater use string IDs.
  const projectSyncState = { ...storedState, projectId, reservation, target }
  const { repoFullName, defaultBranchName, mergeStatus, unmergedBranchName } =
    projectSyncState

  if (
    delegated &&
    (storedState.repoId !== delegated.scope.repoId ||
      repoFullName !== delegated.scope.repoFullName ||
      defaultBranchName !== delegated.scope.defaultBranchName)
  ) {
    throw new PermissionDeniedError('GitHub repository link changed', {
      status: 409,
    })
  }

  // do nothing if conflict is not yet resolved and 'Sync' button is pushed
  // do nothing if conflict is already resolved and 'I have manually merged' button is pushed
  if (
    (!claimConflictIsResolved && mergeStatus === 'conflict') ||
    (claimConflictIsResolved && mergeStatus !== 'conflict')
  )
    return { mergeStatus, repoFullName, unmergedBranchName }

  const token =
    delegated?.token ??
    guardedToken ??
    (await TokenManager.getUserToken(userId))
  const checkOutgoingPaths = delegated ? requireDelegatedPaths : undefined

  // Finishing a retirement can change the history version used to plan import.
  await ProjectEntityUpdateHandler.promises.resumeActiveDocumentRetirement(
    projectId
  )
  await DocumentUpdaterHandler.promises.flushProjectToMongo(projectId)

  const currentVersion = await HistoryManager.latestVersion(projectId)
  const defaultBranchHead = await readSyncBranch(
    projectSyncState,
    token,
    defaultBranchName
  )

  let newUnmergedBranchName

  switch (mergeStatus) {
    case 'clean':
      newUnmergedBranchName = await resolveCleanSyncState(
        token,
        userId,
        projectSyncState,
        currentVersion,
        defaultBranchHead,
        message,
        checkOutgoingPaths
      )
      break

    case 'conflict':
      newUnmergedBranchName = await resolveConflictSyncState(
        token,
        userId,
        projectSyncState,
        currentVersion,
        defaultBranchHead,
        checkOutgoingPaths
      )
      break

    case 'diverged':
      newUnmergedBranchName = await resolveDetachedSyncState(
        token,
        userId,
        projectSyncState,
        currentVersion,
        defaultBranchHead,
        message,
        checkOutgoingPaths
      )
      break

    default:
      throw new Error('Bad mergeStatus')
  }

  const newMergeStatus = newUnmergedBranchName ? 'conflict' : 'clean'
  return {
    mergeStatus: newMergeStatus,
    repoFullName,
    unmergedBranchName: newUnmergedBranchName,
  }
}

function readSyncBranch(state, token, branch) {
  return state.target
    ? api.getPersonalRefHead(token, state.target, branch)
    : api.getBranchHead(token, state.repoFullName, branch)
}

function updateSyncBranch(state, token, expectedHead, intendedHead) {
  const { target, repoFullName, defaultBranchName, reservation } = state
  reservation?.markMutation()
  return target
    ? api.updatePersonalRef(
        token,
        target,
        defaultBranchName,
        expectedHead,
        intendedHead
      )
    : api.updateBranch(token, repoFullName, defaultBranchName, intendedHead)
}

async function saveSyncCheckpoint(state, checkpoint) {
  const { projectId, reservation } = state
  if (!reservation)
    return SyncStateManager.updateProjectState(projectId, checkpoint)
  reservation.markMutation()
  const { linkId, attemptId, binding } = reservation
  if (
    !(await SyncStateManager.updatePersonalMergeCheckpoint(
      projectId,
      linkId,
      attemptId,
      binding,
      checkpoint
    ))
  )
    throw new GitHubPersonalMergePendingError()
}

// ----------- clean flow
async function resolveCleanSyncState(
  token,
  userId,
  projectSyncState,
  currentVersion,
  defaultBranchHead,
  message,
  checkOutgoingPaths
) {
  const { projectId, repoFullName, defaultBranchName } = projectSyncState

  // No changes in OL
  if (currentVersion === projectSyncState.lastSyncVersion) {
    // No changes in GH too: everything is up to date
    if (projectSyncState.lastSyncCommit === defaultBranchHead) return null

    // Need to apply only GH changes
    const lastSyncCommit = defaultBranchHead
    const lastSyncVersion = await applyGitSnapshotToProject({
      reservation: projectSyncState.reservation,
      token,
      userId,
      projectId,
      repoFullName,
      lastSyncCommit,
      expectedVersion: currentVersion,
    })

    await saveSyncCheckpoint(projectSyncState, {
      lastSyncVersion,
      lastSyncCommit,
    })
    return null
  }

  const reservation = projectSyncState.reservation
  const withAuthority = reservation?.withAppendAuthority
  if (withAuthority && defaultBranchHead === projectSyncState.lastSyncCommit) {
    if (typeof message !== 'string')
      throw new OError('Invalid GitHub commit message', { status: 400 })
    const [headline, ...lines] = message.replaceAll('\r\n', '\n').split('\n')
    const body = lines.join('\n').replace(/^\n/, '')
    const complete = await withAuthority(
      {
        actorId: userId,
        linkId: reservation.linkId.toString(),
        attemptId: reservation.attemptId,
      },
      (appendToken, authority) => {
        const { ownerId, actorId, ownershipRevision, connectionGeneration } =
          authority.binding
        return runPersonalAppend({
          baseline: {
            ...reservation.binding,
            projectId,
            linkId: reservation.linkId.toString(),
            attemptId: reservation.attemptId,
            repositoryNodeId: reservation.target.repositoryNodeId,
            ownerId,
            actorId,
            ownershipRevision,
            connectionGeneration,
            expectedHead: defaultBranchHead,
            expectedVersion: projectSyncState.lastSyncVersion,
            intendedVersion: currentVersion,
          },
          token: appendToken,
          message: { headline, ...(body && { body }) },
          assertOwned: authority.assertOwned,
        })
      }
    )
    if (complete) reservation.markSettled()
    else
      await saveSyncCheckpoint(projectSyncState, {
        lastSyncVersion: currentVersion,
      })
    return null
  }

  // Possible changes in OL
  const olBranchHead = await exportChangesToGit({
    token,
    projectId,
    repoFullName,
    lastSyncVersion: projectSyncState.lastSyncVersion,
    currentVersion,
    message,
    baseCommit: projectSyncState.lastSyncCommit,
    checkOutgoingPaths,
  })

  if (!olBranchHead) {
    if (defaultBranchHead === projectSyncState.lastSyncCommit) {
      await saveSyncCheckpoint(projectSyncState, {
        lastSyncVersion: currentVersion,
      })
      return null
    }

    const lastSyncCommit = defaultBranchHead
    const lastSyncVersion = await applyGitSnapshotToProject({
      reservation: projectSyncState.reservation,
      token,
      userId,
      projectId,
      repoFullName,
      lastSyncCommit,
      expectedVersion: currentVersion,
    })
    await saveSyncCheckpoint(projectSyncState, {
      lastSyncVersion,
      lastSyncCommit,
    })
    return null
  }

  let conflictBase = defaultBranchHead
  if (defaultBranchHead === projectSyncState.lastSyncCommit) {
    // Git object preparation may outlast the branch head we first observed.
    if (
      projectSyncState.target &&
      (await readSyncBranch(projectSyncState, token, defaultBranchName)) !==
        defaultBranchHead
    ) {
      throw new GitConflictError(
        'GitHub branch changed before sync. Retry sync.',
        {
          status: 409,
        }
      )
    }
    let fastForwarded = false
    try {
      await updateSyncBranch(
        projectSyncState,
        token,
        defaultBranchHead,
        olBranchHead
      )
      fastForwarded = true
    } catch (err) {
      const isConflict = err instanceof GitConflictError
      const isValidationError = OError.getFullInfo(err)?.status === 422
      if (!isConflict && !isValidationError) throw err
      conflictBase = await readSyncBranch(
        projectSyncState,
        token,
        defaultBranchName
      )
      if (!isConflict && conflictBase === defaultBranchHead) throw err
    }
    if (fastForwarded) {
      const lastSyncCommit = olBranchHead
      const lastSyncVersion = await applyGitSnapshotToProject({
        reservation: projectSyncState.reservation,
        token,
        userId,
        projectId,
        repoFullName,
        lastSyncCommit,
        expectedVersion: currentVersion,
      })
      await saveSyncCheckpoint(projectSyncState, {
        lastSyncVersion,
        lastSyncCommit,
      })
      return null
    }
  }

  // FF failed, fallback to merge
  const { mergeCommit, tempBranchName, conflict } = await mergeWithTempBranch(
    projectSyncState,
    token,
    olBranchHead
  )

  if (conflict) {
    await saveSyncCheckpoint(projectSyncState, {
      mergeStatus: 'conflict',
      lastSyncCommit: conflictBase,
      unmergedBranchName: tempBranchName,
      unmergedBranchHead: olBranchHead,
      conflictVersion: currentVersion,
    })
    return tempBranchName
  } else {
    const lastSyncCommit = mergeCommit
    const lastSyncVersion = await applyGitSnapshotToProject({
      reservation: projectSyncState.reservation,
      token,
      userId,
      projectId,
      repoFullName,
      lastSyncCommit,
      expectedVersion: currentVersion,
    })
    await saveSyncCheckpoint(projectSyncState, {
      lastSyncVersion,
      lastSyncCommit,
    })
    return null
  }
}

// ----------- conflict flow
async function resolveConflictSyncState(
  token,
  userId,
  projectSyncState,
  currentVersion,
  defaultBranchHead,
  checkOutgoingPaths
) {
  const {
    projectId,
    repoFullName,
    conflictVersion,
    unmergedBranchHead,
    unmergedBranchName,
  } = projectSyncState
  if (!unmergedBranchHead || !unmergedBranchName) {
    throw new GitConflictError('GitHub conflict details are missing', {
      status: 409,
    })
  }
  if (
    !(await api.isCommitIncluded(
      token,
      repoFullName,
      unmergedBranchHead,
      defaultBranchHead
    ))
  ) {
    // The button is an intent to continue. The Git history is the evidence
    // that the incoming snapshot includes the saved Overleaf changes.
    return unmergedBranchName
  }

  // No OL changes after manual conflict resolving: pull GH changes only
  if (currentVersion === conflictVersion) {
    const lastSyncCommit = defaultBranchHead
    const lastSyncVersion = await applyGitSnapshotToProject({
      reservation: projectSyncState.reservation,
      token,
      userId,
      projectId,
      repoFullName,
      lastSyncCommit,
      expectedVersion: currentVersion,
    })

    await saveSyncCheckpoint(projectSyncState, {
      mergeStatus: 'clean',
      lastSyncVersion,
      lastSyncCommit,
      conflictVersion: null,
      unmergedBranchName: null,
      unmergedBranchHead: null,
    })
    return null
  }

  // OL was changed after manual conflict resolution: need to merge
  const prevOlBranchHead = projectSyncState.unmergedBranchHead

  const newOlBranchHead = await exportChangesToGit({
    token,
    projectId,
    repoFullName,
    lastSyncVersion: conflictVersion,
    currentVersion,
    message: '[Updates in Overleaf during conflict resolution]',
    baseCommit: prevOlBranchHead,
    checkOutgoingPaths,
  })

  // Are there really were changes? (e.g.: file created, then removedi: no changes)
  if (!newOlBranchHead) {
    // nothing to push to GH
    const lastSyncCommit = defaultBranchHead
    const lastSyncVersion = await applyGitSnapshotToProject({
      reservation: projectSyncState.reservation,
      token,
      userId,
      projectId,
      repoFullName,
      lastSyncCommit,
      expectedVersion: currentVersion,
    })

    await saveSyncCheckpoint(projectSyncState, {
      mergeStatus: 'clean',
      lastSyncVersion,
      lastSyncCommit,
      conflictVersion: null,
      unmergedBranchName: null,
      unmergedBranchHead: null,
    })
    return null
  }

  // merge
  const { mergeCommit, tempBranchName, conflict } = await mergeWithTempBranch(
    projectSyncState,
    token,
    newOlBranchHead
  )

  if (conflict) {
    // conflict must be resolved manually
    await saveSyncCheckpoint(projectSyncState, {
      mergeStatus: 'conflict',
      lastSyncCommit: defaultBranchHead,
      unmergedBranchName: tempBranchName,
      unmergedBranchHead: newOlBranchHead,
      conflictVersion: currentVersion,
    })
    return tempBranchName
  } else {
    // merge succeeded
    const lastSyncCommit = mergeCommit
    const lastSyncVersion = await applyGitSnapshotToProject({
      reservation: projectSyncState.reservation,
      token,
      userId,
      projectId,
      repoFullName,
      lastSyncCommit,
      expectedVersion: currentVersion,
    })
    await saveSyncCheckpoint(projectSyncState, {
      mergeStatus: 'clean',
      lastSyncVersion,
      lastSyncCommit,
      conflictVersion: null,
      unmergedBranchName: null,
      unmergedBranchHead: null,
    })
    return null
  }
}

// ----------- detached flow
// GH repo was force pushed, lastSybc commit possibly anavailable
async function resolveDetachedSyncState(
  token,
  userId,
  projectSyncState,
  currentVersion,
  defaultBranchHead,
  message,
  checkOutgoingPaths
) {
  const { projectId, repoFullName } = projectSyncState

  // No changes in OL: re-anchor
  if (currentVersion === projectSyncState.lastSyncVersion) {
    const lastSyncCommit = defaultBranchHead
    const lastSyncVersion = await applyGitSnapshotToProject({
      reservation: projectSyncState.reservation,
      token,
      userId,
      projectId,
      repoFullName,
      lastSyncCommit,
      expectedVersion: currentVersion,
    })
    await saveSyncCheckpoint(projectSyncState, {
      mergeStatus: 'clean',
      lastSyncVersion,
      lastSyncCommit,
    })
    return null
  }

  // Need to compare lastSync OL version (base), current OL version (local) and GH version (remote)
  const baseSnapshot = await HistoryManager.getProjectSnapshot(
    projectId,
    projectSyncState.lastSyncVersion
  )
  const localSnapshot = await HistoryManager.getProjectSnapshot(
    projectId,
    currentVersion
  )
  const remoteBlobMap = await getGitBlobMap(
    token,
    repoFullName,
    defaultBranchHead
  )

  const {
    cleanLocalEntries,
    conflictRemoteEntries,
    conflictLocalEntries,
    conflictBaseEntries,
    hasConflicts,
    hasChanges,
  } = await buildDetachedSyncPlan({
    token,
    repoFullName,
    projectId,
    currentVersion,
    baseSnapshot,
    localSnapshot,
    remoteBlobMap,
    checkOutgoingPaths,
  })

  // were any changes introduced in GH?
  if (!hasChanges) {
    await saveSyncCheckpoint(projectSyncState, {
      mergeStatus: 'clean',
      lastSyncVersion: currentVersion,
      lastSyncCommit: defaultBranchHead,
    })
    return null
  }

  if (!hasConflicts) {
    let lastSyncCommit = defaultBranchHead
    if (cleanLocalEntries.length !== 0) {
      lastSyncCommit = await createCommitFromEntries({
        token,
        repoFullName,
        parentCommit: defaultBranchHead,
        entries: cleanLocalEntries,
        message,
      })
      await updateSyncBranch(
        projectSyncState,
        token,
        defaultBranchHead,
        lastSyncCommit
      )
    }
    const lastSyncVersion = await applyGitSnapshotToProject({
      reservation: projectSyncState.reservation,
      token,
      userId,
      projectId,
      repoFullName,
      lastSyncCommit,
      expectedVersion: currentVersion,
    })
    await saveSyncCheckpoint(projectSyncState, {
      mergeStatus: 'clean',
      lastSyncVersion,
      lastSyncCommit,
    })
    return null
  }

  // Resolve potential conflict.
  // Build synthetic merge topology:
  //
  //              GH
  //             /
  // H --- B ---
  //             \
  //              OL
  //
  // merge(GH <- OL)
  //
  // B: conflicted files are restored to lastSyncVersion (merge base)
  // GH: in conflicted files remote changes after lastSyncVersion are replayed
  // OL: all changes done in Overleaf after lastSyncVersion are applied

  // Blobs referenced in conflictBaseEntries in theory could be lost, but for GitHub,
  // GitLab and Gitea, blobs from historical commits are normally retained for a
  // very long time so the practical probability of failure is likely close to zero.
  // TODO: anyway, if error is thrown by api.createTree, upload all blobs
  // referenced in conflictBaseEntries and try again

  // H --- B
  const baseCommit = await createCommitFromEntries({
    token,
    repoFullName,
    parentCommit: defaultBranchHead,
    entries: conflictBaseEntries,
    message: '[Overleaf GitSync conflict resolution: restore last sync]',
  })

  // H --- B --- GH
  const remoteChangesCommit = await createCommitFromEntries({
    token,
    repoFullName,
    parentCommit: baseCommit,
    entries: conflictRemoteEntries,
    message: '[Overleaf GitSync conflict resolution: replay repo changes]',
  })

  // H --- B --- OL
  const olChangesCommit = await createCommitFromEntries({
    token,
    repoFullName,
    parentCommit: baseCommit,
    entries: [...cleanLocalEntries, ...conflictLocalEntries],
    message,
  })

  // default branch: --- H --- B --- GH
  await updateSyncBranch(
    projectSyncState,
    token,
    defaultBranchHead,
    remoteChangesCommit
  )

  // temp branch: --- H --- B --- OL
  // merge: default <- temp (GH <- OL)
  const { mergeCommit, tempBranchName, conflict } = await mergeWithTempBranch(
    projectSyncState,
    token,
    olChangesCommit
  )

  // auto-merge succeeded, conflicts in editable files were resolved?
  if (!conflict) {
    const lastSyncCommit = mergeCommit
    const lastSyncVersion = await applyGitSnapshotToProject({
      reservation: projectSyncState.reservation,
      token,
      userId,
      projectId,
      repoFullName,
      lastSyncCommit,
      expectedVersion: currentVersion,
    })
    await saveSyncCheckpoint(projectSyncState, {
      mergeStatus: 'clean',
      lastSyncVersion,
      lastSyncCommit,
    })
    return null
  }

  // merge failed: must manually resolve conflicts
  await saveSyncCheckpoint(projectSyncState, {
    mergeStatus: 'conflict',
    lastSyncCommit: remoteChangesCommit,
    unmergedBranchName: tempBranchName,
    unmergedBranchHead: olChangesCommit,
    conflictVersion: currentVersion,
  })
  return tempBranchName
}

// ----------- Helpers
async function applyGitSnapshotToProject({
  reservation,
  token,
  userId,
  projectId,
  repoFullName,
  lastSyncCommit,
  expectedVersion,
}) {
  const invalidFiles = []
  const updates = []
  const deletions = []

  const historySnapshot = await HistoryManager.getProjectSnapshot(
    projectId,
    expectedVersion
  )
  const blobMap = await getGitBlobMap(token, repoFullName, lastSyncCommit)
  const blobPaths = new Set()

  for (const [path, sha] of Object.entries(blobMap)) {
    const invalid = validateFileName(path)

    if (invalid) {
      invalidFiles.push(invalid.name)
      continue
    }

    blobPaths.add(path)

    const hstSha = getEntryHash(historySnapshot[path])
    // File at path is not changed, do not touch it
    if (hstSha === sha) continue

    updates.push(path)
  }

  for (const path of Object.keys(historySnapshot)) {
    if (blobPaths.has(path)) continue
    deletions.push(path)
  }

  // TODO: do not silently ignore invalidFiles, inform user about them
  if (invalidFiles.length > 0) {
    logger.warn(
      { projectId, invalidFiles },
      'Invalid file paths detected at Git server'
    )
  }
  const limit = pLimit(api.maxConcurrency)
  /** @type {Map<string, string>} */
  const stagedFiles = new Map()
  /** @type {Map<string, string>} */
  const importedHashes = new Map()
  try {
    await settleUpdates(
      updates.map(path =>
        limit(async () => {
          const stream = await api.getBlobStream(
            token,
            repoFullName,
            lastSyncCommit,
            path
          )
          const fsPath = await UpdateMerger.promises.writeUpdateToDisk(
            projectId,
            stream
          )
          stagedFiles.set(path, fsPath)
        })
      )
    )

    const importTargets = await captureImportTargets(projectId, [
      ...updates,
      ...deletions,
    ])
    // Complete provider reads before checking the editor version and mutating files.
    await DocumentUpdaterHandler.promises.flushProjectToMongo(projectId)
    if ((await HistoryManager.latestVersion(projectId)) !== expectedVersion) {
      throw projectChangedDuringSync()
    }
    if (updates.length === 0 && deletions.length === 0) return expectedVersion

    reservation?.markMutation()
    const localLimit = pLimit(5)
    const operationSource = {
      projectId: String(projectId),
      repoFullName: repoFullName.toLowerCase(),
      commit: lastSyncCommit.toLowerCase(),
    }
    await settleUpdates(
      [...stagedFiles].map(([path, fsPath]) =>
        localLimit(async () => {
          const projectPath = '/' + path
          const target = importTargets.get(projectPath) ?? null
          const expectedEntity =
            Settings.documentupdater?.enableRetirementBinaryConversion ===
              true &&
            target &&
            'docId' in target
              ? {
                  ...target,
                  operationId: gitHubDocumentOperationId(
                    operationSource,
                    'replacement',
                    projectPath,
                    target,
                    blobMap[path]
                  ),
                  sourceCommit: operationSource.commit,
                  blobHash: blobMap[path],
                }
              : target
          const { contentHash } = await UpdateMerger.promises._mergeUpdate(
            userId,
            projectId,
            projectPath,
            fsPath,
            'github',
            expectedEntity
          )
          importedHashes.set(path, contentHash ?? blobMap[path])
        })
      )
    )
    await settleUpdates(
      deletions.map(path =>
        localLimit(async () => {
          const projectPath = '/' + path
          const target = importTargets.get(projectPath)
          // No captured identity means there is nothing eligible to remove.
          if (!target) return
          // A retry of the same snapshot and editor target uses the same
          // operation, regardless of which collaborator retries the sync.
          const expectedEntity =
            'docId' in target
              ? {
                  ...target,
                  operationId: gitHubDocumentOperationId(
                    operationSource,
                    'retirement',
                    projectPath,
                    target
                  ),
                }
              : target
          await UpdateMerger.promises.deleteUpdate(
            userId,
            projectId,
            projectPath,
            'github',
            expectedEntity
          )
        })
      )
    )
  } finally {
    const cleanup = await Promise.allSettled(
      [...stagedFiles.values()].map(fsPath => fsPromises.unlink(fsPath))
    )
    const failed = cleanup.filter(result => result.status === 'rejected').length
    if (failed)
      logger.warn({ projectId, failed }, 'GitHub staged file cleanup failed')
  }

  await DocumentUpdaterHandler.promises.flushProjectToMongo(projectId)
  const resultVersion = await HistoryManager.latestVersion(projectId)
  const result = await HistoryManager.getProjectSnapshot(
    projectId,
    resultVersion
  )
  // Verify absence even if deletion was skipped or the legacy path logged an error.
  if (deletions.some(path => Object.hasOwn(result, path))) {
    throw new GitConflictError(
      'GitHub deletions were not applied. Retry the sync.',
      {
        status: 409,
      }
    )
  }
  // A coauthor can edit a successfully imported file before the final snapshot.
  for (const [path, importedHash] of importedHashes) {
    if (getEntryHash(result[path]) !== importedHash) {
      throw projectChangedDuringSync()
    }
  }
  const applied = new Set([...updates, ...deletions])
  const paths = new Set([
    ...Object.keys(historySnapshot),
    ...Object.keys(result),
  ])

  // Do not include unrelated local changes in the recorded GitHub sync point.
  for (const path of paths) {
    if (
      !applied.has(path) &&
      (Object.hasOwn(historySnapshot, path) !== Object.hasOwn(result, path) ||
        getEntryHash(historySnapshot[path]) !== getEntryHash(result[path]))
    ) {
      throw projectChangedDuringSync()
    }
  }
  return resultVersion
}

/**
 * @param {{projectId: string, repoFullName: string, commit: string}} source
 * @param {'retirement' | 'replacement'} action
 * @param {string} path
 * @param {{docId: string, version: number}} target
 * @param {string} [blobHash]
 */
function gitHubDocumentOperationId(source, action, path, target, blobHash) {
  return uuidv5(
    JSON.stringify([
      `overleaf/github/document-${action}/v1`,
      source.projectId,
      source.repoFullName,
      source.commit,
      path,
      target.docId,
      target.version,
      ...(blobHash === undefined ? [] : [blobHash]),
    ]),
    uuidv5.URL
  )
}

/**
 * @param {string} projectId
 * @param {string[]} affectedPaths
 * @param {{includeContentHash?: boolean}} [options]
 */
export async function captureImportTargets(
  projectId,
  affectedPaths,
  { includeContentHash = false } = {}
) {
  /** @type {Map<string, NonNullable<import('../../../../app/src/Features/ThirdPartyDataStore/UpdateMerger.mjs').ExpectedEntity> & {contentHash?: string}>} */
  const targets = new Map()
  if (affectedPaths.length === 0) return targets

  const paths = new Set(affectedPaths.map(path => '/' + path))
  const { docs, files } =
    await ProjectEntityHandler.promises.getAllEntities(projectId)
  for (const { path, file } of files) {
    if (paths.has(path)) {
      targets.set(path, { fileId: file._id.toString(), rev: file.rev })
    }
  }
  const limit = pLimit(5)
  await Promise.all(
    docs
      .filter(({ path }) => paths.has(path))
      .map(({ path, doc }) =>
        limit(async () => {
          const docId = doc._id.toString()
          // Fetch the current version with no operation history. The final project
          // flush below checks for edits already present in any captured version.
          const { version, lines } =
            await DocumentUpdaterHandler.promises.getDocument(
              projectId,
              docId,
              -1
            )
          if (!Number.isSafeInteger(version) || version < 0) {
            throw new OError(
              'Could not capture the editable document version',
              { status: 502 }
            )
          }
          if (
            includeContentHash &&
            (!Array.isArray(lines) ||
              lines.some(line => typeof line !== 'string'))
          ) {
            throw new OError('Could not verify the editable document bytes', {
              status: 502,
            })
          }
          targets.set(path, {
            docId,
            version,
            ...(includeContentHash
              ? { contentHash: blobHashFromString(lines.join('\n')) }
              : {}),
          })
        })
      )
  )
  return targets
}

function projectChangedDuringSync() {
  return new GitConflictError(
    'Overleaf changed during GitHub sync. Retry the sync.',
    {
      status: 409,
    }
  )
}

/** @param {Promise<unknown>[]} work */
async function settleUpdates(work) {
  const results = await Promise.allSettled(work)
  const failure = results.find(result => result.status === 'rejected')
  if (failure) throw failure.reason
}

async function buildDetachedSyncPlan({
  token,
  repoFullName,
  projectId,
  currentVersion,
  baseSnapshot,
  localSnapshot,
  remoteBlobMap,
  checkOutgoingPaths,
}) {
  const cleanLocalEntries = []
  const conflictRemoteEntries = []
  const conflictLocalEntries = []
  const conflictBaseEntries = []

  let hasConflicts = false
  let hasChanges = false

  const allPaths = new Set([
    ...Object.keys(baseSnapshot || {}),
    ...Object.keys(localSnapshot || {}),
    ...Object.keys(remoteBlobMap || {}),
  ])

  if (checkOutgoingPaths) {
    const changed = [...allPaths].filter(path => {
      const localHash = getEntryHash(localSnapshot[path])
      return (
        localHash !== getEntryHash(baseSnapshot[path]) &&
        localHash !== (remoteBlobMap[path] || null)
      )
    })
    checkOutgoingPaths(changed)
  }

  for (const path of allPaths) {
    const baseHash = getEntryHash(baseSnapshot[path])
    const localHash = getEntryHash(localSnapshot[path])
    const remoteHash = remoteBlobMap[path] || null

    // currentVesion of the file is not known to git server, uploading blob
    if (localHash && localHash !== baseHash && localHash !== remoteHash) {
      let buffer
      if (localSnapshot[path].data?.content) {
        buffer = Buffer.from(localSnapshot[path].data.content, 'utf8').toString(
          'base64'
        )
      } else {
        buffer = await HistoryManager.getProjectFileBuffer(
          projectId,
          currentVersion,
          path
        )
      }
      await api.uploadBlob(token, repoFullName, buffer)
    }

    // OL == GH, do nothing
    if (localHash === remoteHash) continue

    if (baseHash === remoteHash) {
      // changed in OL
      hasChanges = true
      cleanLocalEntries.push({ path, sha: localHash })
      continue
    }

    if (baseHash === localHash) {
      // changed in GH
      hasChanges = true
      continue
    }
    // conflict: changed both in GH and OL
    hasChanges = true
    hasConflicts = true

    conflictRemoteEntries.push({ path, sha: remoteHash })
    conflictLocalEntries.push({ path, sha: localHash })
    conflictBaseEntries.push({ path, sha: baseHash })
  }
  return {
    cleanLocalEntries,
    conflictRemoteEntries,
    conflictLocalEntries,
    conflictBaseEntries,
    hasConflicts,
    hasChanges,
  }
}

async function createCommitFromEntries({
  token,
  repoFullName,
  parentCommit,
  entries,
  message,
}) {
  const baseTree = await api.getCommitTree(token, repoFullName, parentCommit)
  const newTree = await api.createTree(token, repoFullName, entries, baseTree)
  return api.createCommit(token, repoFullName, {
    tree: newTree,
    parents: [parentCommit],
    message,
  })
}

async function mergeWithTempBranch(state, token, updateCommit) {
  const { target, reservation, repoFullName, defaultBranchName } = state
  try {
    // Only an explicit conflict needs a durable branch for manual resolution.
    reservation?.markMutation()
    const mergeCommit = target
      ? await api.mergePersonalRef(
          token,
          target,
          defaultBranchName,
          updateCommit
        )
      : await api.mergeBranch(
          token,
          repoFullName,
          defaultBranchName,
          updateCommit
        )
    return { conflict: false, mergeCommit }
  } catch (err) {
    if (!(err instanceof GitConflictError)) throw err
    const tempBranchName = generateBranchName()
    if (target)
      await api.updatePersonalRef(
        token,
        target,
        tempBranchName,
        null,
        updateCommit
      )
    else
      await api.createBranch(token, repoFullName, tempBranchName, updateCommit)
    return { conflict: true, tempBranchName }
  }
}

async function exportChangesToGit({
  token,
  projectId,
  repoFullName,
  lastSyncVersion,
  currentVersion,
  message,
  baseCommit,
  checkOutgoingPaths,
}) {
  const { upsertPaths, deletePaths, readBlob } = await planGitExportChanges(
    projectId,
    lastSyncVersion,
    currentVersion
  )
  if (deletePaths.length === 0 && upsertPaths.length === 0) return null
  checkOutgoingPaths?.([...upsertPaths, ...deletePaths])

  const limit = pLimit(api.maxConcurrency)
  const uploads = upsertPaths.map(path =>
    limit(async () => {
      const buffer = await readBlob(path)
      const sha = await api.uploadBlob(token, repoFullName, buffer)
      return { path, sha }
    })
  )
  const upsertEntries = await Promise.all(uploads).catch(async error => {
    // The limiter keeps running queued work after a rejection. Wait before
    // returning the failure to the caller that owns the reservation.
    await Promise.allSettled(uploads)
    throw error
  })

  const deleteEntries = deletePaths.map(path => ({ path, sha: null }))
  const entries = [...deleteEntries, ...upsertEntries]

  const newCommit = await createCommitFromEntries({
    token,
    repoFullName,
    parentCommit: baseCommit,
    entries,
    message,
  })

  return newCommit
}

function generateBranchName() {
  const date = new Date().toISOString().slice(0, 10)
  return `overleaf-${date}-${randomUUID()}`
}

async function getGitBlobMap(token, repoFullName, commit) {
  const blobEntries = await api.listBlobsAtCommit(token, repoFullName, commit)
  return Object.fromEntries(blobEntries.map(({ path, sha }) => [path, sha]))
}

export function getEntryHash(entry) {
  if (!entry?.data) return null
  const { hash, content } = entry.data
  return (
    hash ?? (typeof content === 'string' ? blobHashFromString(content) : null)
  )
}

export function validateFileName(name) {
  if (typeof name !== 'string' || name.length === 0 || name.includes('\0'))
    return { name }

  const normalized = normalize(name)

  if (
    normalized !== name ||
    normalized.startsWith('/') ||
    normalized.startsWith('../')
  )
    return { name }

  return null
}
